import {createEventBus} from './events.js';
import { buildWorkspaceCommands } from './commands.js';
import { createDevCssReloader } from './dev-css-reload.js';
import { registerModalDismissal, registerModalIdle } from '../ui/modal.js';
import { createCommandPalette } from '../ui/command-palette.js';
import { resolveLiveSessionToken } from '../sessions/identity.js';
import { createAppState } from '../state/app-state.js';
import { createTermOptions, THEMES } from '../themes/catalog.js';
import { createAgentController } from '../agents/controller.js';
import { playReviewReturn, updateReviewConnections, disposeReviewConnections } from '../reviews/flow.js';
import { DEFAULT_TERMINAL_FONT_SIZE, TERMINAL_FONT_SIZE_STEP } from '../terminal/options.js';
import { createTerminalController } from '../terminal/controller.js';
import { createSessionController } from '../sessions/controller.js';
import { createSettingsController } from '../settings/controller.js';
import { createPreferenceStorage } from '../settings/storage.js';
import { createUpdateController } from '../updates/controller.js';
import { createUsageController } from '../usage/controller.js';
import { createUsageView } from '../usage/view.js';
import { clampProgress } from '../utils.js';
import { createPaneController } from '../panes/controller.js';
import { createWorkspaceController } from '../workspace/controller.js';
import { createQuotaController } from '../quota/controller.js';
import { createQuotaView } from '../quota/view.js';
import { createCompletionController } from '../notifications/controller.js';
import { createReviewController } from '../reviews/controller.js';
import { createReviewDeletionController } from '../reviews/deletion.js';
import { createReviewFeedbackController } from '../reviews/feedback.js';
import { createFileInstructionController } from '../sessions/file-instructions.js';
import { createGitDiffController } from '../gitdiff/controller.js';

const REQUIRED_IDS = [
  'terminal', 'status-bar', 'status-message', 'project-bar', 'btn-add-project',
  'session-list', 'hidden-panel', 'hidden-count', 'provider-filters',
  'btn-hidden', 'btn-eye', 'btn-settings', 'update-notice', 'settings-menu', 'settings-dialog',
  'settings-close', 'settings-nav', 'settings-tab-appearance',
  'settings-tab-terminal', 'settings-tab-notifications', 'settings-tab-skills', 'settings-tab-update', 'settings-content',
  'settings-panel-appearance', 'settings-panel-terminal', 'settings-panel-notifications', 'settings-panel-skills', 'settings-panel-update',
  'settings-version',
  'app', 'sidebar', 'sidebar-divider', 'workspace-toolbar', 'workspace-project',
  'workspace-directory', 'workspace-summary', 'btn-sidebar-toggle', 'account-quota',
  'window-controls', 'btn-window-minimize', 'btn-window-maximize', 'btn-window-close',
  'session-search', 'btn-opened-only', 'archive-overlay', 'archive-dialog', 'archive-search', 'btn-close-archive',
];

function requiredElement(documentRef, id) {
  const element = documentRef.getElementById(id);
  if (!element) throw new Error('Missing required DOM element: #' + id);
  return element;
}

