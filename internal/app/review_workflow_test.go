package app

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewfs"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
	"github.com/gp-alex-chen/claude-session-manager/internal/terminal"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

const workflowParent = "codex:01900000-0000-7000-8000-000000000001"

type workflowProvider struct{}

func (*workflowProvider) Descriptor() provider.Descriptor {
	return provider.Descriptor{ID: provider.Codex, Name: "fixture", FileSendMode: "rpc"}
}
func (*workflowProvider) ValidateSessionID(string) error { return nil }
func (*workflowProvider) PrepareLaunch(_ context.Context, req provider.OpenRequest) (provider.LaunchSpec, error) {
	return provider.LaunchSpec{Command: "fixture", Identity: req.Ref}, nil
}

func newWorkflowApp(t *testing.T, store *state.Store, p *workflowProvider) *App {
	t.Helper()
	a := NewAppWithStore(store)
	a.debugLog = func(string) {}
	a.lookPath = func(string) (string, error) { return "fixture.exe", nil }
	a.providers = provider.NewRegistry()
	if err := a.providers.Register(p); err != nil {
		t.Fatal(err)
	}
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, store.SaveOpen, func(string, string, int, int, []string) (terminal.Pty, error) { return newShutdownPty(), nil })
	a.lifecycle.ctx = context.Background()
	t.Cleanup(func() { a.terms.CloseAll() })
	return a
}

