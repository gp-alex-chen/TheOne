package app

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewfs"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
	"github.com/gp-alex-chen/claude-session-manager/internal/terminal"
	"golang.org/x/sys/windows"
)

func installPublicationTerminals(t *testing.T, a *App) {
	t.Helper()
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, a.store.SaveOpen, func(string, string, int, int, []string) (terminal.Pty, error) {
		return newShutdownPty(), nil
	})
	t.Cleanup(func() { a.terms.CloseAll() })
}

func publicationObserver(t *testing.T, a *App, rec state.ReviewSession, mode observerBaselineMode) *reviewReportObserver {
	t.Helper()
	if err := a.terms.Start(rec.RuntimeToken, "fixture", rec.Dir); err != nil {
		t.Fatal(err)
	}
	_, ticket, ok := a.activeReviewTicket(rec)
	if !ok {
		t.Fatal("missing review terminal")
	}
	return newReviewReportObserverForInstance(a, context.Background(), a.currentEvents(), rec, ticket, mode, reviewBaselineSnapshot{})
}

func publicationFixture(t *testing.T, kind provider.ID) (*App, string, state.ReviewSession, string) {
	t.Helper()
	storeDir := t.TempDir()
	store := state.NewStore(storeDir)
	a := NewAppWithStore(store)
	a.debugLog = func(string) {}
	installPublicationTerminals(t, a)
	rec := state.ReviewSession{
		ID: "review-publication", ParentID: "12345678-abcd-ef01-2345-6789abcdef01",
		RuntimeToken: "review-runtime", ChildID: "01900000-0000-7000-8000-000000000001",
		Dir: t.TempDir(), Provider: string(kind), Requirement: "check",
	}
	if kind != provider.Claude {
		rec.ChildID = string(kind) + ":" + rec.ChildID
	}
	var err error
	rec.ReportPath, err = reviewfs.Path(rec.Dir, rec.ID, "report.md")
	if err != nil {
		t.Fatal(err)
	}
	if err := store.PutReviewSession(rec); err != nil {
		t.Fatal(err)
	}
	if err = os.MkdirAll(filepath.Dir(rec.ReportPath), 0700); err != nil {
		t.Fatal(err)
	}
	return a, storeDir, rec, rec.ReportPath
}

func writePublicationFile(t *testing.T, path, text string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(text), 0600); err != nil {
		t.Fatal(err)
	}
}

func writePublicationReceipt(t *testing.T, path, id, hash string) {
	t.Helper()
	data, err := json.Marshal(map[string]string{"reviewId": id, "sha256": hash})
	if err != nil {
		t.Fatal(err)
	}
	writePublicationFile(t, filepath.Join(filepath.Dir(path), "report.ready.json"), string(data))
}

func publicationEvents(d *eventDispatcher) []deliveryChange {
	reports, _ := reviewDeliveryEvents(d)
	return reports
}

func reviewDeliveryEvents(d *eventDispatcher) (reports []deliveryChange, feedbacks []deliveryChange) {
	for _, e := range d.take().delivery {
		switch e.Kind {
		case "review_report":
			reports = append(reports, e)
		case "review_feedback_sent":
			feedbacks = append(feedbacks, e)
		}
	}
	return reports, feedbacks
}

func writeMinimalPublicationReceipt(t *testing.T, path, id string) {
	t.Helper()
	data, err := json.Marshal(map[string]string{"reviewId": id})
	if err != nil {
		t.Fatal(err)
	}
	writePublicationFile(t, filepath.Join(filepath.Dir(path), "report.ready.json"), string(data))
}

func TestReviewPublicationMinimalReceiptConfirmsAndTracksEdits(t *testing.T) {
	a, _, rec, path := publicationFixture(t, provider.Antigravity)
	d := a.currentEvents()
	observer := publicationObserver(t, a, rec, observerBaselineLive)
	receiptPath := filepath.Join(filepath.Dir(path), "report.ready.json")

	const v1 = "# 精简回执报告 V1\n"
	t1 := time.Date(2026, 12, 16, 14, 0, 0, 0, time.UTC)
	writePublicationFile(t, path, v1)
	if err := os.Chtimes(path, t1, t1); err != nil {
		t.Fatal(err)
	}
	observer.scan()
	if len(publicationEvents(d)) != 0 {
		t.Fatal("report without receipt should not deliver")
	}

	writeMinimalPublicationReceipt(t, path, rec.ID)
	if err := os.Chtimes(receiptPath, t1, t1); err != nil {
		t.Fatal(err)
	}
	observer.scan()
	doc, err := a.store.Reviews()
	events := publicationEvents(d)
	if err != nil || len(doc.Reports) != 1 || doc.Reports[0].Body != v1 || len(events) != 1 {
		t.Fatalf("minimal receipt did not deliver V1: %+v %+v %v", doc.Reports, events, err)
	}
	observer.scan()
	if len(publicationEvents(d)) != 0 {
		t.Fatal("minimal receipt replayed V1")
	}

	const v2 = "# 精简回执报告 V2\n"
	t2 := t1.Add(2 * time.Second)
	writePublicationFile(t, path, v2)
	if err := os.Chtimes(path, t2, t2); err != nil {
		t.Fatal(err)
	}
	observer.scan()
	if len(publicationEvents(d)) != 0 {
		t.Fatal("stale minimal receipt confirmed newer report draft")
	}

	writeMinimalPublicationReceipt(t, path, rec.ID)
	if err := os.Chtimes(receiptPath, t2, t2); err != nil {
		t.Fatal(err)
	}
	observer.scan()
	doc, _ = a.store.Reviews()
	events = publicationEvents(d)
	if len(doc.Reports) != 2 || doc.Reports[1].Body != v2 || len(events) != 1 {
		t.Fatalf("refreshed minimal receipt did not deliver V2: %+v %+v", doc.Reports, events)
	}
}

