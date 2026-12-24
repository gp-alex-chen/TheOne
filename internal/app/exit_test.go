package app

import (
	"context"
	"testing"
	"testing/synctest"
	"time"
)

func TestWindowCloseWaitsForPreferencesOnceAndBoundsMissingWebView(t *testing.T) {
	for _, mode := range []string{"ack", "timeout", "canceled"} {
		t.Run(mode, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var ack func()
				requests, unsubscribed := 0, 0
				quits := make(chan struct{}, 2)
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				before := newWindowCloseHandler(func(_ context.Context, reason string, ready func()) func() {
					if reason != "window" {
						t.Errorf("wrong reason %q", reason)
					}
					requests++
					ack = ready
					return func() { unsubscribed++ }
				}, func(context.Context) { quits <- struct{}{} })
				if !before(ctx) || !before(ctx) {
					t.Fatal("closed before flushing")
				}
				synctest.Wait()
				if requests != 1 || len(quits) != 0 {
					t.Fatal("duplicate or premature close", requests, quits)
				}
				switch mode {
				case "ack":
					ack()
				case "timeout":
					time.Sleep(preferenceFlushTimeout)
				case "canceled":
					cancel()
				}
				synctest.Wait()
				if before(ctx) || unsubscribed != 1 || len(quits) != 1 {
					t.Fatal("close did not complete exactly once", unsubscribed, quits)
				}
			})
		})
	}
}
