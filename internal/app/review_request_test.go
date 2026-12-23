package app

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewtool"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
	"github.com/gp-alex-chen/claude-session-manager/internal/terminal"
)

func TestReviewRequestScopeExcludesReviewLaunchesAndReopenedReviewChildren(t *testing.T) {
	a, store, _, root := testApp(t)
	childID := "codex:01900000-0000-7000-8000-000000000077"
	if err := store.PutReviewSession(state.ReviewSession{
		ID:           "rev-existing",
		ParentID:     "codex:01900000-0000-7000-8000-000000000001",
		ParentName:   "原会话",
		Provider:     "codex",
		RuntimeToken: "new-codex-rev",
		ChildID:      childID,
		Dir:          root,
		Requirement:  "核对",
	}); err != nil {
		t.Fatal(err)
	}
	for _, kind := range []provider.ID{provider.Antigravity, provider.Codex, provider.Claude} {
		if got := a.reviewRequestForLaunch(kind, "new-main", nil, root, nil); got == nil {
			t.Fatalf("expected review request callback for normal %s launch", kind)
		}
		if got := a.reviewRequestForLaunch(kind, "new-rev", nil, root, &reviewLaunchOptions{}); got != nil {
			t.Fatalf("review child launch must never receive review request callback (%s)", kind)
		}
	}
	childRef, err := provider.DecodeKey(childID)
	if err != nil {
		t.Fatal(err)
	}
	if got := a.reviewRequestForLaunch(provider.Codex, childID, &childRef, root, nil); got != nil {
		t.Fatal("reopened review child must not receive review request callback")
	}
	parentRef := provider.SessionRef{Provider: provider.Codex, ID: "01900000-0000-7000-8000-000000000001"}
	if got := a.reviewRequestForLaunch(provider.Codex, "codex:"+parentRef.ID, &parentRef, root, nil); got == nil {
		t.Fatal("reopened parent session should receive review request callback")
	}
}