func TestReviewPublicationConfirmsExactNewContentIndependentlyOfAgent(t *testing.T) {
	for _, kind := range []provider.ID{provider.Claude, provider.Codex, provider.Antigravity} {
		t.Run(string(kind), func(t *testing.T) {
			a, _, rec, path := publicationFixture(t, kind)
			d := a.currentEvents()
			observer := publicationObserver(t, a, rec, observerBaselineLive)
			const v1 = "\ufeff# 完整报告 V1\n核验通过。\n"
			writePublicationFile(t, path, v1)
			assertNone := func() {
				t.Helper()
				observer.scan()
				doc, err := a.store.Reviews()
				if err != nil || len(doc.Reports) != 0 || len(publicationEvents(d)) != 0 {
					t.Fatalf("unconfirmed report became a delivery: %+v, %v", doc.Reports, err)
				}
			}
			assertNone()
			writePublicationFile(t, filepath.Join(filepath.Dir(path), "report.ready.json"), `{"reviewId":`)
			assertNone()
			writePublicationReceipt(t, path, "another-review", state.ReviewTextHash(v1))
			assertNone()
			writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash(strings.TrimPrefix(v1, "\ufeff")))
			assertNone()
			writePublicationReceipt(t, path, rec.ID, strings.ToUpper(state.ReviewTextHash(v1)))
			observer.scan()
			doc, err := a.store.Reviews()
			events := publicationEvents(d)
			if err != nil || len(doc.Reports) != 1 || doc.Reports[0].Body != strings.TrimPrefix(v1, "\ufeff") || len(events) != 1 || events[0].ReviewID != rec.ID || events[0].ReportID != doc.Reports[0].ID {
				t.Fatalf("validated report not delivered: %+v, %+v, %v", doc.Reports, events, err)
			}
			observer.scan()
			if len(publicationEvents(d)) != 0 {
				t.Fatal("same receipt replayed")
			}
			const v2 = "# New review result\n"
			writePublicationFile(t, path, v2)
			observer.scan()
			if len(publicationEvents(d)) != 0 {
				t.Fatal("old receipt confirmed an edited report")
			}
			writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash(v2))
			observer.scan()
			doc, _ = a.store.Reviews()
			events = publicationEvents(d)
			if len(doc.Reports) != 2 || len(events) != 1 || events[0].ReportID != doc.Reports[1].ID || doc.Sessions[0].ReportID != events[0].ReportID {
				t.Fatalf("second publication not confirmed: %+v, %+v", doc, events)
			}
			latest := doc.Sessions[0].ReportID
			writePublicationFile(t, path, v1)
			writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash(v1))
			observer.scan()
			doc, _ = a.store.Reviews()
			if len(doc.Reports) != 2 || doc.Sessions[0].ReportID != latest || len(publicationEvents(d)) != 0 {
				t.Fatal("historical receipt selected another version or replayed", doc)
			}
		})
	}
}

func TestReviewPublicationRecoversProjectReportsWithoutReplaying(t *testing.T) {
	a, storeDir, rec, path := publicationFixture(t, provider.Codex)
	writePublicationFile(t, path, "valid before startup")
	writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash("valid before startup"))
	d := a.currentEvents()
	publicationObserver(t, a, rec, observerBaselineRecover).scan()
	doc, err := a.store.Reviews()
	if err != nil || len(doc.Reports) != 1 || len(publicationEvents(d)) != 0 {
		t.Fatal("startup did not recover silently", doc, err)
	}
	a = NewAppWithStore(state.NewStore(storeDir))
	installPublicationTerminals(t, a)
	d = a.currentEvents()
	observer := publicationObserver(t, a, rec, observerBaselineRecover)
	observer.scan()
	if len(publicationEvents(d)) != 0 {
		t.Fatal("persisted receipt replayed")
	}
	writePublicationFile(t, path, "new after startup")
	writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash("new after startup"))
	observer.scan()
	if len(publicationEvents(d)) != 1 {
		t.Fatal("new delivery after startup was lost")
	}
}

