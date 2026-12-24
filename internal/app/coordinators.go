package app

import (
	"context"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/agent"
	"github.com/gp-alex-chen/claude-session-manager/internal/notify"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewtool"
	"github.com/gp-alex-chen/claude-session-manager/internal/terminal"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

type lifecycleCoordinator struct {
	mu              sync.Mutex
	ctx             context.Context
	cancel          context.CancelFunc
	id              uint64
	stopping        bool
	stoppingDone    chan struct{}
	watcher         *agent.Watcher
	completionBadge *notify.TaskbarBadge
	windowIcon      *notify.WindowIcon
}

type restoreCoordinator struct {
	// mu protects leases and their consumed/preparation state.
	mu      sync.Mutex
	batches map[string]*sessionRestoreBatch

	// The original startup intent is generation-bound and remains protected
	// by lifecycleCoordinator.mu, not the batch lock above.
	savedIDs        []string
	savedReady      bool
	savedGeneration uint64
	savedError      error
	closedIDs       map[string]bool
	startedIDs      map[string]bool
}

type launchCoordinator struct {
	mu         sync.Mutex
	agentMu    sync.Mutex
	pending    map[string]*pendingAgentLaunch
	startPTYFn func(string, string, string) error
}

type pendingAdoption struct {
	id        string
	count     int
	cancelled atomic.Bool
}

type adoptionTracker struct {
	mu        sync.Mutex
	pending   map[string]*pendingAdoption
	cancelled map[string]struct{}
}

type fileMeta struct {
	exists  bool
	size    int64
	modTime time.Time
}

type reviewBaselineSnapshot struct {
	known        bool
	hasPub       bool
	sha256       string
	unreadable   bool
	reportSHA256 string
	reportMeta   fileMeta
	receiptMeta  fileMeta
	capturedAt   time.Time
}

type reviewLaunchBaseline struct {
	ticket terminal.IdentityTicket
	snap   reviewBaselineSnapshot
}

type reviewWatchCancel struct {
	ticket terminal.IdentityTicket
	cancel context.CancelFunc
}

type reviewCoordinator struct {
	deleteMu          sync.Mutex
	closeTasks        sync.Map
	manualReports     sync.Map
	launching         sync.Map
	watchMu           sync.Mutex
	launchBaselines   map[string]reviewLaunchBaseline
	activeCancels     map[string][]reviewWatchCancel
	feedbackWake      chan struct{}
	agReceiptTimeout  time.Duration
	agReceiptInterval time.Duration
	listenDraftFn     func(context.Context, func(context.Context, uint32, reviewtool.DraftRequest) reviewtool.Result) (string, <-chan struct{}, error)
	skillMu           sync.Mutex
	skillSnapshot     *fetchedReviewSkill
	skillRawURL       string
	skillPageURL      string
	skillHTTPClient   *http.Client
	skillHomeDirFn    func() (string, error)
}

func (c *reviewCoordinator) listenDraft(ctx context.Context, handle func(context.Context, uint32, reviewtool.DraftRequest) reviewtool.Result) (string, <-chan struct{}, error) {
	listen := c.listenDraftFn
	if listen == nil {
		listen = reviewtool.ListenDraft
	}
	return listen(ctx, handle)
}

func (c *reviewCoordinator) markLaunching(id string, active bool) {
	if id == "" {
		return
	}
	if active {
		c.launching.Store(id, struct{}{})
		return
	}
	c.launching.Delete(id)
}

func (c *reviewCoordinator) isLaunching(id string) bool {
	if id == "" {
		return false
	}
	_, ok := c.launching.Load(id)
	return ok
}

func (c *reviewCoordinator) signalWatch() {
	select {
	case c.feedbackWake <- struct{}{}:
	default:
	}
}

func (c *reviewCoordinator) noteManualReport(id string) {
	if id != "" {
		c.manualReports.Store(id, struct{}{})
	}
}

func (c *reviewCoordinator) takeManualReport(id string) bool {
	if id == "" {
		return false
	}
	_, ok := c.manualReports.LoadAndDelete(id)
	return ok
}

type fileTaskCoordinator struct {
	mu           sync.Mutex
	targets      map[string]*fileTaskTarget
	chooseFileFn func(context.Context, runtime.OpenDialogOptions) (string, error)
}

func (c *fileTaskCoordinator) choose(ctx context.Context, options runtime.OpenDialogOptions) (string, error) {
	choose := c.chooseFileFn
	if choose == nil {
		choose = runtime.OpenFileDialog
	}
	return choose(ctx, options)
}

// The UI normally sends immediately after preparation. Bound abandoned
// confirmations even if the WebView disappears without canceling.
const fileConfirmationTTL = 2 * time.Minute

func (c *fileTaskCoordinator) put(id string, target *fileTaskTarget) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	revoke := func() { c.take(id) }
	target.detach = target.ticket.OnClose(revoke)
	if target.detach == nil {
		return false
	}
	target.expiry = time.AfterFunc(fileConfirmationTTL, revoke)
	if c.targets == nil {
		c.targets = map[string]*fileTaskTarget{}
	}
	c.targets[id] = target
	return true
}

// A send, cancellation, timeout or PTY close can claim the ticket only once.
func (c *fileTaskCoordinator) take(id string) *fileTaskTarget {
	c.mu.Lock()
	target := c.targets[id]
	delete(c.targets, id)
	c.mu.Unlock()
	if target != nil {
		target.expiry.Stop()
		target.detach()
	}
	return target
}