func TestSubmitReviewDraftEmitsEventAndRejectsInvalidSources(t *testing.T) {
	a, store, _, root := testApp(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	a.lifecycle.ctx = ctx
	a.lifecycle.cancel = cancel

	parentID := "codex:01900000-0000-7000-8000-000000000011"
	childID := "codex:01900000-0000-7000-8000-000000000022"
	if err := store.SetAlias(parentID, "主开发会话"); err != nil {
		t.Fatal(err)
	}
	if err := store.PutReviewSession(state.ReviewSession{
		ID:           "rev-child",
		ParentID:     parentID,
		ParentName:   "主开发会话",
		Provider:     "codex",
		RuntimeToken: "new-codex-child",
		ChildID:      childID,
		Dir:          root,
		Requirement:  "核对",
	}); err != nil {
		t.Fatal(err)
	}

	var emittedName string
	var emittedEvent ReviewDraftEvent
	emitCount := 0
	a.emitEventFn = func(_ context.Context, name string, args ...interface{}) {
		emitCount++
		emittedName = name
		if len(args) > 0 {
			if ev, ok := args[0].(ReviewDraftEvent); ok {
				emittedEvent = ev
			}
		}
	}

	// Valid parent emits review:draft with resolved alias and honest status=delivered.
	submit := a.reviewRequestForLaunch(provider.Codex, "new-codex-main", nil, root, nil)
	res := submit(ctx, parentID, reviewtool.DraftRequest{
		Requirement: "检查审核弹窗草稿流",
		Handoff:     "改动了 review_request.go",
		Mode:        "reuse",
	}, func() error { return nil })
	if res.Status != "delivered" || res.TargetName != "主开发会话" || emitCount != 1 || emittedName != "review:draft" {
		t.Fatalf("unexpected delivered result: res=%+v emitCount=%d name=%s", res, emitCount, emittedName)
	}
	if emittedEvent.ParentID != parentID || emittedEvent.RuntimeToken != "new-codex-main" || emittedEvent.ParentName != "主开发会话" ||
		!strings.EqualFold(filepath.Clean(emittedEvent.Dir), filepath.Clean(root)) || emittedEvent.Provider != "codex" ||
		emittedEvent.Requirement != "检查审核弹窗草稿流" || emittedEvent.Handoff != "改动了 review_request.go" || emittedEvent.Mode != "reuse" {
		t.Fatalf("unexpected emitted event: %+v", emittedEvent)
	}

	// Rejects unconfirmed new-* token, mismatched provider, review child, failed check, empty Codex dir, missing dir, canceled ctx.
	cases := []struct {
		name string
		fn   func() reviewtool.Result
	}{
		{
			name: "unconfirmed token",
			fn: func() reviewtool.Result {
				return submit(ctx, "new-codex-main", reviewtool.DraftRequest{Requirement: "ok"}, nil)
			},
		},
		{
			name: "provider mismatch",
			fn: func() reviewtool.Result {
				return submit(ctx, "antigravity:01900000-0000-7000-8000-000000000011", reviewtool.DraftRequest{Requirement: "ok"}, nil)
			},
		},
		{
			name: "review child id",
			fn: func() reviewtool.Result {
				return submit(ctx, childID, reviewtool.DraftRequest{Requirement: "ok"}, nil)
			},
		},
		{
			name: "review child token",
			fn: func() reviewtool.Result {
				childSubmit := a.reviewRequestForLaunch(provider.Codex, "new-codex-child", nil, root, nil)
				return childSubmit(ctx, parentID, reviewtool.DraftRequest{Requirement: "ok"}, nil)
			},
		},
		{
			name: "caller check fails",
			fn: func() reviewtool.Result {
				return submit(ctx, parentID, reviewtool.DraftRequest{Requirement: "ok"}, func() error { return errors.New("会话已切换") })
			},
		},
		{
			name: "empty codex liveDir must never fall back to stale terminal dir",
			fn: func() reviewtool.Result {
				return a.submitReviewDraft(ctx, "new-codex-main", provider.Codex, "", parentID, reviewtool.DraftRequest{Requirement: "ok"}, nil)
			},
		},
		{
			name: "missing dir",
			fn: func() reviewtool.Result {
				badDirSubmit := a.reviewRequestForLaunch(provider.Codex, "new-codex-main", nil, filepath.Join(root, "does-not-exist"), nil)
				return badDirSubmit(ctx, parentID, reviewtool.DraftRequest{Requirement: "ok"}, nil)
			},
		},
		{
			name: "canceled context",
			fn: func() reviewtool.Result {
				canceled, stop := context.WithCancel(context.Background())
				stop()
				return submit(canceled, parentID, reviewtool.DraftRequest{Requirement: "ok"}, nil)
			},
		},
	}
	for _, tc := range cases {
		r := tc.fn()
		if r.Status != "rejected" || r.Message == "" {
			t.Fatalf("%s: expected rejected, got %+v", tc.name, r)
		}
	}
	if emitCount != 1 {
		t.Fatalf("rejected requests must not emit events, emitCount=%d", emitCount)
	}

	// Stopped/unavailable lifecycle rejects cleanly without emitting.
	a.lifecycle.mu.Lock()
	a.lifecycle.stopping = true
	a.lifecycle.mu.Unlock()
	if r := submit(ctx, parentID, reviewtool.DraftRequest{Requirement: "ok"}, nil); r.Status != "rejected" || emitCount != 1 {
		t.Fatalf("stopping app must reject draft: %+v emitCount=%d", r, emitCount)
	}
}

func TestCodexCrossProjectSwitchCarriesUpdatedDirectoryInDraftEvent(t *testing.T) {
	a, store, _, dirA := testApp(t)
	dirB := t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	a.lifecycle.ctx = ctx
	a.lifecycle.cancel = cancel

	// Terminal started in dirA, then Codex switched to threadB in dirB.
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, store.SaveOpen, func(string, string, int, int, []string) (terminal.Pty, error) {
		return newShutdownPty(), nil
	})
	t.Cleanup(a.terms.CloseAll)
	if err := a.terms.Start("new-codex-1", "fixture", dirA); err != nil {
		t.Fatal(err)
	}

	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	threadB := "01900000-0000-7000-8000-0000000000bb"
	stub := &stubCodexReviewCallerProvider{
		sessionID: threadB,
		dir:       dirB,
		sharedPID: os.Getppid(),
	}
	a.providers = provider.NewRegistry()
	if err := a.providers.Register(stub); err != nil {
		t.Fatal(err)
	}

	var gotEvent ReviewDraftEvent
	a.emitEventFn = func(_ context.Context, name string, args ...interface{}) {
		if name == "review:draft" && len(args) > 0 {
			gotEvent, _ = args[0].(ReviewDraftEvent)
		}
	}

	parentID, liveDir, check, err := a.resolveReviewRequestCaller(provider.Codex, "new-codex-1", uint32(os.Getpid()), exe)
	if err != nil {
		t.Fatalf("resolveReviewRequestCaller failed: %v", err)
	}
	res := a.submitReviewDraft(ctx, "new-codex-1", provider.Codex, liveDir, parentID, reviewtool.DraftRequest{Requirement: "核对项目 B"}, check)
	if res.Status != "delivered" {
		t.Fatalf("expected delivered, got %+v", res)
	}
	if gotEvent.ParentID != "codex:"+threadB || !strings.EqualFold(filepath.Clean(gotEvent.Dir), filepath.Clean(dirB)) {
		t.Fatalf("cross-project draft paired wrong dir! got=%+v wantDir=%s staleDir=%s", gotEvent, dirB, dirA)
	}
}