func TestReviewPublicationRejectsInvalidContentAndDoesNotRepeatManualCapture(t *testing.T) {
	a, _, rec, path := publicationFixture(t, provider.Claude)
	d := a.currentEvents()
	observer := publicationObserver(t, a, rec, observerBaselineLive)
	for _, body := range []string{"", " \n", "bad\x00text", "\xff", strings.Repeat("a", (64<<10)+1)} {
		writePublicationFile(t, path, body)
		writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash(body))
		if observer.scan() {
			t.Fatal("invalid content caused a retry polling loop")
		}
	}
	doc, _ := a.store.Reviews()
	if len(doc.Reports) != 0 || len(publicationEvents(d)) != 0 {
		t.Fatal("invalid report became a delivery", doc)
	}
	writePublicationFile(t, path, "a valid report")
	writePublicationFile(t, filepath.Join(filepath.Dir(path), "report.ready.json"), strings.Repeat(" ", 1025))
	observer.scan()
	if len(publicationEvents(d)) != 0 {
		t.Fatal("oversized receipt became a delivery")
	}
	manual, err := a.CaptureReviewReport(rec.ID)
	if err != nil {
		t.Fatal(err)
	}
	writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash(manual.Body))
	observer.scan()
	doc, _ = a.store.Reviews()
	if len(doc.Reports) != 1 || doc.Sessions[0].ReportID != manual.ID || len(publicationEvents(d)) != 0 {
		t.Fatal("manual capture followed by receipt duplicated the same report", doc)
	}
}

func TestReviewPublicationRequiresDurableCommitAndRetainsStartupBaselineOnRetry(t *testing.T) {
	for _, mode := range []observerBaselineMode{observerBaselineLive, observerBaselineRecover} {
		a, storeDir, rec, path := publicationFixture(t, provider.Antigravity)
		d := a.currentEvents()
		observer := publicationObserver(t, a, rec, mode)
		writePublicationFile(t, path, "confirmed report")
		writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash("confirmed report"))
		docPath := filepath.Join(storeDir, "reviews.json")
		valid, err := os.ReadFile(docPath)
		if err != nil {
			t.Fatal(err)
		}
		writePublicationFile(t, docPath, "invalid document fixture")
		if !observer.scan() || len(publicationEvents(d)) != 0 {
			t.Fatal("a failed state commit must be retriable and silent")
		}
		writePublicationFile(t, docPath, string(valid))
		observer.scan()
		doc, err := a.store.Reviews()
		wantEvents := 1
		if mode == observerBaselineRecover {
			wantEvents = 0
		}
		if err != nil || len(doc.Reports) != 1 || len(publicationEvents(d)) != wantEvents {
			t.Fatal("recovered commit had wrong delivery semantics", mode, doc, err)
		}
	}
}

func TestReviewPublicationCannotCommitForDeletedOrPendingDeletion(t *testing.T) {
	for _, pending := range []bool{false, true} {
		a, _, rec, path := publicationFixture(t, provider.Codex)
		d := a.currentEvents()
		observer := publicationObserver(t, a, rec, observerBaselineLive)
		writePublicationFile(t, path, "new report")
		writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash("new report"))
		var err error
		if pending {
			err = a.store.BeginReviewDeletion(rec.ID, rec.ChildID)
		} else {
			err = a.store.DeleteReviewSession(rec.ID)
		}
		if err != nil {
			t.Fatal(err)
		}
		observer.scan()
		doc, err := a.store.Reviews()
		if err != nil || len(doc.Reports) != 0 || len(publicationEvents(d)) != 0 {
			t.Fatal("late publication committed for a deleted relation", doc, err)
		}
	}
}

func TestReviewPublicationWatcherOnlyWatchesActiveReviewsAndStopsOnClose(t *testing.T) {
	a, _, rec, path := publicationFixture(t, provider.Antigravity)
	// Start live terminal for rec so it is actively watched.
	if err := a.terms.Start(rec.RuntimeToken, "fixture", rec.Dir); err != nil {
		t.Fatal(err)
	}
	// Add a closed historical review whose terminal is NOT running.
	closedRec := rec
	closedRec.ID = "closed-historical-review"
	closedRec.RuntimeToken = "closed-runtime"
	closedRec.ChildID = "antigravity:01900000-0000-7000-8000-000000000009"
	closedRec.ReportPath, _ = reviewfs.Path(closedRec.Dir, closedRec.ID, "report.md")
	if err := reviewfs.Ensure(closedRec.Dir, closedRec.ID, true); err != nil {
		t.Fatal(err)
	}
	if err := a.store.PutReviewSession(closedRec); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	a.lifecycle.ctx = ctx
	d := a.currentEvents()
	done := make(chan struct{})
	go func() { defer close(done); a.runReviewWatches(ctx) }()
	defer func() {
		cancel()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatal("publication worker failed to stop")
		}
	}()
	select {
	case <-d.wake:
		_ = d.take()
	case <-time.After(5 * time.Second):
		t.Fatal("review watcher did not initialize")
	}
	waitReceipt := func(reviewID string) {
		t.Helper()
		deadline := time.After(5 * time.Second)
		for {
			select {
			case <-d.wake:
				for _, receipt := range publicationEvents(d) {
					if receipt.ReviewID == reviewID && receipt.ReportID != "" {
						return
					}
				}
			case <-deadline:
				t.Fatal("no automatic report delivery after filesystem publication", reviewID)
			}
		}
	}
	// External edits to a closed historical review must NOT be watched or auto-committed.
	writePublicationFile(t, closedRec.ReportPath, "external edit on closed review")
	writePublicationReceipt(t, closedRec.ReportPath, closedRec.ID, state.ReviewTextHash("external edit on closed review"))
	// Active review delivers automatically.
	writePublicationFile(t, path, "first delivery after startup")
	writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash("first delivery after startup"))
	waitReceipt(rec.ID)

	// Start a new active review and verify delivery.
	newRec := rec
	newRec.ID = "new-review"
	newRec.RuntimeToken = "new-review-runtime"
	newRec.ChildID = "antigravity:01900000-0000-7000-8000-000000000002"
	newRec.ReportPath, _ = reviewfs.Path(newRec.Dir, newRec.ID, "report.md")
	if err := reviewfs.Ensure(newRec.Dir, newRec.ID, true); err != nil {
		t.Fatal(err)
	}
	if err := a.terms.Start(newRec.RuntimeToken, "fixture", newRec.Dir); err != nil {
		t.Fatal(err)
	}
	if err := a.store.PutReviewSession(newRec); err != nil {
		t.Fatal(err)
	}
	a.review.signalWatch()
	writePublicationFile(t, newRec.ReportPath, "automatically published")
	writePublicationReceipt(t, newRec.ReportPath, newRec.ID, state.ReviewTextHash("automatically published"))
	waitReceipt(newRec.ID)

	writePublicationFile(t, path, "second delivery after startup")
	writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash("second delivery after startup"))
	waitReceipt(rec.ID)

	// Verify closed historical review still has zero committed reports.
	doc, err := a.store.Reviews()
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range doc.Reports {
		if r.ReviewID == closedRec.ID {
			t.Fatalf("closed historical review unexpectedly committed external report: %+v", r)
		}
	}
}