func seedWorkflowReport(t *testing.T, a *App) state.ReviewReport {
	t.Helper()
	dir := t.TempDir()
	reportPath, err := reviewfs.Path(dir, "review", "report.md")
	if err != nil {
		t.Fatal(err)
	}
	if err := reviewfs.Ensure(dir, "review", true); err != nil {
		t.Fatal(err)
	}
	if err := a.store.PutReviewSession(state.ReviewSession{
		ID: "review", ParentID: workflowParent, ParentName: "A", RuntimeToken: "child",
		Dir: dir, Provider: "antigravity", Requirement: "check", ReportPath: reportPath,
	}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(reportPath, []byte("# Audit\nSpecific issue and evidence.\n"), 0600); err != nil {
		t.Fatal(err)
	}
	report, err := a.CaptureReviewReport("review")
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(reportPath, []byte("A later report that must not replace the approved version"), 0600); err != nil {
		t.Fatal(err)
	}
	return report
}

func awaitReviewEvent[T any](t *testing.T, ch <-chan T) T {
	t.Helper()
	select {
	case event := <-ch:
		return event
	case <-time.After(5 * time.Second):
		t.Fatal("review worker did not make progress")
		var zero T
		return zero
	}
}

func TestReviewFeedbackLoopSleepsAndRetainsExternalChangesDuringRetry(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	wake, changes := make(chan struct{}, 1), make(chan struct{}, 1)
	scans, scanResults := make(chan struct{}), make(chan bool)
	armed, ticks := make(chan struct{}, 4), make(chan time.Time)
	done := make(chan struct{})
	go func() {
		defer close(done)
		runReviewFeedbackLoop(ctx, wake, func() <-chan struct{} { return changes }, func() bool {
			select {
			case scans <- struct{}{}:
			case <-ctx.Done():
				return false
			}
			select {
			case active := <-scanResults:
				return active
			case <-ctx.Done():
				return false
			}
		}, func() (<-chan time.Time, func()) {
			armed <- struct{}{}
			return ticks, func() {}
		})
	}()
	awaitReviewEvent(t, scans)
	scanResults <- false
	wake <- struct{}{}
	awaitReviewEvent(t, scans)
	select {
	case <-armed:
		t.Fatal("idle worker armed a periodic disk scan")
	default:
	}
	scanResults <- true
	awaitReviewEvent(t, armed)
	changes <- struct{}{}
	select {
	case ticks <- time.Now():
	case <-scans:
		t.Fatal("filesystem notification bypassed retry cadence")
	case <-time.After(5 * time.Second):
		t.Fatal("worker did not wait for retry")
	}
	awaitReviewEvent(t, scans)
	if len(changes) != 1 {
		t.Fatal("external event was discarded while retrying")
	}
	scanResults <- false
	awaitReviewEvent(t, scans)
	scanResults <- false
	cancel()
	awaitReviewEvent(t, done)
}

func TestReviewFeedbackLoopReRegistersFailedWatcher(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	changes, replacement := make(chan struct{}, 1), make(chan struct{}, 1)
	scans, armed := make(chan struct{}, 4), make(chan struct{}, 4)
	ticks := make(chan time.Time)
	done := make(chan struct{})
	watchCalls := 0
	go func() {
		defer close(done)
		runReviewFeedbackLoop(ctx, nil, func() <-chan struct{} {
			watchCalls++
			switch watchCalls {
			case 1:
				return nil
			case 2:
				return changes
			default:
				return replacement
			}
		}, func() bool {
			scans <- struct{}{}
			return false
		}, func() (<-chan time.Time, func()) {
			armed <- struct{}{}
			return ticks, func() {}
		})
	}()
	awaitReviewEvent(t, scans)
	awaitReviewEvent(t, armed)
	ticks <- time.Now()
	awaitReviewEvent(t, scans)
	changes <- struct{}{}
	awaitReviewEvent(t, scans)
	close(changes)
	awaitReviewEvent(t, armed)
	ticks <- time.Now()
	awaitReviewEvent(t, scans)
	replacement <- struct{}{}
	awaitReviewEvent(t, scans)
	cancel()
	awaitReviewEvent(t, done)
	if watchCalls != 3 {
		t.Fatal("watcher was not re-registered", watchCalls)
	}
	select {
	case <-armed:
		t.Fatal("recovered idle watcher kept polling")
	default:
	}
}

func TestChooseReviewArtifactUsesInjectedFileChooser(t *testing.T) {
	a := NewAppWithStore(state.NewStore(t.TempDir()))
	path := filepath.Join(t.TempDir(), "artifact.md")
	if err := os.WriteFile(path, []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	a.fileTasks.chooseFileFn = func(_ context.Context, options runtime.OpenDialogOptions) (string, error) {
		if options.Title != "选择交付文件" {
			t.Fatal(options)
		}
		return path, nil
	}
	text, err := a.ChooseReviewArtifact()
	if err != nil || !strings.Contains(text.Text, path) || strings.Contains(strings.ToLower(text.Text), "sha256") || strings.Contains(text.Text, state.ReviewTextHash("fixture")) {
		t.Fatal(text, err)
	}
}

func expectDeliveryInvalidation(t *testing.T, a *App, want deliveryChange) {
	t.Helper()
	batch := a.currentEvents().take()
	if len(batch.delivery) != 1 || batch.delivery[0] != want {
		t.Fatalf("durable transition did not invalidate its exact delivery view, got=%+v want=%+v", batch.delivery, want)
	}
}

func closeDeliveryWatch(t *testing.T, cancel context.CancelFunc, changes <-chan struct{}) {
	t.Helper()
	cancel()
	deadline := time.After(5 * time.Second)
	for {
		select {
		case _, ok := <-changes:
			if !ok {
				return
			}
		case <-deadline:
			t.Error("delivery document watcher did not close")
			return
		}
	}
}

func TestReviewDeliveryObserverPublishesReportChanges(t *testing.T) {
	root := t.TempDir()
	a := newWorkflowApp(t, state.NewStore(root), &workflowProvider{})
	seedWorkflowReport(t, a)
	_ = a.currentEvents().take()
	ctx, cancel := context.WithCancel(context.Background())
	changes, err := a.store.WatchReviewChanges(ctx)
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	defer closeDeliveryWatch(t, cancel, changes)
	observe := a.reviewDeliveryObserver(a.currentEvents())
	doc, err := a.store.ReviewDispatchSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	observe(doc)
	expectDeliveryInvalidation(t, a, deliveryChange{Kind: "review_feedback", ReviewID: "review"})
	if _, err := state.NewStore(root).PutReviewReport(state.ReviewReport{ID: "another-version", ReviewID: "review", Body: "external fixture report", Source: "fixture"}); err != nil {
		t.Fatal(err)
	}
	awaitReviewEvent(t, changes)
	doc, err = a.store.ReviewDispatchSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	observe(doc)
	expectDeliveryInvalidation(t, a, deliveryChange{Kind: "review_feedback", ReviewID: "review"})
	observe(doc)
	if len(a.currentEvents().take().delivery) != 0 {
		t.Fatal("unchanged review document replayed events")
	}
}
