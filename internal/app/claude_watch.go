package app

import (
	"context"
	"strings"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/agent"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/session"
	"github.com/gp-alex-chen/claude-session-manager/internal/winwatch"
)

// Each watcher delivers its successful snapshots in order. Runtime state is a
// hint to reread the catalog, which still supplies the authoritative identity.
func claudeHistoryObserver(sink provider.EventSink) func([]agent.AgentInfo) {
	var previous map[string]string
	return func(list []agent.AgentInfo) {
		current := make(map[string]string)
		changed := false
		for _, info := range list {
			if info.Kind != "interactive" || session.ValidateID(info.SessionID) != nil {
				continue
			}
			oldName, known := previous[info.SessionID]
			name := info.Name
			if name == "" {
				name = oldName
			}
			current[info.SessionID] = name
			changed = changed || !known || name != oldName
		}
		if previous != nil && changed {
			sink(provider.Event{Kind: provider.EventHistoryChanged, Provider: provider.Claude})
		}
		previous = current
	}
}

func (a *App) signalHistoryChanged(id provider.ID) {
	a.acceptProviderEvent(provider.Event{Kind: provider.EventHistoryChanged, Provider: id})
}

const (
	claudeWatchWindow = 300 * time.Millisecond
	claudeWatchRetry  = 30 * time.Second
)

type claudeWatchOpen func(context.Context, string, func(string) bool, ...winwatch.Options) (<-chan struct{}, error)

func matchClaudeProjectLog(filename string) bool {
	return strings.HasSuffix(strings.ToLower(filename), ".jsonl")
}

func (a *App) startClaudeProjectsWatch(ctx context.Context, dispatcher *eventDispatcher) {
	if catalog := a.sessionCatalog; catalog != nil && catalog.Root() != "" {
		go a.watchClaudeProjects(ctx, dispatcher, catalog, winwatch.WatchDir)
	}
}

func (a *App) watchClaudeProjects(ctx context.Context, dispatcher *eventDispatcher, catalog *session.Catalog, open claudeWatchOpen) {
	runClaudeProjectsWatch(ctx, catalog.Root(), open, func() {
		if ctx.Err() != nil || a.events.Load() != dispatcher {
			return
		}
		// Invalidate only the catalog snapshot, not scan it on the callback.
		catalog.Invalidate()
		if ctx.Err() == nil && a.events.Load() == dispatcher {
			a.acceptEventOn(dispatcher, provider.Event{Kind: provider.EventHistoryChanged, Provider: provider.Claude})
			a.acceptEventOn(dispatcher, provider.Event{Kind: provider.EventUsageChanged, Provider: provider.Claude})
		}
	})
}

func runClaudeProjectsWatch(ctx context.Context, root string, open claudeWatchOpen, changed func()) {
	if root == "" {
		return
	}
	retry := false
	for ctx.Err() == nil {
		changes, err := open(ctx, root, matchClaudeProjectLog, winwatch.Options{Recursive: true})
		if err == nil && changes != nil {
			// Reconcile changes made while registration was unavailable.
			if retry && ctx.Err() == nil {
				changed()
			}
			consumeClaudeProjectsWatch(ctx, changes, changed)
		}
		// Missing projects directories and unavailable OS watching do not
		// block startup. Existing frontend reconciliation remains active.
		retry = true
		timer := time.NewTimer(claudeWatchRetry)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

func consumeClaudeProjectsWatch(ctx context.Context, changes <-chan struct{}, changed func()) {
	var timer *time.Timer
	var due <-chan time.Time
	defer func() {
		if timer != nil {
			timer.Stop()
		}
	}()
	for {
		select {
		case <-ctx.Done():
			// The channel closes only after the Windows handles have been reaped.
			for range changes {
			}
			return
		case _, ok := <-changes:
			if !ok {
				if due != nil && ctx.Err() == nil {
					changed()
				}
				return
			}
			if due == nil {
				// Bound delivery latency even while a JSONL writer is active.
				timer = time.NewTimer(claudeWatchWindow)
				due = timer.C
			}
		case <-due:
			timer = nil
			due = nil
			if ctx.Err() == nil {
				changed()
			}
		}
	}
}