func TestReviewPublicationEmitsReturnEventWhenAnotherInstancePersistedReportFirst(t *testing.T) {
	a1, storeDir, rec, path := publicationFixture(t, provider.Codex)
	a2 := NewAppWithStore(state.NewStore(storeDir))
	installPublicationTerminals(t, a2)
	a2.providers = a2.newProviderRegistry(false)

	d1, d2 := a1.currentEvents(), a2.currentEvents()
	obs1 := publicationObserver(t, a1, rec, observerBaselineRecover)
	obs2 := publicationObserver(t, a2, rec, observerBaselineRecover)
	obs1.scan()
	obs2.scan()
	if len(publicationEvents(d1)) != 0 || len(publicationEvents(d2)) != 0 {
		t.Fatal("empty startup scan emitted report event")
	}

	const v1 = "# Multi-instance report\n"
	writePublicationFile(t, path, v1)
	writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash(v1))
	obs1.scan()
	ev1 := publicationEvents(d1)
	if len(ev1) != 1 || ev1[0].ReviewID != rec.ID || ev1[0].ReportID == "" {
		t.Fatalf("winning instance did not emit report event: %+v", ev1)
	}

	obs2.scan()
	ev2 := publicationEvents(d2)
	if len(ev2) != 1 || ev2[0] != ev1[0] {
		t.Fatalf("second instance lost return event after cross-instance commit: got=%+v want=%+v", ev2, ev1)
	}
	obs2.scan()
	if len(publicationEvents(d2)) != 0 {
		t.Fatal("second instance replayed already announced report")
	}
}

func TestReviewPublicationReopenedTerminalIgnoresExternalEditsMadeWhileClosed(t *testing.T) {
	a, _, rec, path := publicationFixture(t, provider.Antigravity)
	if err := a.terms.Start(rec.RuntimeToken, "fixture", rec.Dir); err != nil {
		t.Fatal(err)
	}
	// Also seed a historical review that is already closed at watcher startup.
	closedRec := rec
	closedRec.ID = "closed-at-startup"
	closedRec.RuntimeToken = "closed-at-startup-runtime"
	closedRec.ChildID = "antigravity:01900000-0000-7000-8000-000000000010"
	closedRec.ReportPath, _ = reviewfs.Path(closedRec.Dir, closedRec.ID, "report.md")
	if err := reviewfs.Ensure(closedRec.Dir, closedRec.ID, true); err != nil {
		t.Fatal(err)
	}
	if err := a.store.PutReviewSession(closedRec); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	d := a.currentEvents()
	watches := newReviewReportWatches(a, ctx, d)
	defer watches.close()

	observe := func() {
		t.Helper()
		doc, err := a.store.Reviews()
		if err != nil {
			t.Fatal(err)
		}
		watches.observe(doc)
	}

	// Startup: rec is active, closedRec is closed.
	observe()
	if len(watches.watches) != 1 {
		t.Fatalf("expected 1 active watch at startup, got %d", len(watches.watches))
	}

	// Close rec's terminal so neither review has an active watch.
	a.terms.Kill(rec.RuntimeToken)
	observe()
	if len(watches.watches) != 0 {
		t.Fatalf("expected 0 watches after closing review terminal, got %d", len(watches.watches))
	}

	// External edits while both review terminals are closed (test both minimal and explicit-hash receipts).
	const externalActive = "# External edit while closed (previously active)\n"
	writePublicationFile(t, path, externalActive)
	writeMinimalPublicationReceipt(t, path, rec.ID)

	const externalStartupClosed = "# External edit while closed (closed at startup)\n"
	writePublicationFile(t, closedRec.ReportPath, externalStartupClosed)
	writePublicationReceipt(t, closedRec.ReportPath, closedRec.ID, state.ReviewTextHash(externalStartupClosed))

	// Reopen both review terminals via their persisted ChildIDs.
	if err := a.terms.Start(rec.ChildID, "fixture", rec.Dir); err != nil {
		t.Fatal(err)
	}
	if err := a.terms.Start(closedRec.ChildID, "fixture", closedRec.Dir); err != nil {
		t.Fatal(err)
	}
	observe()

	// Neither reopened review may auto-commit or broadcast the external edits made while closed.
	doc, err := a.store.Reviews()
	if err != nil {
		t.Fatal(err)
	}
	if len(doc.Reports) != 0 {
		t.Fatalf("reopening closed review terminals unexpectedly committed external edits: %+v", doc.Reports)
	}
	if events := publicationEvents(d); len(events) != 0 {
		t.Fatalf("reopening closed review terminals unexpectedly emitted report events: %+v", events)
	}

	waitReceipt := func(reviewID string) deliveryChange {
		t.Helper()
		deadline := time.After(5 * time.Second)
		for {
			select {
			case <-d.wake:
				for _, receipt := range publicationEvents(d) {
					if receipt.ReviewID == reviewID && receipt.ReportID != "" {
						return receipt
					}
				}
			case <-deadline:
				t.Fatalf("no automatic report delivery after active write for %s", reviewID)
			}
		}
	}

	// Subsequent publications while the reopened terminals are active MUST deliver normally.
	const activeV2 = "# Fresh report written by reopened active review\n"
	writePublicationFile(t, path, activeV2)
	writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash(activeV2))
	ev1 := waitReceipt(rec.ID)

	const closedV2 = "# Fresh report written after opening historical review\n"
	writePublicationFile(t, closedRec.ReportPath, closedV2)
	writePublicationReceipt(t, closedRec.ReportPath, closedRec.ID, state.ReviewTextHash(closedV2))
	ev2 := waitReceipt(closedRec.ID)

	doc, err = a.store.Reviews()
	if err != nil {
		t.Fatal(err)
	}
	if len(doc.Reports) != 2 {
		t.Fatalf("expected exactly 2 active reports (excluding external edits), got %+v", doc.Reports)
	}
	seenBodies := map[string]string{}
	for _, r := range doc.Reports {
		seenBodies[r.ReviewID] = r.Body
	}
	if seenBodies[rec.ID] != activeV2 || seenBodies[closedRec.ID] != closedV2 {
		t.Fatalf("unexpected persisted report bodies: %+v", seenBodies)
	}
	if ev1.ReportID == "" || ev2.ReportID == "" {
		t.Fatalf("missing report ids in events: %+v %+v", ev1, ev2)
	}
}