export function createApplication(deps) {
  const {
    documentRef,
    windowRef,
    runtime,
    backend,
    TerminalCtor,
    FitAddonCtor,
    themes = THEMES,
    createState = createAppState,
    createTermOptionsFn = createTermOptions,
    controllerFactories = {},
    onError,
  } = deps;
  const createAgent = controllerFactories.agent || createAgentController;
  const createTerminal = controllerFactories.terminal || createTerminalController;
  const createSession = controllerFactories.session || createSessionController;
  const createSettings = controllerFactories.settings || createSettingsController;
  const createPanes = controllerFactories.panes || createPaneController;
  const createUpdate = controllerFactories.update || createUpdateController;
  const createUsage = controllerFactories.usage || createUsageController;
  const nodes = Object.fromEntries(REQUIRED_IDS.map((id) => [id, requiredElement(documentRef, id)]));
  const state = createState();
  const bus = createEventBus({onError: reportError});
  let constructed = false, busSubscribed = false, started = false, generation = 0;
  let agentController;
  const completionController = createCompletionController({ state, documentRef, windowRef,
    SetTaskbarStatus: backend.SetTaskbarStatus,
    SetNotificationAttention: backend.SetNotificationAttention,
    getAttention: () => agentController?.hasTaskbarAttention?.() ?? false,
    onRead: () => agentController.renderUnreadMarks() });
  const termOptions = createTermOptionsFn();
  let workspaceController;
  const setStatus = (message, className) => {
    if (workspaceController) return workspaceController.setStatus(message, className);
    nodes['status-message'].textContent = String(message);
    nodes['status-message'].className = className || '';
  };
  const el = (tag, className, text) => {
    const element = documentRef.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const preferences = createPreferenceStorage({
    backend,
    onError: (error) => setStatus('保存或读取应用设置失败: ' + error, 'warn'),
  });
  let sessionController;
  let paneController;
  let quotaController;
  const reviewController = createReviewController({state, backend, documentRef, el, setStatus,
    workspaceRoot: nodes.app,
    onStarted: rec => sessionController.openReviewSession(rec),
    onResumeReview: session => sessionController.openFromList(session, {show: false, focus: false}),
    onContinueReview: (session, preset) => fileInstructionController.open(session, preset),
    onChange: () => emitChange('reviews:changed')});
  const reviewDeletionController = createReviewDeletionController({state,backend,documentRef,el,setStatus,workspaceRoot:nodes.app,
    onDeleted: result => {
      if (result?.reviewId) {
        dismissReportToast(result.reviewId);
        state.unreadReviewReports?.delete(result.reviewId);
      }
      sessionController?.forgetDeletedReview?.(result);
    },
    onChange: async () => {await reviewController.load();await sessionController?.loadSessions?.({quiet:true});}});
  const reviewFeedbackController = createReviewFeedbackController({state,backend,documentRef,el,setStatus,workspaceRoot:nodes.app,
    writeClipboard: text => runtime.ClipboardSetText(text),
    classifyAgent: id => agentController?.classifyAgent?.(id) || 'idle',
    onReportSeen: id => {
      dismissReportToast(id);
      agentController?.renderUnreadMarks?.();
    },
    onFileFeedback: ({session,file,instruction,message,onDismiss,onSent}) =>
      fileInstructionController.open(session,{file,instruction,message,lockFile:true,onDismiss,onSent}),
    onFocusParent: id => {
      const token = resolveLiveSessionToken(state, id);
      if (token) paneController?.showSession(token);
    },
    onOpenParent: (session, options) => sessionController.openFromList(session, options)});
  const fileInstructionController = createFileInstructionController({state,backend,documentRef,el,setStatus,workspaceRoot:nodes.app,
    writeClipboard: text => runtime.ClipboardSetText(text),
    onFocusTarget: (id, runtimeToken) => {
      const token = resolveLiveSessionToken(state, id, runtimeToken);
      if (token) paneController?.showSession(token);
    }});
  workspaceController = createWorkspaceController({ state, nodes, storage: preferences, documentRef, windowRef, runtime,
    classifyAgent: id => agentController?.classifyAgent(id) || 'idle',
    onResize: (options) => paneController?.resizeVisible?.(options),
    onResizeHold: (active, options) => terminalController?.setResizeHold?.('sidebar-divider', active, options) });
  agentController = createAgent({
    state,
    GetAgents: backend.GetAgents,
    DebugLog: backend.DebugLog,
    NotifyBeep: backend.NotifyBeep,
    setStatus,
    listRoot: nodes['session-list'],
    documentRef,
    refreshFoldState: () => sessionController?.refreshFoldState(),
    onAgents: list => emitChange('agents:updated', list),
    onTaskCompleted: completionController.complete,
    onUnreadChange: () => emitChange('unread:changed'),
    onToastSelect: (id) => {
      if (nodes.app.inert || settingsController?.isOpen?.()) return;
      const token = resolveLiveSessionToken(state, id);
      if (token) paneController?.showSession?.(token, { focus: true });
    },
  });
  const terminalController = createTerminal({
    state,
    backend: { TermWrite: backend.TermWrite, TermResize: backend.TermResize, TermKill: backend.TermKill,
      ExportSessionReference: backend.ExportSessionReference, OpenTerminalPath: backend.OpenTerminalPath },
    TerminalCtor,
    FitAddonCtor,
    termOptions,
    themes,
    setStatus,
    layoutManaged: true,
    hostFactory: () => documentRef.createElement('div'),
    appendHost: (host) => nodes.terminal.appendChild(host),
    documentRef,
    readClipboard: () => runtime.ClipboardGetText(),
    writeClipboard: (text) => runtime.ClipboardSetText(text),
    requestFrame: typeof windowRef?.requestAnimationFrame === 'function'
      ? (callback) => windowRef.requestAnimationFrame(callback)
      : undefined,
    storageRef: preferences,
    onActivate: token => emitChange('terminal:activated', token ?? state.activeToken),
    onBeforeClose: completionController.dismiss,
    onExit: token => emitChange('terminal:exited', token),
    onReopen: session => sessionController?.reopenSession?.(session),
    onDispose: token => emitChange('terminal:disposed', token),
    onShortcut: event => handleWorkspaceShortcut(event),
    workspaceRoot: nodes.app,
  });
  paneController = createPanes({
    state,
    terminalController,
    terminalRoot: nodes.terminal,
    statusBar: nodes['workspace-toolbar'],
    documentRef,
    windowRef,
    storageRef: preferences,
    el,
    setStatus,
    onFocus: token => emitChange('terminal:activated', token),
    onChange: () => emitChange('pane:changed'),
  });
  const usageView = createUsageView({
    surfaces: paneController.view.paneSurfaces(),
    documentRef,
    windowRef,
  });
  const usageController = createUsage({
    state,
    GetUsageSummary: backend.GetUsageSummary,
    view: usageView,
    getVisibleAssignments: () => {
      const visible = new Set(paneController?.getVisiblePaneIds?.() || []);
      return state.panes.filter((pane) => visible.has(pane.id) && pane.token);
    },
    render: nextState => emitChange('usage:rendered', nextState),
  });
  usageView.render(state);
  const quotaView = createQuotaView({ root: nodes['account-quota'], documentRef,
    onRefresh: () => quotaController?.refresh(true),
    onSourceChange: (source) => quotaController?.setSource(source),
    onViewResetCredits: () => quotaController?.viewResetCredits(),
    onConsume: (token, creditId) => quotaController?.consumeResetCredit(token, creditId) });
  quotaController = createQuotaController({ state, view: quotaView, storage: preferences, GetAccountQuota: backend.GetAccountQuota,
    GetCodexResetCredits: backend.GetCodexResetCredits, ConsumeCodexResetCredit: backend.ConsumeCodexResetCredit });
  sessionController = createSession({
    state,
    backend: {
      ListSessionsForProviders: backend.ListSessionsForProviders,
      RefreshSessionsForProviders: backend.RefreshSessionsForProviders,
      ListHiddenSessionsForProviders: backend.ListHiddenSessionsForProviders,
      RenameSession: backend.RenameSession,
      DeleteSession: backend.DeleteSession,
      UnhideSession: backend.UnhideSession,
      AdoptSession: backend.AdoptSession,
      StartSession: backend.StartSession,
      StartNewAgent: backend.StartNewAgent,
      ListAgentProviders: backend.ListAgentProviders,
      OpenFolder: backend.OpenFolder,
      GetOpenSessionRefs: backend.GetOpenSessionRefs,
      BeginSessionRestore: backend.BeginSessionRestore,
      RestoreSession: backend.RestoreSession,
      EndSessionRestore: backend.EndSessionRestore,
      ListProjects: backend.ListProjects,
      ListProjectFavorites: backend.ListProjectFavorites,
      SetProjectFavorite: backend.SetProjectFavorite,
      ChooseProjectDir: backend.ChooseProjectDir,
      AddProject: backend.AddProject,
      DeleteProject: backend.DeleteProject,
    },
    terminalController,
    paneController,
    agentController,
    listRoot: nodes['session-list'],
    filterRoot: nodes['provider-filters'],
    filterTrigger: documentRef.getElementById('btn-provider-filter'),
    filterPopover: documentRef.getElementById('provider-filter-popover'),
    historyNotice: documentRef.getElementById('history-notice'),
    storageRef: preferences,
    addProjectButton: nodes['btn-add-project'],
    hiddenPanel: nodes['hidden-panel'],
    hiddenCount: nodes['hidden-count'],
    hiddenButton: nodes['btn-hidden'],
    searchInput: nodes['session-search'],
    openedButton: nodes['btn-opened-only'],
    archiveOverlay: nodes['archive-overlay'],
    archiveDialog: nodes['archive-dialog'],
    archiveSearch: nodes['archive-search'],
    archiveClose: nodes['btn-close-archive'],
    workspaceRoot: nodes.app,
    eyeButton: nodes['btn-eye'],
    documentRef,
    windowRef,
    el,
    setStatus,
    onProjects: usageController.prefetchProjects,
    onVisibilityChange: workspaceController.refreshContext,
    onReview: reviewController.open,
    onContinueReview: target => reviewController.openForReview(target),
    getReusableReviews: target => reviewController.reusableReviewsFor(target),
    onReviewFeedback: reviewFeedbackController.open,
    onDeleteReview: reviewDeletionController.open,
    onGitDiff: dir => {
      dismissTransientMenus();
      void gitDiffController.open(dir);
    },
    loadReviews: reviewController.load,
    onPair: pendingItem => emitChange('session:paired', pendingItem),
  });
  const updateController = createUpdate({
    backend: { CheckForUpdate: backend.CheckForUpdate, UpdateToLatest: backend.UpdateToLatest },
    el,
    setStatus,
    showToast: (message) => agentController.showToast(message),
    clampProgress,
    noticeNode: nodes['update-notice'],
    onNoticeClick: () => settingsController?.open?.('update'),
    storage: preferences,
  });
  const settingsController = createSettings({
    state,
    backend: {
      GetShell: backend.GetShell,
      ShellInstalled: backend.ShellInstalled,
      SetShell: backend.SetShell,
      GetVersion: backend.GetVersion,
      GetNotificationConfig: backend.GetNotificationConfig,
      SetNotificationConfig: backend.SetNotificationConfig,
      GetNotificationStatus: backend.GetNotificationStatus,
      TestNotification: backend.TestNotification,
      GetReviewSkillState: backend.GetReviewSkillState,
      FetchReviewSkillFromGitHub: backend.FetchReviewSkillFromGitHub,
      InstallReviewSkill: backend.InstallReviewSkill,
      UninstallReviewSkill: backend.UninstallReviewSkill,
    },
    writeClipboard: text => runtime.ClipboardSetText(text),
    terminalController,
    onNotificationSaved: () => completionController.sync(true),
    themes,
    settingsButton: nodes['btn-settings'],
    themeButton: documentRef.getElementById('btn-theme-toggle'),
    settingsMenu: nodes['settings-menu'],
    settingsDialog: nodes['settings-dialog'],
    settingsClose: nodes['settings-close'],
    settingsVersion: nodes['settings-version'],
    workspaceRoot: nodes.app,
    categoryButtons: [
      nodes['settings-tab-appearance'],
      nodes['settings-tab-terminal'],
      nodes['settings-tab-notifications'],
      nodes['settings-tab-skills'],
      nodes['settings-tab-update'],
    ],
    panels: {
      appearance: nodes['settings-panel-appearance'],
      terminal: nodes['settings-panel-terminal'],
      notifications: nodes['settings-panel-notifications'],
      skills: nodes['settings-panel-skills'],
      update: nodes['settings-panel-update'],
    },
    documentRef,
    storage: preferences,
    el,
    setStatus,
    updateController,
  });

  const gitDiffController = createGitDiffController({
    state,
    backend,
    storage: preferences,
    documentRef,
    windowRef,
    el,
    root: documentRef.getElementById('gitdiff-view'),
    terminalRoot: nodes.terminal,
    toolbarButton: documentRef.getElementById('btn-git-diff'),
    toolbarBadge: documentRef.getElementById('git-diff-badge'),
    workspaceRoot: nodes.app,
    setStatus,
    writeClipboard: text => runtime.ClipboardSetText(text),
    getActiveDir: () => {
      const terminal = state.terminals.get(state.activeToken);
      return terminal?.dir
        || state.sessionDirs.get(state.newToReal.get(state.activeToken) || state.activeToken)
        || state.projects?.[0]
        || '';
    },
    onFocusTerminal: token => paneController?.showSession?.(token, { focus: true }),
    onCloseRestoreFocus: () => {
      paneController?.resizeVisible?.();
      if (state.activeToken) terminalController.focusSession?.(state.activeToken);
    },
    onOpenFileInstruction: (session, preset) => fileInstructionController.open(session, preset),
  });

  const commandPalette = createCommandPalette({
    documentRef,
    el,
    workspaceRoot: nodes.app,
    setStatus,
    getCommands: () => buildWorkspaceCommands({
      state,
      sessionController,
      reviewController,
      reviewFeedbackController,
      reviewDeletionController,
      paneController,
      workspaceController,
      terminalController,
      settingsController,
      updateController,
      quotaController,
      gitDiffController,
      searchInput: nodes['session-search'],
    }),
  });
  const devCssReloader = createDevCssReloader({
    documentRef,
    onApplied: () => {
      if (!started) return;
      updateReviewConnections(nodes['session-list']);
      workspaceController.onWindowResize?.();
      if (typeof paneController.resizeVisible === 'function') paneController.resizeVisible();
      else terminalController.resizeActive?.();
    },
  });

  const controllers = { agent: agentController, terminal: terminalController, panes: paneController, session: sessionController,
    settings: settingsController, update: updateController, usage: usageController, workspace: workspaceController, quota: quotaController,
    completion: completionController, review: reviewController, reviewDeletion: reviewDeletionController, reviewFeedback: reviewFeedbackController,
    fileInstruction: fileInstructionController, gitDiff: gitDiffController, commandPalette };
  const subscriptions = [];
  let resizeHandler = null;
  let keydownHandler = null;
  let unregisterModalDismissal = null;
  let unregisterModalIdle = null;
  const pendingReviewDrafts = [];
  let nextReviewDraftId = 0;
  const seenReportReceipts = new Set();
  const seenFeedbackReceipts = new Set();
  const activeReportToasts = new Map();
  let readyPromise = null;
  let devReloading = false;
  let lastPaneLayoutMode = state.layoutMode;
  constructed = true;

  async function handleDevReload() {
    if (!started || devReloading) return;
    devReloading = true;
    const reloadGeneration = generation;
    devCssReloader.stop();
    try {
      await preferences.flush?.();
    } catch {
      // Preference flush failure must not block a requested dev reload.
    }
    if (!started || generation !== reloadGeneration) {
      devReloading = false;
      return;
    }
    windowRef?.location?.reload?.();
  }

  function dismissTransientMenus() {
    sessionController?.dismissTransientMenus?.();
    terminalController?.closePathMenu?.();
    paneController?.view?.closeLayoutMenu?.();
    usageView?.close?.();
    quotaView?.close?.();
  }

  function handleWorkspaceShortcut(event) {
    if (!started || event?.defaultPrevented) return false;
    const mod = Boolean(event.ctrlKey || event.metaKey);
    const key = String(event.key || '').toLowerCase();
    const code = String(event.code || '');
    const isPaletteShortcut = (event.altKey && !mod && !event.shiftKey && (key === 'x' || code === 'KeyX'))
      || (mod && event.shiftKey && !event.altKey && (key === 'p' || code === 'KeyP'));
    if (isPaletteShortcut) {
      if (nodes.app.inert && !commandPalette.isOpen()) return false;
      event.preventDefault?.();
      event.stopPropagation?.();
      if (event.repeat) return true;
      if (!commandPalette.isOpen()) dismissTransientMenus();
      commandPalette.toggle();
      return true;
    }
    if (mod && !event.altKey && !event.shiftKey && key === ',') {
      if (nodes.app.inert && !settingsController.isOpen?.()) return false;
      event.preventDefault?.();
      event.stopPropagation?.();
      if (!settingsController.isOpen?.()) dismissTransientMenus();
      settingsController.toggle?.();
      return true;
    }
    if (nodes.app.inert || settingsController.isOpen?.() || commandPalette.isOpen()) return false;
    if (event.altKey && !mod && !event.shiftKey && (key === 'g' || code === 'KeyG')) {
      event.preventDefault?.();
      event.stopPropagation?.();
      if (event.repeat) return true;
      dismissTransientMenus();
      void gitDiffController.toggle();
      return true;
    }
    if (mod && event.shiftKey && !event.altKey && key === 'b') {
      event.preventDefault?.();
      event.stopPropagation?.();
      workspaceController.toggleSidebar?.();
      return true;
    }
    if (mod && event.shiftKey && !event.altKey && key === 'k') {
      event.preventDefault?.();
      event.stopPropagation?.();
      workspaceController.setSidebarCollapsed?.(false);
      nodes['session-search'].focus?.();
      nodes['session-search'].select?.();
      return true;
    }
    if (event.altKey && !mod && !event.shiftKey && ['1', '2', '3', '4'].includes(key)) {
      const paneId = 'pane-' + (Number(key) - 1);
      const visible = paneController.getVisiblePaneIds?.() || [];
      if (visible.includes(paneId)) {
        event.preventDefault?.();
        event.stopPropagation?.();
        paneController.focusPane?.(paneId, { focus: true });
        return true;
      }
      return false;
    }
    if (mod && !event.altKey && (event.key === '=' || event.key === '+' || event.key === '-' || event.key === '0')) {
      event.preventDefault?.();
      event.stopPropagation?.();
      const currentSize = terminalController.getFontSize?.() ?? DEFAULT_TERMINAL_FONT_SIZE;
      terminalController.applyFontSize?.(
        event.key === '0' ? DEFAULT_TERMINAL_FONT_SIZE : currentSize + (event.key === '-' ? -TERMINAL_FONT_SIZE_STEP : TERMINAL_FONT_SIZE_STEP),
      );
      return true;
    }
    return false;
  }

  function emitChange(topic, payload) {
    // Existing standalone callers may use callbacks before the first start.
    // Construction and stopped lifecycles must never broadcast into controllers.
    if (!constructed || (!started && generation !== 0)) return;
    registerBusSubscriptions();
    return bus.emit(topic, payload);
  }

  function registerBusSubscriptions() {
    if (busSubscribed) return;
    busSubscribed = true;
    // Identity reconciliation must finish synchronously before applyAgents builds
    // its next state map. Keep it first, including any nested pairing broadcast.
    bus.on('agents:updated', list => sessionController.handleAgentIdentities?.(list));
    // applyAgents installs runningAgents after the synchronous pairing callbacks.
    bus.on('agents:updated', () => Promise.resolve().then(() => usageController.syncUsageIdentities?.()));
    bus.on('agents:updated', () => reviewController.refreshReuse());
    bus.on('agents:updated', () => Promise.resolve().then(() => reviewFeedbackController.refreshParentStatus?.()));

    bus.on('terminal:activated', token => completionController.activate(token));
    bus.on('terminal:activated', token => usageController.onActivate(token));
    bus.on('terminal:activated', () => sessionController.syncActiveHighlight());
    bus.on('terminal:activated', () => agentController.renderUnreadMarks());
    bus.on('terminal:activated', () => workspaceController.refreshContext());
    bus.on('terminal:activated', () => quotaController.sync());
    bus.on('terminal:activated', () => {
      if (gitDiffController.isOpen()) gitDiffController.close({ restoreFocus: false });
      gitDiffController.onContextChanged();
    });

    bus.on('terminal:exited', () => completionController.sync());
    bus.on('terminal:exited', token => sessionController.handleTerminalExit(token));
    bus.on('terminal:exited', () => reviewController.refreshReuse());
    bus.on('terminal:exited', () => reviewFeedbackController.refreshParentStatus?.());
    bus.on('terminal:exited', token => paneController.handleTerminalExit(token));
    bus.on('terminal:exited', () => sessionController.refreshSessionVisibility?.());
    bus.on('terminal:exited', () => workspaceController.refreshContext());
    bus.on('terminal:exited', token => clearPendingReviewDraftFor(token));
    bus.on('terminal:exited', () => quotaController.sync());
    bus.on('terminal:exited', () => gitDiffController.onContextChanged());

    bus.on('terminal:disposed', token => completionController.dismiss(token));
    bus.on('terminal:disposed', token => paneController.removeSession(token));
    bus.on('terminal:disposed', token => usageController.removeToken?.(token));
    bus.on('terminal:disposed', () => sessionController.refreshSessionVisibility?.());
    bus.on('terminal:disposed', () => workspaceController.refreshContext());
    bus.on('terminal:disposed', token => clearPendingReviewDraftFor(token));
    bus.on('terminal:disposed', () => quotaController.sync());
    bus.on('terminal:disposed', () => gitDiffController.onContextChanged());
    bus.on('terminal:disposed', () => reviewFeedbackController.refreshParentStatus?.());

    bus.on('session:paired', item => completionController.activate(item.token));
    bus.on('session:paired', item => usageController.refreshToken?.(item.token, {force: true}));
    bus.on('session:paired', () => quotaController.sync());
    bus.on('session:paired', () => gitDiffController.onContextChanged());
    bus.on('session:paired', () => reviewFeedbackController.refreshParentStatus?.());
    bus.on('session:paired', item => {
      if (state.reviewSessions.some(rec => rec.runtimeToken === item.token)) return reviewController.load();
    });

    bus.on('unread:changed', () => completionController.sync());
    bus.on('unread:changed', () => sessionController.refreshFoldState());
    bus.on('unread:changed', () => workspaceController.refreshContext());
    bus.on('pane:changed', () => usageView.render(state));
    bus.on('pane:changed', () => usageController.refreshVisible?.({force: false}));
    bus.on('pane:changed', () => workspaceController.refreshContext());
    bus.on('pane:changed', () => quotaController.sync());
    bus.on('pane:changed', () => reviewFeedbackController.refreshParentStatus?.());
    bus.on('pane:changed', () => {
      const layoutChanged = state.layoutMode !== lastPaneLayoutMode;
      lastPaneLayoutMode = state.layoutMode;
      if (layoutChanged && gitDiffController.isOpen()) {
        gitDiffController.close({ restoreFocus: false });
      }
      gitDiffController.onContextChanged();
    });
    bus.on('reviews:changed', () => sessionController.refreshSessionVisibility?.());
    bus.on('usage:rendered', nextState => usageView.render(nextState));
    bus.on('usage:rendered', () => sessionController.refreshUsageLabels());
    bus.on('usage:changed', events => usageController.observeUsageChanged(events));
    bus.on('quota:changed', event => quotaController.observeQuotaEvent(event));
    bus.on('delivery:changed', event => reviewFeedbackController.observeDeliveryChanged(event));
    bus.on('delivery:changed', event => fileInstructionController.observeDeliveryChanged(event));
    bus.on('delivery:changed', event => handleReviewDeliveryEvent(event));
  }

  function dismissReportToast(reviewId) {
    if (!reviewId) return;
    const dismiss = activeReportToasts.get(reviewId);
    if (!dismiss) return;
    activeReportToasts.delete(reviewId);
    dismiss();
  }

  function clearAllReportToasts() {
    for (const dismiss of activeReportToasts.values()) dismiss();
    activeReportToasts.clear();
  }

  function setUnreadReviewReport(reviewId, reportId) {
    if (!reviewId || !state.unreadReviewReports) return;
    if (typeof state.unreadReviewReports.set === 'function') {
      state.unreadReviewReports.set(reviewId, reportId || '');
    } else {
      state.unreadReviewReports.add?.(reviewId);
    }
  }

  function reviewLabelFor(reviewId) {
    const rec = (state.reviewSessions || []).find(item => item.id === reviewId);
    return (rec?.childId && state.sessionNames.get(rec.childId))
      || (rec?.runtimeToken && state.sessionNames.get(rec.runtimeToken))
      || (rec?.parentName ? '审核 · ' + rec.parentName : '审核会话');
  }

  function reviewParentLabelFor(reviewId) {
    const rec = (state.reviewSessions || []).find(item => item.id === reviewId);
    return (rec?.parentId && state.sessionNames.get(rec.parentId))
      || rec?.parentName
      || '';
  }

  function handleReviewDeliveryEvent(event) {
    if (!event || typeof event.reviewId !== 'string' || !event.reviewId) return;
    if (event.kind === 'review_report') {
      if (typeof event.reportId !== 'string' || !event.reportId) return;
      const receipt = `${event.reviewId}\0${event.reportId}`;
      if (seenReportReceipts.has(receipt)) return;
      seenReportReceipts.add(receipt);
      playReviewReturn(nodes['session-list'], event);
      const reloaded = reviewController.load();
      notifyReviewReportReady(event);
      return reloaded;
    }
    if (event.kind === 'review_feedback_sent') {
      if (typeof event.taskId !== 'string' || !event.taskId) return;
      const receipt = `${event.reviewId}\0${event.taskId}`;
      if (seenFeedbackReceipts.has(receipt)) return;
      seenFeedbackReceipts.add(receipt);
      playReviewReturn(nodes['session-list'], event);
      const reloaded = reviewController.load();
      handleReviewFeedbackSent(event);
      return reloaded;
    }
  }

  function notifyReviewReportReady(event) {
    if (!event || typeof event.reviewId !== 'string' || !event.reviewId
      || typeof event.reportId !== 'string' || !event.reportId) return;
    if ((state.reviewDeletions || []).some(op => op.reviewId === event.reviewId)) return;
    if (state.handledReviewReports?.has(event.reportId)) return;
    if (reviewFeedbackController.isOpenFor?.(event.reviewId)) return;
    setUnreadReviewReport(event.reviewId, event.reportId);
    agentController.renderUnreadMarks?.();
    const label = reviewLabelFor(event.reviewId);
    dismissReportToast(event.reviewId);
    const dismiss = agentController.showToast?.('📋 审核报告已就绪：' + label + '（点击查看与回传）', {
      durationMs: 6000,
      title: '点击打开「审核结果与反馈」查看报告并回传',
      onClick: () => {
        if (nodes.app.inert || settingsController?.isOpen?.()) return;
        if ((state.reviewDeletions || []).some(op => op.reviewId === event.reviewId)) return;
        const latest = (state.reviewSessions || []).find(item => item.id === event.reviewId);
        void reviewFeedbackController.open({
          id: latest?.childId || latest?.runtimeToken || event.reviewId,
          reviewId: event.reviewId,
          reviewParentId: latest?.parentId || '',
          name: (latest?.childId && state.sessionNames.get(latest.childId)) || label,
          dir: latest?.dir || '',
          provider: latest?.provider || 'claude',
        });
      },
    });
    if (typeof dismiss === 'function') activeReportToasts.set(event.reviewId, dismiss);
  }

  function handleReviewFeedbackSent(event) {
    const { reviewId, reportId, source } = event;
    if (typeof reportId === 'string' && reportId) {
      state.handledReviewReports?.add(reportId);
    }
    const unread = state.unreadReviewReports;
    const currentUnreadReportId = typeof unread?.get === 'function' ? unread.get(reviewId) : '';
    const matchesCurrent = !reportId || !currentUnreadReportId || currentUnreadReportId === reportId;
    if (matchesCurrent) {
      dismissReportToast(reviewId);
      if (unread?.has?.(reviewId)) {
        unread.delete(reviewId);
        agentController.renderUnreadMarks?.();
      }
    }
    if (source === 'reviewer') {
      const parentName = reviewParentLabelFor(reviewId);
      setStatus(parentName ? '审核会话已将报告回传至原会话：' + parentName : '审核会话已将报告回传至原会话', 'ok');
    }
  }

  function openReviewDraft(payload) {
    if (!payload || typeof payload.parentId !== 'string' || !payload.parentId
      || typeof payload.dir !== 'string' || !payload.dir
      || typeof payload.requirement !== 'string' || !payload.requirement.trim()) return false;
    const name = state.sessionNames.get(payload.parentId)
      || (payload.runtimeToken && state.sessionNames.get(payload.runtimeToken))
      || payload.parentName
      || '原会话';
    const provider = payload.provider || state.sessionProviders.get(payload.parentId) || 'claude';
    const session = {
      id: payload.parentId,
      name,
      dir: payload.dir,
      provider,
    };
    const mode = payload.mode === 'reuse' ? 'reuse' : 'new';
    dismissTransientMenus();
    reviewController.open(session, {
      mode,
      draft: {
        requirement: payload.requirement,
        handoff: typeof payload.handoff === 'string' ? payload.handoff : '',
        mode: payload.mode || '',
      },
    });
    return true;
  }

  function isReviewDraftBlocked() {
    return Boolean(nodes.app.inert || settingsController?.isOpen?.() || reviewController.isOpen?.());
  }

  function clearPendingReviewDraftFor(token) {
    if (pendingReviewDrafts.length === 0 || !token) return;
    for (let i = pendingReviewDrafts.length - 1; i >= 0; i--) {
      const { payload } = pendingReviewDrafts[i];
      const matches = payload.runtimeToken
        ? payload.runtimeToken === token
        : payload.parentId === token;
      if (matches) {
        pendingReviewDrafts.splice(i, 1);
      }
    }
  }

  function flushPendingReviewDraft(draftId) {
    if (pendingReviewDrafts.length === 0 || !started) return false;
    if (isReviewDraftBlocked()) return false;
    while (pendingReviewDrafts.length > 0) {
      const idx = draftId !== undefined
        ? pendingReviewDrafts.findIndex(item => item.id === draftId)
        : 0;
      if (idx === -1) return false;
      const [draft] = pendingReviewDrafts.splice(idx, 1);
      if (draft.generation !== generation) continue;
      if ((state.reviewDeletions || []).some(op => op.reviewId === draft.payload.parentId)) continue;
      return openReviewDraft(draft.payload);
    }
    return false;
  }

  function handleReviewDraft(payload) {
    if (!payload || typeof payload.parentId !== 'string' || !payload.parentId
      || typeof payload.dir !== 'string' || !payload.dir
      || typeof payload.requirement !== 'string' || !payload.requirement.trim()) return;
    if ((state.reviewDeletions || []).some(op => op.reviewId === payload.parentId)) return;
    if (!isReviewDraftBlocked()) {
      openReviewDraft(payload);
      return;
    }
    const name = state.sessionNames.get(payload.parentId)
      || (payload.runtimeToken && state.sessionNames.get(payload.runtimeToken))
      || payload.parentName
      || '原会话';
    const draftGeneration = generation;
    if (pendingReviewDrafts.length >= 16) {
      const msg = `待确认审核草稿已满（16 份），「${name}」的新请求未入队，请先处理现有草稿后重试`;
      setStatus(msg, 'warn');
      agentController.showToast?.('⚠ ' + msg, {
        durationMs: 8000,
        title: '已有 16 份待确认审核草稿，关闭当前弹窗并处理后再重试',
      });
      return;
    }
    const draftId = ++nextReviewDraftId;
    pendingReviewDrafts.push({ id: draftId, payload, generation: draftGeneration });
    setStatus('原会话已拟好审核内容并暂存，关闭当前弹窗后将依次打开确认', 'ok');
    agentController.showToast?.('📝 审核草稿已暂存：' + name + '（关闭当前弹窗后自动打开）', {
      durationMs: 10000,
      title: '关闭当前弹窗后会自动打开确认面板，或关闭后点击此通知立即打开',
      onClick: () => {
        if (!started || generation !== draftGeneration) return true;
        if (isReviewDraftBlocked()) {
          setStatus('请先关闭当前弹窗，关闭后将自动打开审核确认面板', 'ok');
          return false;
        }
        flushPendingReviewDraft(draftId);
        return true;
      },
    });
  }

  function reportError(error) {
    onError?.(error);
    if (!onError) setStatus('初始化失败: ' + ((error && error.message) || error), 'warn');
  }

  function initialize(controller, current) {
    try {
      return Promise.resolve(controller.initialize()).catch((error) => {
        if (current()) reportError(error);
        return null;
      });
    } catch (error) {
      if (current()) reportError(error);
      return Promise.resolve(null);
    }
  }

  function subscribe(name, handler) {
    const epoch = generation;
    const cancel = runtime.EventsOn(name, (...args) => {
      if (started && generation === epoch) return handler(...args);
    });
    subscriptions.push({ name, cancel });
  }

  function start() {
    if (started) return readyPromise;
    started = true;
    const startupGeneration = ++generation;
    registerBusSubscriptions();
    const current = () => started && generation === startupGeneration;
    nodes.terminal.inert = true;
    workspaceController.start();
    resizeHandler = () => {
      if (!current()) return;
      workspaceController.onWindowResize();
      if (typeof paneController.resizeVisible === 'function') paneController.resizeVisible({ debounce: true });
      else terminalController.resizeActive({ debounce: true });
    };
    windowRef.addEventListener('resize', resizeHandler);
    unregisterModalDismissal = registerModalDismissal(nodes.app, dismissTransientMenus);
    unregisterModalIdle = registerModalIdle(nodes.app, () => {
      Promise.resolve().then(() => flushPendingReviewDraft());
    });
    keydownHandler = (event) => {
      if (!current()) return;
      handleWorkspaceShortcut(event);
    };
    documentRef.addEventListener?.('keydown', keydownHandler);
    subscribe('agents:update', list => agentController.applyAgents(list));
    subscribe('quota:changed', event => emitChange('quota:changed', event));
    subscribe('usage:changed', events => {
      if (Array.isArray(events)) return emitChange('usage:changed', events);
    });
    subscribe('delivery:changed', event => {
      if (event && typeof event === 'object' && !Array.isArray(event)) return emitChange('delivery:changed', event);
    });
    subscribe('review:draft', payload => {
      if (payload && typeof payload === 'object' && !Array.isArray(payload)) handleReviewDraft(payload);
    });
    subscribe('sessions:history-changed', ids => {
      if (Array.isArray(ids)) return sessionController.requestHistoryRefresh(ids).catch(() => {});
    });
    subscribe('term:data', (token, b64) => terminalController.handleData(token, b64));
    subscribe('term:exit', (...args) => terminalController.handleExit(...args));
    subscribe('update:state', (phase) => updateController.handleState(phase));
    subscribe('update:progress', (progress) => updateController.handleProgress(progress));
    subscribe('dev:css-updated', (payload) => {
      if (!devReloading) devCssReloader.reload(payload);
    });
    subscribe('dev:reload', () => {
      void handleDevReload();
    });
    readyPromise = preferences.initialize().then(async () => {
      if (!current()) return;
      workspaceController.initialize();
      gitDiffController.initialize();
      completionController.start();
      agentController.start();
      paneController.start();
      usageController.start();
      quotaController.start();
      sessionController.start();
      settingsController.start();
      updateController.start?.();
      gitDiffController.start();
      await initialize(paneController, current);
      if (!current()) return;
      lastPaneLayoutMode = state.layoutMode;
      await initialize(settingsController, current);
      if (!current()) return;
      // Local layout and themes are ready. Native history may take seconds;
      // keep the workspace usable while restoration continues in background.
      nodes.terminal.inert = false;
      await initialize(sessionController, current);
    });
    return readyPromise;
  }

  function stop() {
    bus.clear();
    busSubscribed = false;
    if (!started) {
      if (generation === 0) generation = 1;
      return;
    }
    started = false;
    devReloading = false;
    generation += 1;
    nodes.terminal.inert = false;
    if (resizeHandler) windowRef.removeEventListener?.('resize', resizeHandler);
    resizeHandler = null;
    if (keydownHandler) documentRef.removeEventListener?.('keydown', keydownHandler);
    keydownHandler = null;
    unregisterModalDismissal?.();
    unregisterModalDismissal = null;
    unregisterModalIdle?.();
    unregisterModalIdle = null;
    pendingReviewDrafts.length = 0;
    while (subscriptions.length) {
      const { name, cancel } = subscriptions.pop();
      if (typeof cancel === 'function') cancel();
      else runtime.EventsOff?.(name);
    }
    commandPalette.stop();
    gitDiffController.stop();
    devCssReloader.stop();
    settingsController.stop();
    reviewController.stop();
    reviewDeletionController.stop();
    reviewFeedbackController.stop();
    fileInstructionController.stop();
    completionController.stop();
    quotaController.stop();
    workspaceController.stop();
    updateController.stop?.();
    terminalController.closePathMenu?.();
    terminalController.cancelPendingResize?.();
    sessionController.stop();
    paneController.stop();
    usageController.stop();
    agentController.stop();
    disposeReviewConnections(nodes['session-list']);
    clearAllReportToasts();
    seenReportReceipts.clear();
    seenFeedbackReceipts.clear();
    state.unreadReviewReports?.clear();
    state.handledReviewReports?.clear();
    readyPromise = null;
  }

  return {
    controllers,
    flushPreferences: preferences.flush,
    get ready() { return readyPromise; },
    start,
    state,
    stop,
  };
}
