package app

import (
	"context"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

const preferenceFlushTimeout = 2 * time.Second

type flushRequest func(context.Context, string, func()) func()

func requestPreferenceFlush(ctx context.Context, reason string, ready func()) func() {
	id := uuid.NewString()
	cancel := runtime.EventsOnce(ctx, "app:exit-ready:"+id, func(...interface{}) { ready() })
	runtime.EventsEmit(ctx, "app:prepare-exit", reason, id)
	return cancel
}

func waitForPreferences(ctx context.Context, reason string, request flushRequest) {
	ready := make(chan struct{})
	cancel := request(ctx, reason, func() { close(ready) })
	defer cancel()
	select {
	case <-ready:
	case <-ctx.Done():
	case <-time.After(preferenceFlushTimeout):
	}
}

// WindowCloseHandler defers the first native close without blocking the UI
// thread. The WebView must still be able to complete its queued Go bindings.
func WindowCloseHandler() func(context.Context) bool {
	return newWindowCloseHandler(requestPreferenceFlush, runtime.Quit)
}

func newWindowCloseHandler(request flushRequest, quit func(context.Context)) func(context.Context) bool {
	var once sync.Once
	var ready atomic.Bool
	return func(ctx context.Context) bool {
		if ready.Load() {
			return false
		}
		once.Do(func() {
			go func() {
				waitForPreferences(ctx, "window", request)
				ready.Store(true)
				quit(ctx)
			}()
		})
		return true
	}
}