func openExclusiveWindowsFile(t *testing.T, path string) windows.Handle {
	t.Helper()
	ptr, err := windows.UTF16PtrFromString(path)
	if err != nil {
		t.Fatal(err)
	}
	h, err := windows.CreateFile(ptr, windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING, windows.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		t.Fatalf("exclusive open %s: %v", path, err)
	}
	return h
}

func waitReviewReportReceipt(t *testing.T, d *eventDispatcher, reviewID string) deliveryChange {
	t.Helper()
	deadline := time.After(5 * time.Second)
	for {
		select {
		case <-d.wake:
			for _, receipt := range publicationEvents(d) {
				if receipt.ReviewID == reviewID && receipt.ReportID != "" {
					return receipt
				}
			}
		case <-deadline:
			t.Fatalf("no automatic report delivery for %s", reviewID)
		}
	}
}

func TestReviewPublicationReopenCapturesPreOpenBaselineBeforeObserve(t *testing.T) {
	t.Run("first report written before observe after reopen is delivered", func(t *testing.T) {
		a, _, rec, path := publicationFixture(t, provider.Claude)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		d := a.currentEvents()
		watches := newReviewReportWatches(a, ctx, d)
		defer watches.close()

		observe := func() {
			t.Helper()
			doc, err := a.store.Reviews()
			if err != nil {
				t.Fatal(err)
			}
			watches.observe(doc)
		}

		// Confirm closed state first.
		observe()
		if len(watches.watches) != 0 {
			t.Fatalf("expected 0 watches while closed, got %d", len(watches.watches))
		}

		// Reopen via real StartSession, then write V1 + minimal receipt BEFORE observe runs.
		if _, err := a.StartSession(rec.ChildID, rec.Dir); err != nil {
			t.Fatal(err)
		}
		if _, _, ok := a.activeReviewTicket(rec); !ok {
			t.Fatal("expected reopened review terminal to be active")
		}
		const v1 = "# First report written before observe\n"
		writePublicationFile(t, path, v1)
		writeMinimalPublicationReceipt(t, path, rec.ID)

		// Now outer loop processes the wake. V1 MUST be delivered, not swallowed.
		observe()
		doc, err := a.store.Reviews()
		if err != nil || len(doc.Reports) != 1 || doc.Reports[0].Body != v1 {
			t.Fatalf("V1 written before observe was lost: reports=%+v err=%v", doc.Reports, err)
		}
		if events := publicationEvents(d); len(events) != 1 || events[0].ReviewID != rec.ID {
			t.Fatalf("expected 1 review_report event for V1, got %+v", events)
		}

		// Subsequent V2 also delivers normally.
		const v2 = "# Second report after reopen\n"
		t2 := time.Now().Add(2 * time.Second)
		writePublicationFile(t, path, v2)
		_ = os.Chtimes(path, t2, t2)
		writeMinimalPublicationReceipt(t, path, rec.ID)
		_ = os.Chtimes(filepath.Join(filepath.Dir(path), reviewfs.ReportReceiptName), t2, t2)
		waitReviewReportReceipt(t, d, rec.ID)
		doc, err = a.store.Reviews()
		if err != nil || len(doc.Reports) != 2 || doc.Reports[1].Body != v2 {
			t.Fatalf("V2 did not deliver: reports=%+v err=%v", doc.Reports, err)
		}
	})

	t.Run("pre-open external edit ignored while post-open overwrite before observe delivers", func(t *testing.T) {
		a, _, rec, path := publicationFixture(t, provider.Claude)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		d := a.currentEvents()
		watches := newReviewReportWatches(a, ctx, d)
		defer watches.close()

		observe := func() {
			t.Helper()
			doc, err := a.store.Reviews()
			if err != nil {
				t.Fatal(err)
			}
			watches.observe(doc)
		}

		observe()

		// External write while closed.
		const ext1 = "# External edit 1 while closed\n"
		writePublicationFile(t, path, ext1)
		writeMinimalPublicationReceipt(t, path, rec.ID)

		if _, err := a.StartSession(rec.ChildID, rec.Dir); err != nil {
			t.Fatal(err)
		}
		observe()
		if doc, err := a.store.Reviews(); err != nil || len(doc.Reports) != 0 || len(publicationEvents(d)) != 0 {
			t.Fatalf("pre-open external edit leaked on reopen: %+v %v", doc.Reports, err)
		}

		// Close again, write another external edit, reopen, then IMMEDIATELY write a fresh report before observe.
		a.TermKill(rec.ChildID)
		observe()
		const ext2 = "# External edit 2 while closed\n"
		writePublicationFile(t, path, ext2)
		writeMinimalPublicationReceipt(t, path, rec.ID)

		if _, err := a.StartSession(rec.ChildID, rec.Dir); err != nil {
			t.Fatal(err)
		}
		const fresh = "# Fresh post-open report written before observe\n"
		tNext := time.Now().Add(2 * time.Second)
		writePublicationFile(t, path, fresh)
		_ = os.Chtimes(path, tNext, tNext)
		writeMinimalPublicationReceipt(t, path, rec.ID)
		_ = os.Chtimes(filepath.Join(filepath.Dir(path), reviewfs.ReportReceiptName), tNext, tNext)

		observe()
		doc, err := a.store.Reviews()
		if err != nil || len(doc.Reports) != 1 || doc.Reports[0].Body != fresh {
			t.Fatalf("fresh post-open report before observe was lost: %+v %v", doc.Reports, err)
		}
		if events := publicationEvents(d); len(events) != 1 || events[0].ReviewID != rec.ID {
			t.Fatalf("expected 1 review_report event, got %+v", events)
		}
	})

	t.Run("startup reopen before watcher init ignores pre-open external edit and delivers new write", func(t *testing.T) {
		a, _, rec, path := publicationFixture(t, provider.Claude)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		d := a.currentEvents()
		watches := newReviewReportWatches(a, ctx, d)
		defer watches.close()

		// External edit already on disk before startup restore opens the terminal.
		const external = "# External edit on disk before startup restore\n"
		writePublicationFile(t, path, external)
		writeMinimalPublicationReceipt(t, path, rec.ID)

		// Startup restore opens the review terminal BEFORE watches.observe has ever initialized.
		if _, err := a.StartSession(rec.ChildID, rec.Dir); err != nil {
			t.Fatal(err)
		}
		doc, err := a.store.Reviews()
		if err != nil {
			t.Fatal(err)
		}
		watches.observe(doc)
		doc, err = a.store.Reviews()
		if err != nil || len(doc.Reports) != 0 || len(publicationEvents(d)) != 0 {
			t.Fatalf("startup reopen before watcher init committed pre-open external edit: %+v %v", doc.Reports, err)
		}

		// Active write after startup reopen delivers normally.
		const fresh = "# Fresh report after startup reopen\n"
		tNext := time.Now().Add(2 * time.Second)
		writePublicationFile(t, path, fresh)
		_ = os.Chtimes(path, tNext, tNext)
		writeMinimalPublicationReceipt(t, path, rec.ID)
		_ = os.Chtimes(filepath.Join(filepath.Dir(path), reviewfs.ReportReceiptName), tNext, tNext)
		waitReviewReportReceipt(t, d, rec.ID)
		doc, err = a.store.Reviews()
		if err != nil || len(doc.Reports) != 1 || doc.Reports[0].Body != fresh {
			t.Fatalf("active write after startup reopen failed: %+v %v", doc.Reports, err)
		}
	})
}