func TestAttachReviewRequestCLIPipeLifecycleAndTeardown(t *testing.T) {
	a, _, _, root := testApp(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// When startPTYFn test hook is set, attachReviewRequestCLI is a no-op so fake-PTY Claude tests stay unaffected.
	a.launch.startPTYFn = func(string, string, string) error { return nil }
	fakeSpec := &provider.LaunchSpec{}
	if err := a.attachReviewRequestCLI(ctx, provider.Claude, "new-1", fakeSpec, func(context.Context, string, reviewtool.DraftRequest, func() error) reviewtool.Result {
		return reviewtool.Result{Status: "delivered"}
	}); err != nil {
		t.Fatal(err)
	}
	if len(fakeSpec.Env) != 0 || fakeSpec.Close != nil {
		t.Fatalf("expected no-op with startPTYFn set, got env=%v close=%v", fakeSpec.Env, fakeSpec.Close != nil)
	}

	// Normal mode attaches THEONE_EXECUTABLE and THEONE_REVIEW_REQUEST_PIPE and tears down listener on spec.Close().
	a.launch.startPTYFn = nil
	origClosed := false
	spec := &provider.LaunchSpec{
		Env:   []string{"THEONE_AGY_HOST=" + filepath.Join(root, "TheOne.exe")},
		Close: func() { origClosed = true },
	}
	var pipeDone <-chan struct{}
	a.review.listenDraftFn = func(c context.Context, h func(context.Context, uint32, reviewtool.DraftRequest) reviewtool.Result) (string, <-chan struct{}, error) {
		id, done, err := reviewtool.ListenDraft(c, h)
		pipeDone = done
		return id, done, err
	}
	if err := a.attachReviewRequestCLI(ctx, provider.Antigravity, "new-ag", spec, func(context.Context, string, reviewtool.DraftRequest, func() error) reviewtool.Result {
		return reviewtool.Result{Status: "delivered"}
	}); err != nil {
		t.Fatal(err)
	}
	var hasExe, hasPipe bool
	for _, entry := range spec.Env {
		if entry == "THEONE_EXECUTABLE="+filepath.Join(root, "TheOne.exe") {
			hasExe = true
		}
		if strings.HasPrefix(entry, reviewtool.DraftPipeEnv+"=") && len(entry) > len(reviewtool.DraftPipeEnv)+1 {
			hasPipe = true
		}
	}
	if !hasExe || !hasPipe {
		t.Fatalf("missing expected review request env vars: %v", spec.Env)
	}
	spec.Close()
	if !origClosed {
		t.Fatal("spec.Close did not chain original provider close")
	}
	select {
	case <-pipeDone:
	case <-time.After(3 * time.Second):
		t.Fatal("draft pipe listener did not exit after spec.Close")
	}
}

type stubCodexReviewCallerProvider struct {
	sessionID string
	dir       string
	sharedPID int
}

func (s *stubCodexReviewCallerProvider) Descriptor() provider.Descriptor {
	return provider.Descriptor{ID: provider.Codex, Name: "Codex"}
}
func (s *stubCodexReviewCallerProvider) ValidateSessionID(id string) error {
	if !provider.ValidUUID(id) {
		return errors.New("invalid id")
	}
	return nil
}
func (s *stubCodexReviewCallerProvider) PrepareLaunch(context.Context, provider.OpenRequest) (provider.LaunchSpec, error) {
	return provider.LaunchSpec{}, errors.New("unused")
}
func (s *stubCodexReviewCallerProvider) ReviewRequestCaller(string) (string, string, int, func() error, error) {
	return s.sessionID, s.dir, s.sharedPID, func() error { return nil }, nil
}