func TestReviewPublicationReopenLockedPreOpenReceiptDistinguishesNewWrite(t *testing.T) {
	t.Run("locked receipt unlocked then new report A delivers", func(t *testing.T) {
		a, _, rec, path := publicationFixture(t, provider.Claude)
		receiptPath := filepath.Join(filepath.Dir(path), reviewfs.ReportReceiptName)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		d := a.currentEvents()
		watches := newReviewReportWatches(a, ctx, d)
		defer watches.close()

		observe := func() {
			t.Helper()
			doc, err := a.store.Reviews()
			if err != nil {
				t.Fatal(err)
			}
			watches.observe(doc)
		}

		observe()
		writePublicationFile(t, path, "# Pre-open old report\n")
		writeMinimalPublicationReceipt(t, path, rec.ID)
		handle := openExclusiveWindowsFile(t, receiptPath)
		closedHandle := false
		defer func() {
			if !closedHandle {
				_ = windows.CloseHandle(handle)
			}
		}()

		if _, err := a.StartSession(rec.ChildID, rec.Dir); err != nil {
			t.Fatal(err)
		}
		observe()

		// Release lock, then write new Report A + minimal receipt.
		if err := windows.CloseHandle(handle); err != nil {
			t.Fatal(err)
		}
		closedHandle = true

		const reportA = "# Report A after lock release\n"
		tA := time.Now().Add(2 * time.Second)
		writePublicationFile(t, path, reportA)
		_ = os.Chtimes(path, tA, tA)
		writeMinimalPublicationReceipt(t, path, rec.ID)
		_ = os.Chtimes(receiptPath, tA, tA)

		waitReviewReportReceipt(t, d, rec.ID)
		doc, err := a.store.Reviews()
		if err != nil || len(doc.Reports) != 1 || doc.Reports[0].Body != reportA {
			t.Fatalf("Report A after locked pre-open receipt was swallowed: %+v %v", doc.Reports, err)
		}

		const reportB = "# Report B after A\n"
		tB := tA.Add(2 * time.Second)
		writePublicationFile(t, path, reportB)
		_ = os.Chtimes(path, tB, tB)
		writeMinimalPublicationReceipt(t, path, rec.ID)
		_ = os.Chtimes(receiptPath, tB, tB)
		waitReviewReportReceipt(t, d, rec.ID)
		doc, err = a.store.Reviews()
		if err != nil || len(doc.Reports) != 2 || doc.Reports[1].Body != reportB {
			t.Fatalf("Report B did not deliver: %+v %v", doc.Reports, err)
		}
	})

	t.Run("locked receipt unlocked without new write keeps old report ignored", func(t *testing.T) {
		a, _, rec, path := publicationFixture(t, provider.Claude)
		receiptPath := filepath.Join(filepath.Dir(path), reviewfs.ReportReceiptName)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		d := a.currentEvents()
		watches := newReviewReportWatches(a, ctx, d)
		defer watches.close()

		observe := func() {
			t.Helper()
			doc, err := a.store.Reviews()
			if err != nil {
				t.Fatal(err)
			}
			watches.observe(doc)
		}

		observe()
		writePublicationFile(t, path, "# Unchanged pre-open report\n")
		writeMinimalPublicationReceipt(t, path, rec.ID)
		handle := openExclusiveWindowsFile(t, receiptPath)
		closedHandle := false
		defer func() {
			if !closedHandle {
				_ = windows.CloseHandle(handle)
			}
		}()

		if _, err := a.StartSession(rec.ChildID, rec.Dir); err != nil {
			t.Fatal(err)
		}
		observe()

		if err := windows.CloseHandle(handle); err != nil {
			t.Fatal(err)
		}
		closedHandle = true

		// Wait past the 2s retry interval so the observer retries reading the unchanged pre-open files.
		time.Sleep(2400 * time.Millisecond)
		doc, err := a.store.Reviews()
		if err != nil || len(doc.Reports) != 0 || len(publicationEvents(d)) != 0 {
			t.Fatalf("unchanged pre-open locked report was unexpectedly committed: %+v %v", doc.Reports, err)
		}

		// Subsequent active write still delivers.
		const reportNext = "# Active write after unchanged unlock\n"
		tNext := time.Now().Add(2 * time.Second)
		writePublicationFile(t, path, reportNext)
		_ = os.Chtimes(path, tNext, tNext)
		writeMinimalPublicationReceipt(t, path, rec.ID)
		_ = os.Chtimes(receiptPath, tNext, tNext)
		waitReviewReportReceipt(t, d, rec.ID)
		doc, err = a.store.Reviews()
		if err != nil || len(doc.Reports) != 1 || doc.Reports[0].Body != reportNext {
			t.Fatalf("active write after unchanged unlock failed: %+v %v", doc.Reports, err)
		}
	})

	t.Run("locked report.md unlocked then new report A delivers", func(t *testing.T) {
		a, _, rec, path := publicationFixture(t, provider.Claude)
		receiptPath := filepath.Join(filepath.Dir(path), reviewfs.ReportReceiptName)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		d := a.currentEvents()
		watches := newReviewReportWatches(a, ctx, d)
		defer watches.close()

		observe := func() {
			t.Helper()
			doc, err := a.store.Reviews()
			if err != nil {
				t.Fatal(err)
			}
			watches.observe(doc)
		}

		observe()
		t0 := time.Now().Add(-10 * time.Second)
		writePublicationFile(t, path, "# Locked pre-open report\n")
		_ = os.Chtimes(path, t0, t0)
		writeMinimalPublicationReceipt(t, path, rec.ID)
		_ = os.Chtimes(receiptPath, t0, t0)
		handle := openExclusiveWindowsFile(t, path)
		closedHandle := false
		defer func() {
			if !closedHandle {
				_ = windows.CloseHandle(handle)
			}
		}()

		if _, err := a.StartSession(rec.ChildID, rec.Dir); err != nil {
			t.Fatal(err)
		}
		observe()

		if err := windows.CloseHandle(handle); err != nil {
			t.Fatal(err)
		}
		closedHandle = true

		const reportA = "# New report after report.md unlock\n"
		tA := time.Now().Add(2 * time.Second)
		writePublicationFile(t, path, reportA)
		_ = os.Chtimes(path, tA, tA)
		writeMinimalPublicationReceipt(t, path, rec.ID)
		_ = os.Chtimes(receiptPath, tA, tA)

		waitReviewReportReceipt(t, d, rec.ID)
		doc, err := a.store.Reviews()
		if err != nil || len(doc.Reports) != 1 || doc.Reports[0].Body != reportA {
			t.Fatalf("new report after report.md unlock was swallowed: %+v %v", doc.Reports, err)
		}
	})
}

func TestReviewPublicationClosedTerminalCannotCommitBeforeObserve(t *testing.T) {
	t.Run("external write after TermKill before observe is rejected", func(t *testing.T) {
		a, _, rec, path := publicationFixture(t, provider.Claude)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		d := a.currentEvents()
		watches := newReviewReportWatches(a, ctx, d)
		defer watches.close()

		observe := func() {
			t.Helper()
			doc, err := a.store.Reviews()
			if err != nil {
				t.Fatal(err)
			}
			watches.observe(doc)
		}

		if _, err := a.StartSession(rec.ChildID, rec.Dir); err != nil {
			t.Fatal(err)
		}
		observe()
		if len(watches.watches) != 1 {
			t.Fatalf("expected 1 active watch, got %d", len(watches.watches))
		}

		a.TermKill(rec.ChildID)
		if _, _, ok := a.activeReviewTicket(rec); ok {
			t.Fatal("review terminal still active after TermKill")
		}

		// Write BEFORE outer loop runs observe().
		const external = "# External write right after TermKill\n"
		writePublicationFile(t, path, external)
		writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash(external))
		time.Sleep(250 * time.Millisecond)

		observe()
		doc, err := a.store.Reviews()
		if err != nil || len(doc.Reports) != 0 || len(publicationEvents(d)) != 0 {
			t.Fatalf("closed review committed external write before observe: reports=%+v err=%v", doc.Reports, err)
		}
	})

	t.Run("direct terminal kill blocks late observer scan via identity ticket", func(t *testing.T) {
		a, _, rec, path := publicationFixture(t, provider.Claude)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		d := a.currentEvents()
		watches := newReviewReportWatches(a, ctx, d)
		defer watches.close()

		observe := func() {
			t.Helper()
			doc, err := a.store.Reviews()
			if err != nil {
				t.Fatal(err)
			}
			watches.observe(doc)
		}

		if _, err := a.StartSession(rec.ChildID, rec.Dir); err != nil {
			t.Fatal(err)
		}
		observe()

		// Bypass App.TermKill synchronous watch cancellation to prove WhileIdentityCurrent
		// alone prevents stale commits even while the old directory watch goroutine is alive.
		a.terms.Kill(rec.ChildID)
		const external = "# External write after direct terminal Kill\n"
		writePublicationFile(t, path, external)
		writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash(external))
		time.Sleep(250 * time.Millisecond)

		observe()
		doc, err := a.store.Reviews()
		if err != nil || len(doc.Reports) != 0 || len(publicationEvents(d)) != 0 {
			t.Fatalf("stale watch committed after direct terminal Kill: reports=%+v err=%v", doc.Reports, err)
		}
	})

	t.Run("fast close external edit and reopen same childID before observe", func(t *testing.T) {
		a, _, rec, path := publicationFixture(t, provider.Claude)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		d := a.currentEvents()
		watches := newReviewReportWatches(a, ctx, d)
		defer watches.close()

		observe := func() {
			t.Helper()
			doc, err := a.store.Reviews()
			if err != nil {
				t.Fatal(err)
			}
			watches.observe(doc)
		}

		if _, err := a.StartSession(rec.ChildID, rec.Dir); err != nil {
			t.Fatal(err)
		}
		observe()

		// Close, externally edit, and reopen the SAME ChildID all before observe runs.
		a.TermKill(rec.ChildID)
		const external = "# External edit between fast close and reopen\n"
		writePublicationFile(t, path, external)
		writeMinimalPublicationReceipt(t, path, rec.ID)
		if _, err := a.StartSession(rec.ChildID, rec.Dir); err != nil {
			t.Fatal(err)
		}
		time.Sleep(200 * time.Millisecond)

		observe()
		doc, err := a.store.Reviews()
		if err != nil || len(doc.Reports) != 0 || len(publicationEvents(d)) != 0 {
			t.Fatalf("external edit between fast close/reopen leaked: reports=%+v err=%v", doc.Reports, err)
		}

		const fresh = "# Fresh report from replacement terminal instance\n"
		tNext := time.Now().Add(2 * time.Second)
		writePublicationFile(t, path, fresh)
		_ = os.Chtimes(path, tNext, tNext)
		writeMinimalPublicationReceipt(t, path, rec.ID)
		_ = os.Chtimes(filepath.Join(filepath.Dir(path), reviewfs.ReportReceiptName), tNext, tNext)
		waitReviewReportReceipt(t, d, rec.ID)
		doc, err = a.store.Reviews()
		if err != nil || len(doc.Reports) != 1 || doc.Reports[0].Body != fresh {
			t.Fatalf("replacement terminal failed to deliver fresh report: %+v %v", doc.Reports, err)
		}
	})
}
