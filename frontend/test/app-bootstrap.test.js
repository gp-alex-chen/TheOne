import { setImmediate as settleAsync } from 'node:timers/promises';
import { installDocumentEvents, installListeners } from './fixtures/events.js';
import { FakeNode } from './fixtures/dom.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAgentController} from '../src/agents/controller.js';
import {createUsageController} from '../src/usage/controller.js';
import {createSessionController} from '../src/sessions/controller.js';
import {attachModalBehavior} from '../src/ui/modal.js';

import { createApplication } from '../src/app/bootstrap.js';

const REQUIRED_IDS = [
  'terminal', 'status-bar', 'status-message', 'project-bar', 'btn-add-project', 'session-list', 'hidden-panel', 'hidden-count', 'provider-filters',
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

function makeDocument(missing, extraIds = []) {
  const elements = new Map([...REQUIRED_IDS, ...extraIds]
    .filter((id) => id !== missing)
    .map((id) => [id, new FakeNode(id)]));
  const documentRef = {
    body: new FakeNode('body'),
    documentElement: new FakeNode('html'),
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => {
      const node = new FakeNode(tag);
      node.tagName = String(tag).toUpperCase();
      return node;
    },
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
  };
  return { documentRef, elements };
}

function makeFixture(options = {}) {
  const { documentRef, elements } = makeDocument(options.missing, options.extraIds);
  const windowListeners = new Map();
  const animationFrames = [];
  const windowRef = {
    addEventListener: (name, callback) => windowListeners.set(name, callback),
    removeEventListener: (name, callback) => {
      if (windowListeners.get(name) === callback) windowListeners.delete(name);
    },
    requestAnimationFrame: (callback) => {
      animationFrames.push(callback);
      return animationFrames.length;
    },
  };
  const runtimeListeners = new Map();
  const eventsOff = [];
  const runtime = {
    EventsOn: (name, callback) => {
      options.beforeSubscribe?.(name);
      runtimeListeners.set(name, callback);
      if (options.cancelEvents) {
        return () => runtimeListeners.delete(name);
      }
      return undefined;
    },
    EventsOff: (name) => {
      eventsOff.push(name);
      runtimeListeners.delete(name);
    },
    ClipboardSetText: async (text) => { calls.clipboardWrites.push(text); },
    ClipboardGetText: async () => {
      calls.clipboardReads += 1;
      return 'runtime clipboard';
    },
    EventsEmit: options.EventsEmit,
    ...(options.Quit ? { Quit: options.Quit } : {}),
  };
  const calls = {
    factories: {}, starts: {}, stops: {}, initializes: {}, routed: [],
    resize: 0, resizeCalls: [], resizeHolds: [], resizeCancels: 0,
    cancels: 0, clipboardReads: 0, clipboardWrites: [], dailyStarts: 0, dailyStops: 0,
  };
  const makeController = (name, extra = {}) => {
    calls.starts[name] = 0;
    calls.stops[name] = 0;
    calls.initializes[name] = 0;
    return {
      start: () => { calls.starts[name] += 1; },
      stop: () => { calls.stops[name] += 1; },
      initialize: () => {
        calls.initializes[name] += 1;
        options.onInitialize?.(name, calls);
        if (options.rejectInitialize === name) return Promise.reject(new Error(name + ' failed'));
        return Promise.resolve();
      },
      ...extra,
    };
  };
  const factories = {
    agent: (deps) => {
      calls.factories.agent = deps;
      return makeController('agent', {
        applyAgents: (value) => calls.routed.push(['agents', value]),
        renderUnreadMarks: () => {},
        hasTaskbarAttention: () => options.hasTaskbarAttention?.(deps.state) ?? false,
        showToast: (value, toastOptions) => calls.routed.push(toastOptions ? ['toast', value, toastOptions] : ['toast', value]),
      });
    },
    terminal: (deps) => {
      calls.factories.terminal = deps;
      return makeController('terminal', {
        handleData: (...value) => calls.routed.push(['data', value]),
        handleExit: (...value) => calls.routed.push(['exit', value]),
        resizeActive: (options) => { calls.resize += 1; calls.resizeCalls.push({ tokens: null, options }); },
        resizeVisible: (tokens, options) => { calls.resize += 1; calls.resizeCalls.push({ tokens, options }); },
        setResizeHold: (key, active, options) => { calls.resizeHolds.push({ key, active, options }); },
        cancelPendingResize: () => { calls.resizeCancels += 1; },
      });
    },
    session: (deps) => {
      calls.factories.session = deps;
      return makeController('session', {
        refreshFoldState: () => calls.routed.push(['fold']),
        syncActiveHighlight: () => calls.routed.push(['active']),
        handleTerminalExit: (...value) => calls.routed.push(['session-exit', value]),
        requestHistoryRefresh: async (ids) => { calls.routed.push(['history-refresh', ids]); },
      });
    },
    settings: (deps) => {
      calls.factories.settings = deps;
      return makeController('settings');
    },
    update: (deps) => {
      calls.factories.update = deps;
      return {
        start: () => { calls.dailyStarts += 1; },
        stop: () => { calls.dailyStops += 1; },
        handleState: (value) => calls.routed.push(['update-state', value]),
        handleProgress: (value) => calls.routed.push(['update-progress', value]),
      };
    },
    usage: (deps) => {
      calls.factories.usage = deps;
      return makeController('usage', {
        onActivate: (token) => calls.routed.push(['usage-activate', token]),
        refreshActive: () => calls.routed.push(['usage-refresh']),
        refreshVisible: (options) => calls.routed.push([
          'usage-visible',
          options,
          deps.getVisibleAssignments?.(),
        ]),
        refreshToken: (token, options) => calls.routed.push(['usage-token', token, options]),
        removeToken: (token) => calls.routed.push(['usage-remove', token]),
        observeUsageChanged: (events) => calls.routed.push(['usage-events', events]),
      });
    },
  };
  const backend = new Proxy({}, { get: (_, key) => options.backendOverrides?.[key] !== undefined ? options.backendOverrides[key]
    : key === 'LoadPreferences' ? (options.LoadPreferences || (async () => ({})))
    : key === 'SetPreference' ? options.SetPreference || (() => {})
    : key === 'SetTaskbarStatus' ? options.SetTaskbarStatus || (() => {})
    : key === 'GetCodexResetCredits' ? options.GetCodexResetCredits || (async () => ({ snapshot: options.GetAccountQuota ? await options.GetAccountQuota('codex', false) : { provider: 'codex', status: 'unsupported', windows: [] }, offerToken: '' }))
    : key === 'ConsumeCodexResetCredit' ? options.ConsumeCodexResetCredit || (() => {})
    : key === 'GetAccountQuota' ? options.GetAccountQuota || (() => {}) : () => {} });
  const app = createApplication({
    documentRef,
    windowRef,
    runtime,
    backend,
    TerminalCtor: class {},
    FitAddonCtor: class {},
    controllerFactories: {...factories, ...options.controllerFactories},
    onError: options.onError,
  });
  return {
    app,
    backend,
    calls,
    documentRef,
    elements,
    windowRef,
    windowListeners,
    runtimeListeners,
    eventsOff,
    animationFrames,
  };
}

test('bootstrap creates controllers around one shared state and wires callbacks', async () => {
  const fixture = makeFixture();
  assert.equal(Object.keys(fixture.calls.factories).length, 6);
  assert.equal(fixture.calls.factories.agent.state, fixture.app.state);
  assert.equal(fixture.calls.factories.session.state, fixture.app.state);
  assert.equal(fixture.calls.factories.usage.state, fixture.app.state);
  assert.deepEqual(fixture.app.state.projects, []);
  assert.equal(typeof fixture.calls.factories.usage.GetUsageSummary, 'function');
  assert.equal(fixture.calls.factories.update.noticeNode, fixture.elements.get('update-notice'));
  assert.equal(typeof fixture.calls.factories.session.onPair, 'function');
  fixture.calls.factories.agent.setStatus('临时消息', 'ok');
  assert.equal(fixture.elements.get('status-message').textContent, '临时消息');
  fixture.calls.factories.agent.refreshFoldState();
  fixture.calls.factories.terminal.onActivate();
  await fixture.calls.factories.terminal.writeClipboard('复制内容');
  assert.equal(await fixture.calls.factories.terminal.readClipboard(), 'runtime clipboard');
  fixture.calls.factories.terminal.requestFrame(() => fixture.calls.routed.push(['frame']));
  fixture.animationFrames.shift()();
  fixture.calls.factories.update.showToast('hello');
  assert.deepEqual(fixture.calls.routed, [['fold'], ['usage-activate', null], ['active'], ['frame'], ['toast', 'hello']]);
  assert.deepEqual(fixture.calls.clipboardWrites, ['复制内容']);
  assert.equal(fixture.calls.clipboardReads, 1);
});

test('bootstrap passes project APIs and the top project add button to the session controller', () => {
  const fixture = makeFixture();
  const sessionDeps = fixture.calls.factories.session;

  assert.ok(fixture.elements.get('project-bar'));
  assert.equal(sessionDeps.addProjectButton, fixture.elements.get('btn-add-project'));
  for (const name of [
    'ListProjects', 'ChooseProjectDir', 'AddProject', 'DeleteProject', 'AdoptSession', 'OpenFolder',
    'ListProjectFavorites', 'SetProjectFavorite',
  ]) {
    assert.equal(typeof sessionDeps.backend[name], 'function', name);
  }
});

test('bootstrap refreshes visible usage after pane initialization and routes pairing/dispose', async () => {
  const fixture = makeFixture();
  fixture.app.state.panes[0].token = 'new-1';
  await fixture.app.start();

  assert.deepEqual(fixture.calls.routed.find(([name]) => name === 'usage-visible'), [
    'usage-visible',
    { force: false },
    [{ id: 'pane-0', token: 'new-1' }],
  ]);
  fixture.calls.factories.session.onPair({ token: 'new-1' });
  fixture.calls.factories.terminal.onDispose('new-1');
  assert.deepEqual(fixture.calls.routed.find(([name]) => name === 'usage-token'), [
    'usage-token', 'new-1', { force: true },
  ]);
  assert.deepEqual(fixture.calls.routed.slice(-2), [
    ['usage-visible', { force: false }, []],
    ['usage-remove', 'new-1'],
  ]);
});

test('start is idempotent and initializes session/settings once', async () => {
  const fixture = makeFixture();
  const first = fixture.app.start();
  const second = fixture.app.start();
  assert.equal(first, second);
  assert.equal(fixture.runtimeListeners.size, 13);
  assert.equal(fixture.windowListeners.size, 1);
  assert.deepEqual(fixture.calls.starts, { agent: 0, terminal: 0, session: 0, settings: 0, usage: 0 });
  await first;
  assert.deepEqual(fixture.calls.starts, { agent: 1, terminal: 0, session: 1, settings: 1, usage: 1 });
  assert.deepEqual(fixture.calls.initializes, { agent: 0, terminal: 0, session: 1, settings: 1, usage: 0 });
});

test('passes native restoration bindings through to the session controller', () => {
  const fixture = makeFixture();
  const backend = fixture.calls.factories.session.backend;
  for (const name of ['BeginSessionRestore', 'RestoreSession', 'EndSessionRestore']) {
    assert.equal(typeof backend[name], 'function', name);
  }
});

test('terminal becomes interactive after local setup while background restoration is pending', async () => {
  const fixture = makeFixture();
  let enteredRestore, finishRestore;
  const entered = new Promise(resolve => { enteredRestore = resolve; });
  const pending = new Promise(resolve => { finishRestore = resolve; });
  fixture.app.controllers.session.initialize = async () => { enteredRestore(); await pending; };
  let completed = false;
  const ready = fixture.app.start().then(() => { completed = true; });
  await entered;
  const interactive = !fixture.elements.get('terminal').inert;
  const stillRestoring = !completed;
  finishRestore();
  await ready;
  assert.equal(interactive, true, 'slow history must not disable the terminal workspace');
  assert.equal(stillRestoring, true, 'ready still tracks completion for lifecycle callers');
  fixture.app.stop();
});

test('runtime and resize events route to the matching controllers', async () => {
  const fixture = makeFixture();
  await fixture.app.start();
  fixture.runtimeListeners.get('agents:update')(['agent']);
  fixture.runtimeListeners.get('term:data')('token', 'b64');
  fixture.runtimeListeners.get('term:exit')('token');
  fixture.calls.factories.terminal.onExit('token');
  fixture.runtimeListeners.get('update:state')('下载中');
  fixture.runtimeListeners.get('update:progress')(42);
  fixture.windowListeners.get('resize')();
  assert.deepEqual(fixture.calls.routed, [
    ['usage-visible', { force: false }, []],
    ['agents', ['agent']], ['data', ['token', 'b64']], ['exit', ['token']],
    ['session-exit', ['token']],
    ['usage-visible', { force: false }, []],
    ['update-state', '下载中'], ['update-progress', 42],
  ]);
  assert.equal(fixture.calls.resize, 1);
});

test('backend history notifications refresh only their reported sources', async () => {
  const fixture = makeFixture();
  await fixture.app.start();
  const event = fixture.runtimeListeners.get('sessions:history-changed');
  assert.equal(typeof event, 'function');
  await event(['codex']);
  assert.deepEqual(fixture.calls.routed.at(-1), ['history-refresh', ['codex']]);
  fixture.app.stop();
  await event(['codex']);
  assert.deepEqual(fixture.calls.routed.filter(([type]) => type === 'history-refresh'), [['history-refresh', ['codex']]]);
});

test('independent usage event arrays route once and old lifecycle handlers stay inactive', async () => {
  const f = makeFixture();await f.app.start();
  const emit = f.runtimeListeners.get('usage:changed');assert.equal(typeof emit, 'function');
  const changes = [{provider: 'codex', runtimeToken: 'new-codex-one', sessionId: 'codex:one'}];
  await emit(changes);assert.deepEqual(f.calls.routed.at(-1), ['usage-events', changes]);
  await emit({provider: 'codex'});assert.equal(f.calls.routed.filter(([name]) => name === 'usage-events').length, 1);
  f.app.stop();await emit(changes);await f.app.start();await emit(changes);
  assert.equal(f.calls.routed.filter(([name]) => name === 'usage-events').length, 1);
  await f.runtimeListeners.get('usage:changed')(changes);
  assert.equal(f.calls.routed.filter(([name]) => name === 'usage-events').length, 2);f.app.stop();
});

test('delivery object events route to both panels and reject stopped lifecycle handlers', async () => {
  const f = makeFixture();await f.app.start();const seen = [];
  f.app.controllers.reviewFeedback.observeDeliveryChanged = event => seen.push(['feedback', event]);
  f.app.controllers.fileInstruction.observeDeliveryChanged = event => seen.push(['file', event]);
  const emit = f.runtimeListeners.get('delivery:changed');assert.equal(typeof emit, 'function');
  const event = {kind: 'file_instruction', targetId: 'antigravity:parent', reviewId: 'review'};
  await emit(event);assert.deepEqual(seen, [['feedback', event], ['file', event]]);
  await emit([event]);assert.equal(seen.length, 2);f.app.stop();await emit(event);
  await f.app.start();await emit(event);assert.equal(seen.length, 2);
  await f.runtimeListeners.get('delivery:changed')(event);assert.equal(seen.length, 4);f.app.stop();
});

test('new report receipts refresh review state through the delivery bus, not agents:update', async () => {
  const f = makeFixture();await f.app.start();let reloads = 0;
  f.app.controllers.review.load = async () => {reloads++;};
  const emit = f.runtimeListeners.get('delivery:changed');
  const receipt = {kind: 'review_report', reviewId: 'review', reportId: 'report-one'};
  await emit({kind: 'review_feedback', reviewId: 'review'});
  await emit({kind: 'review_report', reviewId: 'review'});
  assert.equal(reloads, 0);
  await emit(receipt);await emit(receipt);
  assert.equal(reloads, 1);
  await emit({...receipt, reportId: 'report-two'});
  assert.equal(reloads, 2);
  f.app.stop();await emit({...receipt, reportId: 'retired'});
  assert.equal(reloads, 2);
});

test('stop is idempotent and uses returned event cancellation functions', async () => {
  const fixture = makeFixture({ cancelEvents: true });
  fixture.app.start();
  fixture.app.stop();
  fixture.app.stop();
  assert.deepEqual(fixture.calls.stops, { agent: 1, terminal: 0, session: 1, settings: 1, usage: 1 });
  assert.equal(fixture.windowListeners.size, 0);
  assert.equal(fixture.runtimeListeners.size, 0);
  assert.deepEqual(fixture.eventsOff, []);
  assert.equal(fixture.calls.dailyStarts, 0);
  assert.equal(fixture.calls.dailyStops, 1);
});

test('stop falls back to EventsOff when EventsOn returns no cancel function', () => {
  const fixture = makeFixture();
  fixture.app.start();
  fixture.app.stop();
  assert.deepEqual(fixture.eventsOff, [
    'dev:reload', 'dev:css-updated', 'app:prepare-exit', 'update:progress', 'update:state', 'term:exit', 'term:data', 'sessions:history-changed', 'review:draft', 'delivery:changed', 'usage:changed', 'quota:changed', 'agents:update',
  ]);
});

test('stop permits a clean second start and fresh initialization', async () => {
  const fixture = makeFixture();
  await fixture.app.start();
  fixture.app.stop();
  const ready = fixture.app.start();
  await ready;
  assert.deepEqual(fixture.calls.starts, { agent: 2, terminal: 0, session: 2, settings: 2, usage: 2 });
  assert.deepEqual(fixture.calls.initializes, { agent: 0, terminal: 0, session: 2, settings: 2, usage: 0 });
  assert.equal(fixture.runtimeListeners.size, 13);
});

test('initializer failure is contained while the other initializer still runs', async () => {
  const fixture = makeFixture({ rejectInitialize: 'session' });
  await assert.doesNotReject(fixture.app.start());
  assert.deepEqual(fixture.calls.initializes, { agent: 0, terminal: 0, session: 1, settings: 1, usage: 0 });
});

test('missing required DOM ids fail fast with the missing id', () => {
  for (const id of REQUIRED_IDS) {
    assert.throws(() => makeFixture({ missing: id }), new RegExp('#' + id));
  }
});

test('status messages are inserted as text, not HTML', async () => {
  const fixture = makeFixture({ rejectInitialize: 'session' });
  await fixture.app.start();
  const status = fixture.elements.get('status-message');
  assert.equal(status.innerHTML, '');
  assert.match(status.textContent, /初始化失败/);
});

test('unreadable preferences allow startup without writing defaults over the user file', async () => {
  const writes = [];
  let reads = 0;
  const f = makeFixture({
    LoadPreferences: async () => { reads++; throw new Error('unreadable'); },
    SetPreference: (...args) => writes.push(args),
  });
  await f.app.start();
  assert.equal(reads, 1);
  assert.equal(f.calls.initializes.settings, 1);
  assert.equal(f.calls.initializes.session, 1);
  f.calls.factories.settings.storage.setItem('ui-theme', 'dark');
  await f.calls.factories.settings.storage.flush();
  assert.deepEqual(writes, []);
  f.app.stop();
});

test('loads JSON settings before restoring layout, themes and sessions', async () => {
  let finishLoad;
  const loading = new Promise((resolve) => { finishLoad = resolve; });
  const order = [];
  const fixture = makeFixture({ LoadPreferences: () => loading,
    onInitialize: (name, calls) => {
      order.push(name);
      assert.equal(calls.factories.settings.storage.getItem('ui-theme'), 'dark');
      assert.equal(calls.factories.terminal.storageRef.getItem('term-theme'), 'nord');
    },
  });
  const ready = fixture.app.start();
  assert.equal(fixture.calls.initializes.session, 0);
  assert.equal(fixture.calls.starts.settings, 0);
  finishLoad({ 'ui-theme': 'dark', 'term-theme': 'nord', 'terminal-layout-mode': 'grid-2x2' });
  await ready;
  assert.equal(fixture.app.state.layoutMode, 'grid-2x2');
  assert.deepEqual(order, ['settings', 'session']);
});

test('a stopped startup cannot initialize controllers after a later restart', async () => {
  let finishLoad;
  const fixture = makeFixture({ LoadPreferences: () => new Promise((resolve) => { finishLoad = resolve; }) });
  const first = fixture.app.start();
  fixture.app.stop();
  const second = fixture.app.start();
  finishLoad({});
  await Promise.all([first, second]);
  assert.equal(fixture.calls.starts.settings, 1);
  assert.equal(fixture.calls.initializes.settings, 1);
  assert.equal(fixture.calls.initializes.session, 1);
});

test('bootstrap quota follows actual terminal activation and clears on an empty focused pane', async () => {
  const queries = [];
  const f = makeFixture({ GetAccountQuota: async (provider) => {
    queries.push(provider); return { provider, status: 'available', windows: [] };
  } });
  await f.app.start();
  f.app.state.terminals.set('new-codex-1', { provider: 'codex' });
  f.app.state.terminals.set('claude-1', { provider: 'claude' });
  f.app.state.activeToken = 'new-codex-1';
  f.calls.factories.terminal.onActivate('new-codex-1');
  await Promise.resolve();
  assert.equal(f.elements.get('account-quota').children[0].children[0].textContent, 'Codex · 订阅额度');
  f.app.state.activeToken = 'claude-1';
  f.calls.factories.terminal.onActivate('claude-1');
  await Promise.resolve();
  assert.deepEqual(queries, ['codex', 'claude']);
  assert.equal(f.elements.get('account-quota').children[0].children[0].textContent, 'Claude · 订阅额度');
  f.app.state.activeToken = null;
  f.calls.factories.terminal.onActivate(null);
  assert.equal(f.elements.get('account-quota').hidden, false);
  assert.equal(f.elements.get('account-quota').children[0].children[0].textContent, '订阅额度 · 跟随会话');
  f.app.stop();
});

test('bootstrap keeps status updates separate from Antigravity quota revisions', async () => {
  const queries = [];
  const f = makeFixture({
    LoadPreferences: async () => ({ 'quota-source': 'antigravity' }),
    GetAccountQuota: async provider => {
      queries.push(provider);
      return { provider, status: 'available', windows: [] };
    },
  });
  try {
    await f.app.start();
    assert.deepEqual(queries, ['antigravity']);
    const emitAgents = f.runtimeListeners.get('agents:update');
    emitAgents([{ provider: 'antigravity' }]);
    assert.equal(queries.length, 1);
    const emitQuota = f.runtimeListeners.get('quota:changed');
    emitQuota({provider: 'antigravity', revision: 1});
    await Promise.resolve();
    assert.deepEqual(queries, ['antigravity', 'antigravity']);
    emitAgents([]);emitQuota({provider: 'antigravity', revision: 1});
    assert.equal(queries.length, 2);
    emitQuota({provider: 'antigravity', revision: 2});
    assert.equal(queries.length, 3);
  } finally {
    f.app.stop();
  }
});

test('independent quota events refresh without an agent update and reject old lifecycle handlers', async () => {
  const queries = [];
  const f = makeFixture({LoadPreferences: async () => ({'quota-source': 'antigravity'}),
    GetAccountQuota: async provider => {queries.push(provider);return {provider, status: 'available', windows: []};}});
  try {
    await f.app.start();
    const quotaEvent = f.runtimeListeners.get('quota:changed');
    const agentsEvent = f.runtimeListeners.get('agents:update');
    assert.equal(typeof quotaEvent, 'function');
    quotaEvent({provider: 'antigravity', revision: 1});await Promise.resolve();
    assert.deepEqual(queries, ['antigravity', 'antigravity']);
    assert.equal(f.calls.routed.filter(([type]) => type === 'agents').length, 0);
    quotaEvent({provider: 'antigravity', revision: 1});assert.equal(queries.length, 2);
    f.runtimeListeners.get('agents:update')([{provider: 'antigravity'}]);
    assert.equal(queries.length, 2, 'pure status must not carry a quota revision');
    f.app.stop();quotaEvent({provider: 'antigravity', revision: 2});assert.equal(queries.length, 2);
    await f.app.start();const afterRestart = queries.length;
    const statusCount = f.calls.routed.filter(([type]) => type === 'agents').length;
    agentsEvent([{provider: 'codex'}]);
    assert.equal(f.calls.routed.filter(([type]) => type === 'agents').length, statusCount, 'retired status listener must not apply');
    quotaEvent({provider: 'antigravity', revision: 99});assert.equal(queries.length, afterRestart);
    f.runtimeListeners.get('quota:changed')({provider: 'antigravity', revision: 1});
    assert.equal(queries.length, afterRestart + 1);
  } finally {f.app.stop();}
});

test('pairing acknowledges completed canonical identity only when its original runtime is currently viewed', async () => {
  const f = makeFixture();
  await f.app.start();
  const completion = f.app.controllers.completion;
  f.app.state.activeToken = 'new-claude-one';
  f.calls.factories.agent.onTaskCompleted('claude-id');
  assert.equal(completion.count(), 1);
  completion.activate('new-claude-one');
  assert.equal(completion.count(), 1);
  f.app.state.newToReal.set('new-claude-one', 'claude-id');
  f.app.state.realToNew.set('claude-id', 'new-claude-one');
  f.calls.factories.session.onPair({ token: 'new-claude-one' });
  assert.equal(completion.count(), 0);
  f.app.state.activeToken = 'other';
  f.calls.factories.agent.onTaskCompleted('claude-id');
  f.calls.factories.session.onPair({ token: 'new-claude-one' });
  assert.equal(completion.count(), 1);
  f.app.stop();
});

test('bootstrap sends waiting snapshots through the combined binding and resyncs terminal exits', async () => {
  let waiting = false;
  const writes = [];
  const f = makeFixture({ hasTaskbarAttention: () => waiting, SetTaskbarStatus: async (...args) => { writes.push(args); } });
  await f.app.start();
  assert.deepEqual(writes[0], [0, false, true]);
  waiting = true;
  f.calls.factories.agent.onUnreadChange();
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.deepEqual(writes.at(-1).slice(0, 2), [0, true]);
  waiting = false;
  f.calls.factories.terminal.onExit('session');
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.deepEqual(writes.at(-1).slice(0, 2), [0, false]);
  f.app.stop();
});


test('quota popup selection is wired through application persistence and a fresh startup', async () => {
  const saved = {};
  const queries = [];
  const options = {
    LoadPreferences: async () => ({ ...saved }),
    SetPreference: async (key, value) => { saved[key] = value; },
    GetAccountQuota: async provider => { queries.push(provider); return { provider, status: 'available', windows: [] }; },
  };
  const first = makeFixture(options);
  try {
    await first.app.start();
    first.app.state.terminals.set('claude-1', { provider: 'claude' });
    first.app.state.activeToken = 'claude-1';
    first.calls.factories.terminal.onActivate('claude-1');
    const root = first.elements.get('account-quota');
    const [button, panel] = root.children;
    button.listeners.get('click')();
    const field = panel.children.find(node => node.className === 'quota-source-field');
    const select = field.children.find(node => node.className === 'quota-source-select');
    select.value = 'codex'; select.listeners.get('change')();
    assert.equal(panel.hidden, false, 'selection must keep the popup open');
    assert.equal(button.children[0].textContent, 'Codex · 订阅额度');
    first.app.state.activeToken = null;
    first.calls.factories.terminal.onActivate(null);
    assert.equal(root.hidden, false);
  } finally { first.app.stop(); }
  await first.app.flushPreferences();
  assert.equal(saved['quota-source'], 'codex');
  assert.deepEqual(queries, ['claude', 'codex']);
  const restarted = makeFixture(options);
  try {
    await restarted.app.start();
    const root = restarted.elements.get('account-quota');
    assert.equal(restarted.app.state.activeToken, null);
    assert.equal(root.hidden, false);
    assert.equal(root.children[0].children[0].textContent, 'Codex · 订阅额度');
    assert.equal(queries.at(-1), 'codex');
    const select = root.children[1].children.find(node => node.className === 'quota-source-field').children[1];
    assert.equal(select.value, 'codex');
    select.value = 'auto'; select.listeners.get('change')();
    assert.equal(root.hidden, false);
    assert.equal(root.children[0].children[0].textContent, '订阅额度 · 跟随会话');
  } finally { restarted.app.stop(); }
  await restarted.app.flushPreferences();
  assert.equal(saved['quota-source'], 'auto');
});


test('Codex reset card popup confirms once and applies the returned account quota', async () => {
 let uses = 0;
 const quota = { provider: 'codex', status: 'available', windows: [{ usedPercent: 90, windowMinutes: 300 }], resetCredits: { availableCount: 1, credits: [{ id: 'fixture-card', title: 'Fixture card', resetType: 'codexRateLimits', status: 'available', expiresAt: null }] } };
 const f = makeFixture({ LoadPreferences: async () => ({ 'quota-source': 'codex' }), GetAccountQuota: async () => quota,
  GetCodexResetCredits: async () => ({ snapshot: quota, offerToken: 'fixture-offer' }),
  ConsumeCodexResetCredit: async (token, id) => { assert.equal(token, 'fixture-offer'); assert.equal(id, 'fixture-card'); uses++;
   return { outcome: 'reset', message: 'fixture success', snapshot: { ...quota, windows: [{ usedPercent: 0, windowMinutes: 300 }], resetCredits: { availableCount: 0, credits: [] } } };
  },
 });
 const find = (node, name) => node.className === name ? node : node.children.map(child => find(child, name)).find(Boolean);
 try {
  await f.app.start();
  const root = f.elements.get('account-quota'); root.children[0].listeners.get('click')();
  await Promise.resolve(); await Promise.resolve();
  find(root, 'quota-credit-view').listeners.get('click')();
  await Promise.resolve(); await Promise.resolve();
  find(root, 'quota-credit-use').listeners.get('click')(); assert.equal(uses, 0);
  find(root, 'quota-credit-confirm').listeners.get('click')();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(uses, 1); assert.equal(find(root, 'quota-credit-count').textContent, '可用 0 张');
  assert.equal(find(root, 'quota-credit-use'), undefined);
 } finally { f.app.stop(); }
});


test('opening quota popup and changing sources never reads reset cards until View is clicked', async () => {
 let reads = 0;
 const f = makeFixture({ LoadPreferences: async () => ({ 'quota-source': 'codex' }),
  GetAccountQuota: async provider => ({ provider, status: 'available', windows: [] }),
  GetCodexResetCredits: async () => { reads++; return { snapshot: { provider: 'codex', status: 'available', windows: [], resetCredits: { availableCount: 0, credits: [] } }, offerToken: '' }; },
 });
 const find = (node, name) => node.className === name ? node : node.children.map(child => find(child, name)).find(Boolean);
 try {
  await f.app.start(); const root = f.elements.get('account-quota');
  root.children[0].listeners.get('click')(); await Promise.resolve(); await Promise.resolve();
  assert.equal(reads, 0);
  const select = find(root, 'quota-source-select');
  select.value = 'claude'; select.listeners.get('change')();
  select.value = 'codex'; select.listeners.get('change')();
  await Promise.resolve(); await Promise.resolve(); assert.equal(reads, 0);
  find(root, 'quota-credit-view').listeners.get('click')();
  await Promise.resolve(); await Promise.resolve(); assert.equal(reads, 1);
  await f.app.controllers.quota.refresh(true); assert.equal(reads, 1);
  root.children[0].listeners.get('click')(); root.children[0].listeners.get('click')();
  await Promise.resolve(); assert.equal(reads, 1);
 } finally { f.app.stop(); }
});


test('all retired Wails handlers stay inactive after stop and restart', async () => {
  const f = makeFixture();await f.app.start();const retired = new Map(f.runtimeListeners);
  const payloads = new Map([
    ['agents:update', [[]]], ['quota:changed', [{provider: 'codex', revision: 9}]],
    ['usage:changed', [[{provider: 'claude'}]]], ['delivery:changed', [{kind: 'file_instruction', targetId: 'one'}]],
    ['sessions:history-changed', [['claude']]], ['review:draft', [{parentId: 'codex:one', dir: 'C:/work', requirement: '核对'}]], ['term:data', ['one', 'data']], ['term:exit', ['one']],
    ['app:prepare-exit', ['window', 'old']], ['update:state', ['late']], ['update:progress', [77]], ['dev:css-updated', [{file: 'main.css', updatedAt: 1}]], ['dev:reload', [{files: ['main.js'], updatedAt: 1}]],
  ]);
  f.app.stop();const stopped = f.calls.routed.length;
  for (const [name, handler] of retired) await handler(...payloads.get(name));
  assert.equal(f.calls.routed.length, stopped);
  await f.app.start();const restarted = f.calls.routed.length;
  for (const [name, handler] of retired) await handler(...payloads.get(name));
  assert.equal(f.calls.routed.length, restarted);
  await f.runtimeListeners.get('term:data')('fresh', 'data');
  assert.deepEqual(f.calls.routed.at(-1), ['data', ['fresh', 'data']]);f.app.stop();
});

test('delivery fanout isolates a synchronous exception and awaits the remaining panel', async () => {
  const errors = [], seen = [];const f = makeFixture({onError: error => errors.push(error.message)});await f.app.start();
  f.app.controllers.reviewFeedback.observeDeliveryChanged = () => {throw Error('feedback failed');};
  let finish;f.app.controllers.fileInstruction.observeDeliveryChanged = () => new Promise(resolve => {
    seen.push('file');finish = () => {seen.push('finished');resolve();};
  });
  let pending;
  assert.doesNotThrow(() => {pending = f.runtimeListeners.get('delivery:changed')({kind: 'file_instruction', targetId: 'one'});});
  assert.deepEqual(seen, ['file']);finish();await pending;
  assert.deepEqual(seen, ['file', 'finished']);assert.deepEqual(errors, ['feedback failed']);f.app.stop();
});

test('an old async domain error cannot report into the restarted application', async () => {
  const errors = [];const f = makeFixture({onError: error => errors.push(error.message)});await f.app.start();
  let rejectOld;f.app.controllers.usage.observeUsageChanged = () => new Promise((resolve, reject) => {rejectOld = reject;});
  const pending = f.runtimeListeners.get('usage:changed')([{provider: 'claude'}]);
  f.app.stop();await f.app.start();rejectOld(Error('old usage'));await pending;assert.deepEqual(errors, []);
  f.app.controllers.usage.observeUsageChanged = async () => {throw Error('current usage');};
  await f.runtimeListeners.get('usage:changed')([{provider: 'claude'}]);assert.deepEqual(errors, ['current usage']);f.app.stop();
});

test('AG usage delivered before status is read after confirmation and cleared on identity loss', async () => {
  const reads = [];
  const f = makeFixture({controllerFactories: {
    agent: deps => createAgentController({...deps, listRoot: null, documentRef: null,
      setIntervalFn: () => 1, clearIntervalFn() {}, setTimeoutFn: () => 1}),
    usage: deps => createUsageController({...deps, setIntervalFn: () => 1, clearIntervalFn() {},
      GetUsageSummary: id => {
        reads.push(id);
        return {provider: 'antigravity', session_found: true, session_total: {input_tokens: 50}};
      }}),
  }});
  const {state} = f.app;
  const provider = 'antigravity', sessionId = 'antigravity:01900000-0000-7000-8000-000000000001';
  const runtimeToken = 'new-antigravity-first';
  const event = {provider, runtimeToken, sessionId};
  state.agentProviders.set(provider, {hasUsage: true, usagePush: true});
  state.terminals.set(runtimeToken, {token: runtimeToken, provider, dir: 'C:/test'});
  state.panes[0].token = runtimeToken;
  await f.app.start();
  try {
    await f.runtimeListeners.get('usage:changed')([event]);
    assert.deepEqual(reads, []);
    const update = f.runtimeListeners.get('agents:update');
    update([{...event, identityConfirmed: true}]);
    await settleAsync();
    assert.deepEqual(reads, [sessionId]);
    assert.equal(state.usageByToken.get(runtimeToken).summary.session_total.input_tokens, 50);
    update([{...event, identityConfirmed: false}]);
    await settleAsync();
    assert.equal(state.usageByToken.get(runtimeToken).summary, null);
    assert.equal(state.newToReal.has(runtimeToken), false);
  } finally {
    f.app.stop();
  }
});

test('identity pairing remains synchronous before agent state mapping and reuse refresh', async () => {
  const order = [];
  const f = makeFixture({controllerFactories: {agent: deps => createAgentController({...deps,
    listRoot: null, documentRef: null, setIntervalFn: () => 1, clearIntervalFn() {}, setTimeoutFn: () => 1})}});
  await f.app.start();
  f.app.controllers.session.handleAgentIdentities = list => {
    order.push('identity');assert.equal(f.app.state.runningAgents.has('codex:one'), false);
    f.app.state.newToReal.set(list[0].runtimeToken, list[0].sessionId);
    f.app.state.realToNew.set(list[0].sessionId, list[0].runtimeToken);
    f.calls.factories.session.onPair({token: list[0].runtimeToken});
  };
  f.app.controllers.review.refreshReuse = () => {order.push('reuse');assert.equal(f.app.state.newToReal.get('runtime'), 'codex:one');};
  f.runtimeListeners.get('agents:update')([{provider: 'codex', sessionId: 'codex:one', runtimeToken: 'runtime', state: 'working'}]);
  assert.deepEqual(order, ['identity', 'reuse']);assert.equal(f.app.state.runningAgents.has('codex:one'), true);
  assert.equal(f.app.state.runningAgents.has('runtime'), false);f.app.stop();
});

test('cold fanout is compatible before start and stop disables it without teardown broadcasts', async () => {
  const f = makeFixture();f.calls.factories.terminal.onActivate('cold');
  assert.ok(f.calls.routed.some(([name]) => name === 'usage-activate'));
  f.app.stop();const stopped = f.calls.routed.length;
  f.calls.factories.terminal.onActivate('ignored');f.calls.factories.terminal.onDispose('ignored');
  f.calls.factories.session.onPair({token: 'ignored'});f.calls.factories.agent.onUnreadChange();
  assert.equal(f.calls.routed.length, stopped);
  await f.app.start();f.calls.factories.terminal.onActivate('restarted');
  assert.equal(f.calls.routed.filter(([name, token]) => name === 'usage-activate' && token === 'restarted').length, 1);
  f.app.controllers.session.stop = () => f.calls.factories.terminal.onDispose('teardown');
  const beforeStop = f.calls.routed.length;f.app.stop();assert.equal(f.calls.routed.length, beforeStop);
});

test('a retired startup rejection does not report errors in the restarted workspace', async () => {
  const errors = [];
  const f = makeFixture({onError: error => errors.push(error.message)});
  let rejectOld, enterOld;
  const entered = new Promise(resolve => {enterOld = resolve;});
  let calls = 0;
  f.app.controllers.panes.initialize = () => {
    if (++calls === 1) return new Promise((_, reject) => {rejectOld = reject;enterOld();});
    return Promise.resolve();
  };
  const old = f.app.start();
  await entered;
  f.app.stop();
  await f.app.start();
  rejectOld(Error('retired initialization failed'));
  await old;
  assert.deepEqual(errors, []);
  f.app.stop();
});

test('workspace global shortcuts toggle sidebar, focus search, switch panes, open settings, and zoom terminal font', async () => {
  const f = makeFixture();
  const docListeners = installListeners(f.documentRef);
  let searchFocused = 0, settingsToggled = 0, sidebarToggled = 0, sidebarExpanded = 0;
  const focusedPanes = [];
  const appliedFontSizes = [];
  f.elements.get('session-search').focus = () => { searchFocused += 1; };
  f.app.controllers.workspace.toggleSidebar = () => { sidebarToggled += 1; };
  f.app.controllers.workspace.setSidebarCollapsed = (val) => { if (!val) sidebarExpanded += 1; };
  f.app.controllers.settings.toggle = () => { settingsToggled += 1; };
  f.app.controllers.panes.getVisiblePaneIds = () => ['pane-0', 'pane-1'];
  f.app.controllers.panes.focusPane = (id) => { focusedPanes.push(id); };
  f.app.controllers.terminal.getFontSize = () => 14;
  f.app.controllers.terminal.applyFontSize = (size) => { appliedFontSizes.push(size); return size; };

  await f.app.start();
  const dispatchKey = (key, extras = {}) => {
    const event = { key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, preventDefault() { this.prevented = true; }, ...extras };
    for (const fn of docListeners.get('keydown') || []) fn(event);
    return event;
  };

  assert.equal(dispatchKey('B', { ctrlKey: true, shiftKey: true }).prevented, true);
  assert.equal(dispatchKey('B', { ctrlKey: true, shiftKey: true, repeat: true }).prevented, true);
  assert.equal(sidebarToggled, 1);
  assert.equal(dispatchKey('K', { ctrlKey: true, shiftKey: true }).prevented, true);
  assert.equal(sidebarExpanded, 1);
  assert.equal(searchFocused, 1);
  assert.equal(dispatchKey(',', { ctrlKey: true }).prevented, true);
  assert.equal(dispatchKey(',', { ctrlKey: true, repeat: true }).prevented, true);
  assert.equal(settingsToggled, 1);
  assert.equal(dispatchKey('2', { altKey: true }).prevented, true);
  assert.deepEqual(focusedPanes, ['pane-1']);
  assert.equal(dispatchKey('=', { ctrlKey: true }).prevented, true);
  assert.equal(dispatchKey('-', { ctrlKey: true }).prevented, true);
  assert.equal(dispatchKey('0', { ctrlKey: true }).prevented, true);
  assert.deepEqual(appliedFontSizes, [15, 13, 14]);

  // Shortcuts must pause while a modal marks the workspace inert.
  f.elements.get('app').inert = true;
  dispatchKey('B', { ctrlKey: true, shiftKey: true });
  assert.equal(sidebarToggled, 1);

  f.app.stop();
  assert.equal(docListeners.size, 0);
});

test('bootstrap wires terminal onShortcut, dismisses transient menus when modals open, and blocks toast switching during inert modals', async () => {
  const f = makeFixture();
  installListeners(f.documentRef);
  const dismissed = [];
  const focusedPanes = [];
  const shownSessions = [];
  f.app.controllers.session.dismissTransientMenus = () => dismissed.push('session');
  f.app.controllers.terminal.closePathMenu = () => dismissed.push('path');
  f.app.controllers.panes.view = { closeLayoutMenu: () => dismissed.push('layout') };
  f.app.controllers.panes.getVisiblePaneIds = () => ['pane-0', 'pane-1'];
  f.app.controllers.panes.focusPane = (id) => focusedPanes.push(id);
  f.app.controllers.panes.showSession = (token) => shownSessions.push(token);
  f.app.controllers.settings.toggle = () => dismissed.push('settings-toggle');
  f.app.controllers.settings.isOpen = () => false;

  await f.app.start();

  // F02: terminal controller receives onShortcut and intercepts Alt+2 before xterm.
  assert.equal(typeof f.calls.factories.terminal.onShortcut, 'function');
  const alt2 = { key: '2', altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
  assert.equal(f.calls.factories.terminal.onShortcut(alt2), true);
  assert.equal(alt2.prevented, true);
  assert.deepEqual(focusedPanes, ['pane-1']);

  // Alt+3 when only 2 panes are visible is ignored (does not switch pane).
  const alt3 = { key: '3', altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, preventDefault() { this.prevented = true; } };
  assert.equal(f.calls.factories.terminal.onShortcut(alt3), false);
  assert.deepEqual(focusedPanes, ['pane-1']);

  // F01: Ctrl+, dismisses transient menus before toggling settings.
  const ctrlComma = { key: ',', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, preventDefault() { this.prevented = true; } };
  assert.equal(f.calls.factories.terminal.onShortcut(ctrlComma), true);
  assert.ok(dismissed.includes('session'));
  assert.ok(dismissed.includes('path'));
  assert.ok(dismissed.includes('layout'));
  assert.equal(dismissed.at(-1), 'settings-toggle');

  // F03: clicking a toast while a modal marks workspace inert must NOT switch active terminal.
  f.app.state.terminals.set('sess-1', { exited: false });
  f.elements.get('app').inert = true;
  f.calls.factories.agent.onToastSelect('sess-1');
  assert.deepEqual(shownSessions, []);

  // Once the modal closes, toast selection jumps to the session normally.
  f.elements.get('app').inert = false;
  f.calls.factories.agent.onToastSelect('sess-1');
  assert.deepEqual(shownSessions, ['sess-1']);

  f.app.stop();
});

test('bootstrap forwards term:exit detail payload and wires terminal onReopen to sessionController.reopenSession', async () => {
  const f = makeFixture();
  const reopened = [];
  f.app.controllers.session.reopenSession = (session) => { reopened.push(session); return true; };
  await f.app.start();

  const detail = { code: 0xC0000005, hasCode: true };
  f.runtimeListeners.get('term:exit')('antigravity:b22', detail);
  assert.deepEqual(f.calls.routed.at(-1), ['exit', ['antigravity:b22', detail]]);

  const sample = { token: 'antigravity:b22', reopenId: 'antigravity:b22' };
  assert.equal(f.calls.factories.terminal.onReopen(sample), true);
  assert.deepEqual(reopened, [sample]);

  f.app.stop();
});

test('bootstrap wires Alt+X and Ctrl+Shift+P to command palette, intercepts xterm, and respects inert modals', async () => {
  const f = makeFixture();
  const docListeners = installListeners(f.documentRef);
  const dismissed = [];
  f.app.controllers.session.dismissTransientMenus = () => dismissed.push('session');
  await f.app.start();

  // Alt+X through terminal onShortcut opens command palette and prevents PTY leak.
  const altX = {
    key: 'x',
    code: 'KeyX',
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    repeat: false,
    preventDefault() { this.prevented = true; },
    stopPropagation() { this.stopped = true; },
  };
  assert.equal(f.calls.factories.terminal.onShortcut(altX), true);
  assert.equal(altX.prevented, true);
  assert.equal(altX.stopped, true);
  assert.equal(f.app.controllers.commandPalette.isOpen(), true);
  assert.equal(f.elements.get('app').inert, true);
  assert.ok(dismissed.includes('session'));

  // Key repeat is swallowed without closing the palette.
  const repeatAltX = { ...altX, repeat: true, prevented: false, stopped: false };
  assert.equal(f.calls.factories.terminal.onShortcut(repeatAltX), true);
  assert.equal(repeatAltX.prevented, true);
  assert.equal(f.app.controllers.commandPalette.isOpen(), true);

  // Pressing Alt+X again via document keydown toggles the palette closed.
  const closeEvt = {
    key: 'x',
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    preventDefault() { this.prevented = true; },
    stopPropagation() { this.stopped = true; },
  };
  for (const fn of [...(docListeners.get('keydown') || [])]) fn(closeEvt);
  assert.equal(closeEvt.prevented, true);
  assert.equal(f.app.controllers.commandPalette.isOpen(), false);
  assert.equal(f.elements.get('app').inert, false);

  // Ctrl+Shift+P opens the palette as an alias.
  const ctrlShiftP = {
    key: 'P',
    code: 'KeyP',
    ctrlKey: true,
    shiftKey: true,
    altKey: false,
    metaKey: false,
    preventDefault() { this.prevented = true; },
    stopPropagation() { this.stopped = true; },
  };
  assert.equal(f.calls.factories.terminal.onShortcut(ctrlShiftP), true);
  assert.equal(f.app.controllers.commandPalette.isOpen(), true);
  f.app.controllers.commandPalette.close();
  assert.equal(f.app.controllers.commandPalette.isOpen(), false);

  // Another inert modal blocks opening the command palette.
  f.elements.get('app').inert = true;
  const blocked = { ...altX, prevented: false, stopped: false };
  assert.equal(f.calls.factories.terminal.onShortcut(blocked), false);
  assert.equal(f.app.controllers.commandPalette.isOpen(), false);

  f.app.stop();
  assert.equal(docListeners.size, 0);
});

test('bootstrap subscribes to dev:css-updated, hot-swaps stylesheet, resizes workspace, and cleans up on stop', async () => {
  const f = makeFixture();
  const head = new FakeNode('head');
  head.removeChild = (child) => {
    const idx = head.children.indexOf(child);
    if (idx >= 0) {
      head.children.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  };
  head.insertBefore = (child, ref) => {
    child.parentNode = head;
    const idx = ref ? head.children.indexOf(ref) : -1;
    if (idx >= 0) head.children.splice(idx, 0, child);
    else head.children.push(child);
    return child;
  };
  const initialLink = new FakeNode('link');
  initialLink.setAttribute('rel', 'stylesheet');
  initialLink.setAttribute('href', 'main.css');
  head.appendChild(initialLink);
  f.documentRef.head = head;

  await f.app.start();
  const listener = f.runtimeListeners.get('dev:css-updated');
  assert.equal(typeof listener, 'function');

  listener({ file: 'main.css', updatedAt: 1700000001234 });
  assert.equal(head.children.length, 2);
  const nextLink = head.children[1];
  assert.equal(nextLink.getAttribute('href'), 'main.css?t=1700000001234-1');

  const resizeBefore = f.calls.resize;
  nextLink.listeners.get('load')();
  assert.deepEqual(head.children, [nextLink]);
  assert.equal(f.calls.resize, resizeBefore + 1);

  // Starting an in-flight CSS swap and stopping the app must remove the pending link and unsubscribe.
  listener({ file: 'main.css', updatedAt: 1700000005678 });
  assert.equal(head.children.length, 2);
  f.app.stop();
  assert.deepEqual(head.children, [nextLink]);
  assert.equal(f.runtimeListeners.has('dev:css-updated'), false);
});

test('bootstrap handles dev:reload by flushing preferences, deduplicating triggers, and aborting if stopped mid-flush', async () => {
  let releaseFlush = null;
  const f = makeFixture({
    SetPreference: () => new Promise((resolve) => { releaseFlush = resolve; }),
  });
  let reloadCalls = 0;
  f.windowRef.location = { reload: () => { reloadCalls += 1; } };

  await f.app.start();
  // Trigger a pending preference write so flushPreferences awaits it.
  f.calls.factories.settings.storage.setItem('ui-theme', 'light');
  await Promise.resolve();
  const reloadListener = f.runtimeListeners.get('dev:reload');
  assert.equal(typeof reloadListener, 'function');

  // Rapid duplicate dev:reload events must trigger only one location.reload after flush completes.
  reloadListener({ files: ['main.js'], updatedAt: 1 });
  reloadListener({ files: ['index.html'], updatedAt: 2 });
  assert.equal(reloadCalls, 0);
  releaseFlush();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(reloadCalls, 1);

  f.app.stop();
  assert.equal(f.runtimeListeners.has('dev:reload'), false);

  // Stopping the app while flush is in-flight must abort location.reload.
  releaseFlush = null;
  await f.app.start();
  f.calls.factories.settings.storage.setItem('ui-theme', 'dark');
  await Promise.resolve();
  f.runtimeListeners.get('dev:reload')({ files: ['main.js'], updatedAt: 3 });
  f.app.stop();
  releaseFlush();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(reloadCalls, 1);
});

test('background session history refresh keeps Git Diff open and preserves unsaved composer DOM while late AG save does not hijack switched repo', async () => {
  const findAll = (rootNode, predicate, acc = []) => {
    for (const child of rootNode?.children || []) {
      if (child && typeof child === 'object' && child.nodeType !== 3) {
        if (predicate(child)) acc.push(child);
        findAll(child, predicate, acc);
      }
    }
    return acc;
  };
  let releaseAgSave = null;
  let prepareCalls = 0;

  const f = makeFixture({
    extraIds: ['gitdiff-view', 'btn-git-diff', 'git-diff-badge'],
    backendOverrides: {
      GetGitStatus: async (dir) => ({
        isRepo: true,
        repoRoot: dir,
        branch: 'main',
        headShort: 'abc1234',
        totalCount: 1,
        changes: [{ path: 'README.md', status: 'modified', additions: 1, deletions: 1 }],
      }),
      GetGitFileDiff: async (dir, path) => ({
        repoRoot: dir,
        path,
        status: 'modified',
        baseLabel: 'abc1234 ' + path,
        currentLabel: '当前版本',
        fullFile: true,
        oldLines: ['a'],
        newLines: ['b'],
        hunks: [{ oldStart: 1, oldCount: 1, newStart: 1, newCount: 1 }],
        additions: 1,
        deletions: 1,
      }),
      SaveGitDiffNote: (req) => new Promise((resolve) => {
        releaseAgSave = () => resolve({
          path: req.dir + '\\.theone\\diff-notes\\note-1.md',
          hash: 'h-ag',
          size: req.body.length,
        });
      }),
      PrepareFileInstruction: async () => {
        prepareCalls += 1;
        return { id: 'p-1', stage: 'prepared' };
      },
      ListFileInstructions: async () => [],
    },
  });

  const diffView = f.elements.get('gitdiff-view');
  diffView.hidden = true;

  await f.app.start();
  f.app.state.agentProviders = new Map([
    ['antigravity', { id: 'antigravity', name: 'Antigravity', shortName: 'AG', fileSendMode: 'terminal_guarded' }],
    ['codex', { id: 'codex', name: 'Codex', shortName: 'Codex', fileSendMode: 'rpc' }],
  ]);
  f.app.state.terminals.set('antigravity:a', { dir: 'C:\\repoA', provider: 'antigravity', name: 'AG-A', exited: false });
  f.app.state.terminals.set('codex:b', { dir: 'C:\\repoB', provider: 'codex', name: 'Codex-B', exited: false });
  f.app.state.activeToken = 'antigravity:a';

  // Open Diff with #gitdiff-view bound BEFORE construction, open composer and type text.
  await f.app.controllers.gitDiff.open('C:\\repoA');
  assert.equal(f.app.controllers.gitDiff.isOpen(), true);
  const annotateBtn = findAll(diffView, (n) => String(n.textContent).includes('标注文件'))[0];
  assert.ok(annotateBtn, 'real Diff DOM must be constructed inside #gitdiff-view');
  annotateBtn.listeners.get('click')();
  const ta = findAll(diffView, (n) => n.tagName === 'TEXTAREA')[0];
  ta.value = '正在输入的真实标注草稿';
  ta.listeners.get('input')();

  // Trigger sessions:history-changed and passive setSessionOptions -> Diff & unsaved composer survive!
  f.runtimeListeners.get('sessions:history-changed')?.(['antigravity']);
  f.app.controllers.panes.setSessionOptions([
    { id: 'antigravity:a', token: 'antigravity:a', name: 'AG-A', dir: 'C:\\repoA', provider: 'antigravity', updatedAtMs: 2 },
  ]);
  assert.equal(f.app.controllers.gitDiff.isOpen(), true, 'history refresh must not close Diff');
  assert.equal(findAll(diffView, (n) => n.tagName === 'TEXTAREA')[0]?.value, '正在输入的真实标注草稿');

  // Save Repo A annotation and initiate AG send (SaveGitDiffNote stays pending).
  findAll(diffView, (n) => n.textContent === '保存标注')[0].listeners.get('click')();
  findAll(diffView, (n) => String(n.textContent).includes('发给 Antigravity'))[0].listeners.get('click')();
  await Promise.resolve();
  assert.equal(typeof releaseAgSave, 'function');

  // User switches to Repo B terminal (which closes Repo A Diff) and opens Repo B Diff with composer text.
  f.app.state.activeToken = 'codex:b';
  f.calls.factories.terminal.onActivate('codex:b');
  assert.equal(f.app.controllers.gitDiff.isOpen(), false, 'explicit terminal activation closes Diff');
  await f.app.controllers.gitDiff.open('C:\\repoB');
  findAll(diffView, (n) => String(n.textContent).includes('标注文件'))[0].listeners.get('click')();
  const repoBTa = findAll(diffView, (n) => n.tagName === 'TEXTAREA')[0];
  repoBTa.value = '仓库B正在输入的标注';
  repoBTa.listeners.get('input')();

  // Release Repo A's delayed AG save: must NOT hijack terminal back to Repo A, open AG dialog, or close Repo B Diff!
  releaseAgSave();
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.equal(f.app.state.activeToken, 'codex:b', 'R2: active terminal must remain Repo B');
  assert.equal(f.app.controllers.gitDiff.isOpen(), true, 'R2: Repo B Diff must remain open');
  assert.equal(findAll(diffView, (n) => n.tagName === 'TEXTAREA')[0]?.value, '仓库B正在输入的标注');
  assert.equal(prepareCalls, 0, 'R2: no file instruction may be prepared');

  // Explicit layout switch still closes Diff cleanly.
  f.app.controllers.panes.setLayout('split-cols-2');
  assert.equal(f.app.controllers.gitDiff.isOpen(), false, 'explicit layout switch must close Diff');

  f.app.stop();
});

test('bootstrap notifies on new review report via toast, dismisses matching toast on autonomous feedback in any order, and clears on stop', async () => {
  const reviewRecord = {
    id: 'rev-toast',
    parentId: 'codex:parent',
    parentName: '主任务',
    childId: 'antigravity:child',
    dir: 'C:\\repo',
    provider: 'antigravity',
  };
  const f = makeFixture({
    backendOverrides: {
      LoadReviewState: async () => ({ rules: [], sessions: [reviewRecord], deletions: [], reports: [] }),
    },
  });
  let dismissedToasts = 0;
  await f.app.start();
  f.app.state.reviewSessions = [reviewRecord];
  f.app.state.sessionNames.set('codex:parent', '主任务');
  f.app.state.sessionNames.set('antigravity:child', '审核 · 主任务');
  const feedbackOpened = [];
  f.app.controllers.reviewFeedback.open = async (session) => { feedbackOpened.push(session); };
  const origShowToast = f.app.controllers.agent.showToast;
  f.app.controllers.agent.showToast = (text, opts) => {
    origShowToast(text, opts);
    return () => { dismissedToasts += 1; };
  };
  const emit = f.runtimeListeners.get('delivery:changed');

  // 1. Actual new report fires one clickable toast without maintaining a permanent sidebar badge.
  await emit({ kind: 'review_report', reviewId: 'rev-toast', reportId: 'report-101' });
  assert.equal(f.app.state.unreadReviewReports, undefined);
  assert.equal(f.calls.routed.filter(([k]) => k === 'toast').length, 1);
  assert.match(f.calls.routed.filter(([k]) => k === 'toast')[0][1], /审核报告已就绪.*审核 · 主任务/);
  assert.equal(typeof f.calls.routed.filter(([k]) => k === 'toast')[0][2]?.onClick, 'function');

  // Clicking the toast opens reviewFeedbackController for that review.
  f.calls.routed.filter(([k]) => k === 'toast')[0][2].onClick();
  assert.equal(feedbackOpened.length, 1);
  assert.equal(feedbackOpened[0].reviewId, 'rev-toast');

  // 2. Autonomous reviewer feedback marks report handled, dismisses matching active toast,
  // emits no report-ready toast, and writes a status-bar hint.
  await emit({
    kind: 'review_feedback_sent',
    reviewId: 'rev-toast',
    reportId: 'report-101',
    taskId: 'task-101',
    source: 'reviewer',
  });
  assert.equal(f.app.state.handledReviewReports.has('report-101'), true);
  assert.equal(dismissedToasts, 1);
  assert.equal(f.calls.routed.filter(([k]) => k === 'toast').length, 1);
  assert.equal(f.elements.get('status-message').textContent, '审核会话已将报告回传至原会话：主任务');
  assert.equal(f.elements.get('status-message').className, 'ok');

  // 3. Out-of-order resilience: review_feedback_sent arrives BEFORE review_report for report-202.
  // Late review_report must NOT fire a report-ready toast.
  await emit({
    kind: 'review_feedback_sent',
    reviewId: 'rev-toast',
    reportId: 'report-202',
    taskId: 'task-202',
    source: 'reviewer',
  });
  await emit({ kind: 'review_report', reviewId: 'rev-toast', reportId: 'report-202' });
  assert.equal(f.calls.routed.filter(([k]) => k === 'toast').length, 1);

  // 4. Version precision: report-303 shows a toast; stale feedback for report-101 must NOT dismiss report-303's toast.
  await emit({ kind: 'review_report', reviewId: 'rev-toast', reportId: 'report-303' });
  assert.equal(f.calls.routed.filter(([k]) => k === 'toast').length, 2);
  await emit({
    kind: 'review_feedback_sent',
    reviewId: 'rev-toast',
    reportId: 'report-101',
    taskId: 'task-old',
    source: 'reviewer',
  });
  assert.equal(dismissedToasts, 1);

  // Manual feedback for report-303 dismisses its toast without overwriting status bar.
  f.elements.get('status-message').textContent = '手动面板状态';
  await emit({
    kind: 'review_feedback_sent',
    reviewId: 'rev-toast',
    reportId: 'report-303',
    taskId: 'task-303',
    source: 'manual',
  });
  assert.equal(dismissedToasts, 2);
  assert.equal(f.elements.get('status-message').textContent, '手动面板状态');

  // 5. When feedback dialog is already open for this review, subsequent report does not fire a toast.
  f.app.controllers.reviewFeedback.isOpenFor = (id) => id === 'rev-toast';
  await emit({ kind: 'review_report', reviewId: 'rev-toast', reportId: 'report-404' });
  assert.equal(f.calls.routed.filter(([k]) => k === 'toast').length, 2);

  f.app.stop();
  assert.equal(f.app.state.handledReviewReports.size, 0);
});

test('bootstrap wires lockFile and onDismiss when review feedback hands off to Antigravity file instruction dialog', async () => {
  const f = makeFixture({
    backendOverrides: {
      GetReviewFeedbackView: async () => ({
        review: { id: 'rev-ag', parentId: 'antigravity:parent', parentName: 'AG 主会话', parentProvider: 'antigravity', dir: 'C:\\repo' },
        report: { id: 'rep-1', body: 'audit report', hash: 'abcdef12' },
        reportPath: 'C:\\repo\\.theone\\reviews\\rev-ag\\report.md',
        fileTasks: [],
        canSendFile: true,
      }),
      SaveReviewFeedbackFile: async () => ({ path: 'C:\\repo\\.theone\\reviews\\rev-ag\\report.md', hash: 'h1', size: 12 }),
    },
  });
  await f.app.start();
  const openedPresets = [];
  f.app.controllers.fileInstruction.open = async (session, preset) => { openedPresets.push({ session, preset }); };
  await f.app.controllers.reviewFeedback.open({ reviewId: 'rev-ag' });
  await f.documentRef.body.querySelector('#review-feedback-send').listeners.get('click')();
  assert.equal(openedPresets.length, 1);
  assert.equal(openedPresets[0].session.id, 'antigravity:parent');
  assert.equal(openedPresets[0].preset.lockFile, true);
  assert.equal(typeof openedPresets[0].preset.onDismiss, 'function');
  f.app.stop();
});

test('bootstrap refreshes feedback parent status banner after runningAgents updates on each agents:update push', async () => {
  const f = makeFixture({
    controllerFactories: {
      agent: deps => createAgentController({
        ...deps, listRoot: null, documentRef: null,
        setIntervalFn: () => 1, clearIntervalFn() {}, setTimeoutFn: () => 1,
      }),
    },
    backendOverrides: {
      GetAgents: async () => [],
      GetReviewFeedbackView: async () => ({
        review: { id: 'rev-live', parentId: 'codex:parent', parentName: 'Codex 主会话', parentProvider: 'codex', dir: 'C:\\repo' },
        report: { id: 'rep-1', body: 'audit report', hash: 'abcdef12' },
        reportPath: 'C:\\repo\\.theone\\reviews\\rev-live\\report.md',
        fileTasks: [],
        canSendFile: true,
      }),
    },
  });
  await f.app.start();
  f.app.state.agentProviders.set('codex', { id: 'codex', name: 'Codex', hasStatus: true, fileSendMode: 'rpc' });
  f.app.state.sessionProviders.set('codex:parent', 'codex');
  f.app.state.terminals.set('codex:parent', { exited: false });
  await f.app.controllers.reviewFeedback.open({ reviewId: 'rev-live' });
  const banner = f.documentRef.body.querySelector('#review-parent-status');
  const pushAgents = async (agentState, status = 'idle') => {
    f.runtimeListeners.get('agents:update')([{
      sessionId: 'codex:parent',
      provider: 'codex',
      kind: 'interactive',
      state: agentState,
      status,
    }]);
    await Promise.resolve();
    await Promise.resolve();
  };

  assert.equal(banner.dataset.status, 'open');
  await pushAgents('working', 'busy');
  assert.equal(banner.dataset.status, 'busy');
  await pushAgents('blocked', 'waiting');
  assert.equal(banner.dataset.status, 'blocked');
  await pushAgents('idle', 'idle');
  assert.equal(banner.dataset.status, 'open');
  f.app.stop();
});

test('bootstrap debounces window resize, wires sidebar drag hold, and cancels pending resize on stop', async () => {
  const f = makeFixture();
  const docListeners = new Map();
  f.documentRef.addEventListener = (name, callback) => docListeners.set(name, callback);
  f.documentRef.removeEventListener = (name, callback) => {
    if (docListeners.get(name) === callback) docListeners.delete(name);
  };
  await f.app.start();
  f.app.state.panes[0].token = 'agy-1';

  f.windowListeners.get('resize')();
  assert.deepEqual(f.calls.resizeCalls.at(-1), { tokens: ['agy-1'], options: { debounce: true } });

  const divider = f.elements.get('sidebar-divider');
  divider.listeners.get('pointerdown')({ button: 0, pointerId: 5, clientX: 240, preventDefault() {} });
  assert.deepEqual(f.calls.resizeHolds.at(-1), { key: 'sidebar-divider', active: true, options: undefined });
  docListeners.get('pointermove')({ pointerId: 5, clientX: 300, preventDefault() {} });
  assert.equal(f.calls.resizeCalls.length, 1);

  docListeners.get('pointerup')({ pointerId: 5 });
  assert.deepEqual(f.calls.resizeHolds.at(-1), { key: 'sidebar-divider', active: false, options: { flush: false } });
  assert.deepEqual(f.calls.resizeCalls.at(-1), { tokens: ['agy-1'], options: undefined });

  f.app.controllers.workspace.setSidebarCollapsed(true);
  assert.deepEqual(f.calls.resizeCalls.at(-1), { tokens: ['agy-1'], options: undefined });

  f.app.stop();
  assert.equal(f.calls.resizeCancels, 1);
});

test('review:draft retains pending draft across early toast click and timeout, auto-opens when modal closes, and clears on source exit', async () => {
  const timers = new Map();
  let nextTimer = 1;
  const f = makeFixture({
    controllerFactories: {
      agent: deps => createAgentController({
        ...deps,
        listRoot: null,
        setIntervalFn: () => 1,
        clearIntervalFn() {},
        setTimeoutFn: fn => { const id = nextTimer++; timers.set(id, fn); return id; },
        clearTimeoutFn: id => { timers.delete(id); },
      }),
    },
  });
  // Make created toast DOM nodes support remove() cleanly in FakeNode environment.
  const origCreate = f.documentRef.createElement.bind(f.documentRef);
  f.documentRef.createElement = tag => {
    const node = origCreate(tag);
    node.remove = () => {
      if (node.parentNode) {
        const idx = node.parentNode.children.indexOf(node);
        if (idx !== -1) node.parentNode.children.splice(idx, 1);
        node.parentNode = null;
      }
    };
    return node;
  };
  await f.app.start();
  const opened = [];
  f.app.controllers.review.open = (session, options) => {
    opened.push({ session, options });
  };
  f.app.controllers.review.isOpen = () => false;
  f.app.state.sessionNames.set('codex:parent', '实时标题');
  const emit = f.runtimeListeners.get('review:draft');
  assert.equal(typeof emit, 'function');

  // Invalid payloads are ignored.
  await emit(null);
  await emit({ parentId: 'codex:parent', dir: 'C:/work', requirement: '   ' });
  assert.equal(opened.length, 0);

  // Unblocked draft opens immediately with live session name and draft fields.
  await emit({
    parentId: 'codex:parent',
    runtimeToken: 'new-codex-1',
    parentName: '备用标题',
    dir: 'C:/work',
    provider: 'codex',
    requirement: '检查并发锁边界',
    handoff: '改动文件：a.go',
    mode: 'reuse',
  });
  assert.equal(opened.length, 1);
  assert.deepEqual(opened[0], {
    session: { id: 'codex:parent', name: '实时标题', dir: 'C:/work', provider: 'codex' },
    options: {
      mode: 'reuse',
      draft: { requirement: '检查并发锁边界', handoff: '改动文件：a.go', mode: 'reuse' },
    },
  });

  // Open a real blocking modal via attachModalBehavior.
  const overlay = origCreate('div');
  const dialog = origCreate('section');
  const blockingModal = attachModalBehavior({
    overlay,
    dialog,
    documentRef: f.documentRef,
    workspaceRoot: f.elements.get('app'),
    onRequestClose: () => blockingModal.close(),
  });
  blockingModal.open();
  assert.equal(f.elements.get('app').inert, true);

  const secondPayload = {
    parentId: 'antigravity:p2',
    runtimeToken: 'new-ag-2',
    parentName: 'AG 会话',
    dir: 'C:/proj',
    provider: 'antigravity',
    requirement: '审核第二轮改动',
  };
  await emit(secondPayload);
  assert.equal(opened.length, 1);

  // Find real toast item and click body BEFORE closing the blocking modal:
  // toast must remain visible and draft must NOT be lost.
  const findByClass = (root, cls) => {
    if ((root.className || '').split(' ').includes(cls)) return root;
    for (const c of root.children || []) {
      const hit = findByClass(c, cls);
      if (hit) return hit;
    }
    return null;
  };
  const toastBody = findByClass(f.documentRef.body, 'toast-body');
  assert.ok(toastBody, 'expected real toast body');
  toastBody.listeners.get('click')();
  assert.equal(opened.length, 1);
  assert.ok(findByClass(f.documentRef.body, 'toast-item'), 'early click while blocked must not discard toast');

  // Even if the 10s toast timer expires while modal is still open, closing the modal auto-opens the retained draft ONCE.
  for (const fn of [...timers.values()]) fn();
  timers.clear();
  assert.equal(findByClass(f.documentRef.body, 'toast-item'), null);

  blockingModal.close();
  await Promise.resolve();
  assert.equal(opened.length, 2);
  assert.deepEqual(opened[1], {
    session: { id: 'antigravity:p2', name: 'AG 会话', dir: 'C:/proj', provider: 'antigravity' },
    options: {
      mode: 'new',
      draft: { requirement: '审核第二轮改动', handoff: '', mode: '' },
    },
  });

  // Multiple drafts arriving while blocked queue in FIFO order and open sequentially as each modal closes.
  const reviewOverlay = origCreate('div');
  const reviewDialog = origCreate('section');
  const reviewModal = attachModalBehavior({
    overlay: reviewOverlay,
    dialog: reviewDialog,
    documentRef: f.documentRef,
    workspaceRoot: f.elements.get('app'),
    onRequestClose: () => reviewModal.close(),
  });
  f.app.controllers.review.open = (session, options) => {
    opened.push({ session, options });
    reviewModal.open();
  };
  f.app.controllers.review.isOpen = () => reviewModal.isOpen();

  blockingModal.open();
  const draftA = { parentId: 'codex:a', runtimeToken: 'new-codex-a', parentName: 'A', dir: 'C:/a', provider: 'codex', requirement: '审核 A' };
  const draftB = { parentId: 'codex:b', runtimeToken: 'new-codex-b', parentName: 'B', dir: 'C:/b', provider: 'codex', requirement: '审核 B' };
  await emit(draftA);
  await emit(draftB);
  blockingModal.close();
  await Promise.resolve();
  assert.equal(opened.length, 3);
  assert.equal(opened[2].session.id, 'codex:a');
  reviewModal.close();
  await Promise.resolve();
  assert.equal(opened.length, 4);
  assert.equal(opened[3].session.id, 'codex:b');
  reviewModal.close();
  await Promise.resolve();

  // If C and D are both queued and D exits while blocked, C is still preserved and opens cleanly.
  blockingModal.open();
  const draftC = { parentId: 'antigravity:c', runtimeToken: 'new-ag-c', parentName: 'C', dir: 'C:/c', provider: 'antigravity', requirement: '审核 C' };
  const draftD = { parentId: 'antigravity:d', runtimeToken: 'new-ag-d', parentName: 'D', dir: 'C:/d', provider: 'antigravity', requirement: '审核 D' };
  await emit(draftC);
  await emit(draftD);
  f.calls.factories.terminal.onExit('new-ag-d');
  blockingModal.close();
  await Promise.resolve();
  assert.equal(opened.length, 5);
  assert.equal(opened[4].session.id, 'antigravity:c');
  reviewModal.close();
  await Promise.resolve();
  assert.equal(opened.length, 5);

  // Stop clears any queued drafts so closing modal after stop does not open.
  blockingModal.open();
  await emit(secondPayload);
  f.app.stop();
  blockingModal.close();
  await Promise.resolve();
  assert.equal(opened.length, 5);
});

async function reviewDraftFixture() {
  const f = makeFixture();
  await f.app.start();
  const opened = [];
  function makeModal() {
    const modal = attachModalBehavior({
      overlay: f.documentRef.createElement('div'),
      dialog: f.documentRef.createElement('section'),
      documentRef: f.documentRef,
      workspaceRoot: f.elements.get('app'),
      onRequestClose: () => modal.close(),
    });
    return modal;
  }
  const blockingModal = makeModal(), reviewModal = makeModal();
  f.app.controllers.review.open = (session, options) => {
    opened.push({session, options});
    reviewModal.open();
  };
  f.app.controllers.review.isOpen = () => reviewModal.isOpen();
  return {f, opened, blockingModal, reviewModal, emit: f.runtimeListeners.get('review:draft')};
}

test('review:draft exit and dispose cleanup matches runtimeToken exclusively across cross-switched terminals and falls back to parentId when missing', async () => {
  const {f, opened, blockingModal, reviewModal, emit} = await reviewDraftFixture();

  // Scenario 1: Terminal A switched to session B; Terminal C switched to session A.
  // Exiting terminal A must remove ONLY B's draft and preserve A's draft from terminal C.
  blockingModal.open();
  const fromAtoB = { parentId: 'codex:b', runtimeToken: 'codex:a', parentName: 'B', dir: 'C:/b', provider: 'codex', requirement: '审核 B' };
  const fromCtoA = { parentId: 'codex:a', runtimeToken: 'codex:c', parentName: 'A', dir: 'C:/a', provider: 'codex', requirement: '审核 A' };
  await emit(fromAtoB);
  await emit(fromCtoA);
  f.calls.factories.terminal.onExit('codex:a');
  blockingModal.close();
  await Promise.resolve();
  assert.equal(opened.length, 1);
  assert.equal(opened[0].session.id, 'codex:a');
  reviewModal.close();
  await Promise.resolve();
  assert.equal(opened.length, 1);

  // Scenario 2 (reverse order via dispose): Disposing terminal C removes ONLY A's draft and preserves B's draft from terminal A.
  blockingModal.open();
  await emit(fromAtoB);
  await emit(fromCtoA);
  f.calls.factories.terminal.onDispose('codex:c');
  blockingModal.close();
  await Promise.resolve();
  assert.equal(opened.length, 2);
  assert.equal(opened[1].session.id, 'codex:b');
  reviewModal.close();
  await Promise.resolve();
  assert.equal(opened.length, 2);

  // Scenario 3: Draft without runtimeToken still cleans up via parentId fallback, and same-terminal multiple drafts all clear.
  blockingModal.open();
  await emit({ parentId: 'codex:legacy', parentName: 'Legacy', dir: 'C:/l', provider: 'codex', requirement: '旧草稿' });
  await emit({ parentId: 'codex:x1', runtimeToken: 'new-x', parentName: 'X1', dir: 'C:/x', provider: 'codex', requirement: 'X1' });
  await emit({ parentId: 'codex:x2', runtimeToken: 'new-x', parentName: 'X2', dir: 'C:/x', provider: 'codex', requirement: 'X2' });
  f.calls.factories.terminal.onExit('codex:legacy');
  f.calls.factories.terminal.onDispose('new-x');
  blockingModal.close();
  await Promise.resolve();
  assert.equal(opened.length, 2);
  f.app.stop();
});

test('review:draft queue preserves existing 16 drafts when full, warns on overflow, and accepts new drafts after draining', async () => {
  const {f, opened, blockingModal, reviewModal, emit} = await reviewDraftFixture();
  const toasts = [];
  f.app.controllers.agent.showToast = (message, options) => {
    toasts.push({ message, options });
  };

  blockingModal.open();
  for (let i = 1; i <= 16; i++) {
    await emit({
      parentId: `codex:s${i}`,
      runtimeToken: `new-s${i}`,
      parentName: `会话${i}`,
      dir: 'C:/work',
      provider: 'codex',
      requirement: `审核 ${i}`,
    });
  }
  // 17th draft must NOT evict draft #1 and must emit an explicit overflow warning.
  await emit({
    parentId: 'codex:s17',
    runtimeToken: 'new-s17',
    parentName: '溢出十七',
    dir: 'C:/work',
    provider: 'codex',
    requirement: '审核 17',
  });
  assert.match(toasts.at(-1).message, /已满（16 份）.*溢出十七.*未入队/);
  assert.match(f.elements.get('status-message').textContent, /溢出十七.*未入队/);

  // Close blocking modal -> draft #1 opens first (not evicted!), freeing one slot for draft #18.
  blockingModal.close();
  await Promise.resolve();
  assert.equal(opened.length, 1);
  assert.equal(opened[0].session.id, 'codex:s1');

  await emit({
    parentId: 'codex:s18',
    runtimeToken: 'new-s18',
    parentName: '补入十八',
    dir: 'C:/work',
    provider: 'codex',
    requirement: '审核 18',
  });
  // Drain remaining drafts 2..16 + 18 in strict FIFO order (never seeing evicted #17).
  for (let i = 2; i <= 17; i++) {
    reviewModal.close();
    await Promise.resolve();
  }
  assert.deepEqual(
    opened.map(entry => entry.session.id),
    [...Array.from({ length: 16 }, (_, idx) => `codex:s${idx + 1}`), 'codex:s18'],
  );
  reviewModal.close();
  f.app.stop();
});

test('shortcuts triggered while holding a left-click to dismiss context menu do not leak clicks to session close or window close', async (t) => {
  const dir = 'D:\\work\\demo';
  const sessionA = { id: 'claude-a', name: '会话 A', dir, provider: 'claude', time: 'now', updatedAtMs: 5000 };
  const sessionB = { id: 'claude-b', name: '会话 B', dir, provider: 'claude', time: 'now', updatedAtMs: 6000 };
  const quitCalls = [];
  const killCalls = [];
  const settingsToggles = [];
  let dismissCalls = 0;

  const f = makeFixture({
    Quit: () => { quitCalls.push(true); },
    backendOverrides: {
      ListAgentProviders: async () => [{ id: 'claude', name: 'Claude', hasHistory: true, hasRename: true, hasStatus: true }],
      ListProjects: async () => [dir],
      ListProjectFavorites: async () => [],
      ListSessionsForProviders: async (ids) => ({ sessions: [sessionA, sessionB], succeededProviders: ids, warnings: [] }),
      ListHiddenSessionsForProviders: async (ids) => ({ sessions: [], succeededProviders: ids, warnings: [] }),
      GetOpenSessionRefs: async () => [],
      StartSession: async () => {},
      TermKill: async (id) => { killCalls.push(id); },
    },
    controllerFactories: {
      session: (deps) => {
        const ctrl = createSessionController({
          ...deps,
          setIntervalFn: () => 1,
          clearIntervalFn: () => {},
        });
        const origDismiss = ctrl.dismissTransientMenus;
        return {
          ...ctrl,
          dismissTransientMenus: () => {
            dismissCalls += 1;
            return origDismiss();
          },
        };
      },
      settings: () => ({
        start() {},
        stop() {},
        initialize: async () => {},
        isOpen: () => false,
        toggle: () => { settingsToggles.push(true); },
      }),
    },
  });
  const {docBubble, dispatch} = installDocumentEvents(f.documentRef);
  installListeners(f.windowRef);
  f.windowRef.innerWidth = 1200;
  f.windowRef.innerHeight = 800;
  f.app.controllers.terminal.beginLaunch = (token, name, meta = {}) => ({ token, labelText: name, exited: false, ...meta });
  f.app.controllers.terminal.isLaunchActive = () => true;
  f.app.controllers.terminal.commitLaunch = (token, staged) => { f.app.state.terminals.set(token, staged); return staged; };
  f.app.controllers.terminal.activate = () => {};
  f.app.controllers.terminal.disposeSession = (token) => { f.app.state.terminals.delete(token); };
  f.app.controllers.terminal.closeTab = (token) => {
    f.app.state.terminals.delete(token);
    killCalls.push(token);
  };
  f.app.controllers.agent.classifyAgent = () => 'idle';
  f.app.controllers.agent.refreshAgents = async () => {};

  const listRoot = f.elements.get('session-list');
  listRoot.querySelectorAll = () => [];
  Object.defineProperty(listRoot, 'innerHTML', {
    get() { return ''; },
    set() { listRoot.children = []; },
  });
  const ctxMenu = f.documentRef.body.children.find((n) => n.id === 'ctx-menu');
  assert.ok(ctxMenu, 'expected real #ctx-menu');

  t.after(() => f.app.stop());
  await f.app.start();
  await f.app.controllers.session.openFromList(sessionA);
  await f.app.controllers.session.loadSessions({ quiet: true, fresh: true });
  const rows = listRoot.children[0].children[1].children;
  const rowA = rows.find((r) => r.dataset.id === sessionA.id);
  const rowB = rows.find((r) => r.dataset.id === sessionB.id);
  const closeA = rowA.children[0].children[3].children[1];
  const winClose = f.elements.get('btn-window-close');

  // 1. Hold close button × -> trigger real Alt+G shortcut -> release × => zero TermKill; next click kills once.
  dispatch(rowB, 'contextmenu', { clientX: 20, clientY: 30, button: 2 });
  assert.equal(ctxMenu.style.display, 'block');
  dispatch(closeA, 'pointerdown', { button: 0 });
  const dismissBeforeAltG = dismissCalls;
  for (const fn of [...(docBubble.get('keydown') || [])]) {
    fn({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, key: 'g', code: 'KeyG', preventDefault() {}, stopPropagation() {} });
  }
  assert.equal(dismissCalls, dismissBeforeAltG + 1);
  dispatch(closeA, 'pointerup', { button: 0 });
  dispatch(closeA, 'click', { button: 0 });
  assert.deepEqual(killCalls, []);

  dispatch(closeA, 'pointerdown', { button: 0 });
  dispatch(closeA, 'pointerup', { button: 0 });
  dispatch(closeA, 'click', { button: 0 });
  assert.deepEqual(killCalls, [sessionA.id]);

  // 2. Hold window close button -> trigger real Ctrl+, shortcut -> release => zero Quit; next click quits once.
  dispatch(rowB, 'contextmenu', { clientX: 20, clientY: 30, button: 2 });
  assert.equal(ctxMenu.style.display, 'block');
  dispatch(winClose, 'pointerdown', { button: 0, pointerId: 1 });
  const dismissBeforeSettings = dismissCalls;
  for (const fn of [...(docBubble.get('keydown') || [])]) {
    fn({ altKey: false, ctrlKey: true, metaKey: false, shiftKey: false, key: ',', code: 'Comma', preventDefault() {}, stopPropagation() {} });
  }
  assert.equal(dismissCalls, dismissBeforeSettings + 1);
  assert.equal(settingsToggles.length, 1);
  dispatch(winClose, 'pointerup', { button: 0, pointerId: 1 });
  dispatch(winClose, 'click', { button: 0, pointerId: 1 });
  assert.deepEqual(quitCalls, []);

  dispatch(winClose, 'pointerdown', { button: 0, pointerId: 1 });
  dispatch(winClose, 'pointerup', { button: 0, pointerId: 1 });
  dispatch(winClose, 'click', { button: 0, pointerId: 1 });
  assert.equal(quitCalls.length, 1);

  // 3. Hold window close button (pointerId 1) -> Ctrl+, -> keyboard click on settings tab (pointerId -1) passes through without disarming mouse suppression.
  let settingsTabClicks = 0;
  const settingsTab = f.elements.get('settings-tab-terminal');
  settingsTab.addEventListener('click', () => { settingsTabClicks += 1; });
  dispatch(rowB, 'contextmenu', { clientX: 20, clientY: 30, button: 2 });
  assert.equal(ctxMenu.style.display, 'block');
  dispatch(winClose, 'pointerdown', { button: 0, pointerId: 1 });
  for (const fn of [...(docBubble.get('keydown') || [])]) {
    fn({ altKey: false, ctrlKey: true, metaKey: false, shiftKey: false, key: ',', code: 'Comma', preventDefault() {}, stopPropagation() {} });
  }
  const kbClick = dispatch(settingsTab, 'click', { button: 0, detail: 0, pointerId: -1 });
  assert.equal(kbClick.propagationStopped, false);
  assert.equal(settingsTabClicks, 1);
  dispatch(winClose, 'pointerup', { button: 0, pointerId: 1 });
  dispatch(winClose, 'click', { button: 0, pointerId: 1 });
  assert.equal(quitCalls.length, 1);

  dispatch(winClose, 'pointerdown', { button: 0, pointerId: 1 });
  dispatch(winClose, 'pointerup', { button: 0, pointerId: 1 });
  dispatch(winClose, 'click', { button: 0, pointerId: 1 });
  assert.equal(quitCalls.length, 2);

  f.app.stop();
});

test('review creation opens the returned runtime and native deletion forgets its child before reload', async () => {
  const record = {id: 'review-1', parentId: 'p', dir: 'work', provider: 'claude', runtimeToken: 'new-review'};
  const actions = [];
  const f = makeFixture({backendOverrides: {
    ListReviewModels: async () => [],
    LoadReviewState: async () => ({rules: [], sessions: []}),
    StartReviewSession: async request => { actions.push(['start', request.parentId, request.requirement]); return record; },
    GetReviewDeleteInfo: async () => ({id: 'child-1', supported: true, exists: true, dir: 'work'}),
    DeleteNativeReview: async id => { actions.push(['delete', id]); return {stage: 'deleted'}; },
  }});
  await f.app.start();
  f.app.state.agentProviders.set('claude', {id: 'claude', name: 'Claude'});
  const session = f.app.controllers.session;
  session.openReviewSession = rec => actions.push(['open', rec]);
  session.forgetDeletedReview = result => actions.push(['forget', result]);
  session.loadSessions = async () => actions.push(['reload']);
  const {body} = f.documentRef;
  const button = cls => body.querySelector('.' + cls);
  f.calls.factories.session.onReview({id: 'p', name: 'parent', dir: 'work', provider: 'claude'});
  await settleAsync();
  const input = body.querySelector('#review-requirement');
  input.value = '核对变更';
  input.listeners.get('input')();
  const start = button('review-primary');
  assert.equal(start.disabled, false);
  await start.listeners.get('click')();
  assert.deepEqual(actions.splice(0), [['start', 'p', '核对变更'], ['open', record]]);

  f.calls.factories.session.onDeleteReview({reviewId: record.id, id: 'child-1'});
  await settleAsync();
  const confirm = button('review-delete-confirm');
  assert.equal(confirm.disabled, false);
  await confirm.listeners.get('click')();
  assert.deepEqual(actions, [
    ['delete', record.id], ['forget', {reviewId: record.id, targetId: 'child-1'}], ['reload'],
  ]);
  f.app.stop();
});

test('settings bootstrap binds each of the five tabs to its corresponding panel', () => {
  const f = makeFixture();
  const {categoryButtons, panels} = f.calls.factories.settings;
  const categories = ['appearance', 'terminal', 'notifications', 'skills', 'update'];
  assert.deepEqual(categoryButtons, categories.map(name => f.elements.get('settings-tab-' + name)));
  for (const name of categories) assert.equal(panels[name], f.elements.get('settings-panel-' + name));
});

test('usage rendering also refreshes project labels in the session list', async () => {
  const f = makeFixture();
  await f.app.start();
  let refreshes = 0;
  f.app.controllers.session.refreshUsageLabels = () => { refreshes++; };
  f.calls.factories.usage.render(f.app.state);
  assert.equal(refreshes, 1);
  f.app.stop();
});

test('startup failure rolls back subscriptions and controllers and permits a fresh attempt', async () => {
  for (const phase of ['subscribe', 'controller']) {
    let fail = true;
    const f = makeFixture({beforeSubscribe(name) {
      if (phase === 'subscribe' && name === 'term:exit' && fail) throw new Error('setup');
    }});
    const agent = f.app.controllers.agent;
    const start = agent.start;
    agent.start = () => {
      if (phase === 'controller' && fail) throw new Error('setup');
      start();
    };
    await assert.rejects(f.app.start(), /setup/);
    assert.equal(f.app.ready, null);
    assert.equal(f.windowListeners.size, 0);
    assert.equal(f.runtimeListeners.size, 0);
    assert.equal(f.elements.get('terminal').inert, false);
    fail = false;
    await f.app.start();
    assert.equal(f.calls.starts.agent, 1);
    assert.equal(f.calls.initializes.session, 1);
    f.app.stop();
  }
});

test('a failing disposer is reported once without skipping other cleanup or poisoning restart', async () => {
  const errors = [];
  const f = makeFixture({onError: e => errors.push(e.message)});
  await f.app.start();
  const settings = f.app.controllers.settings;
  const stop = settings.stop;
  settings.stop = () => { throw new Error('cleanup'); };
  f.app.stop();
  f.app.stop();
  assert.deepEqual(errors, ['cleanup']);
  assert.equal(f.calls.stops.agent, 1);
  assert.equal(f.calls.stops.session, 1);
  assert.equal(f.runtimeListeners.size, 0);
  settings.stop = stop;
  await f.app.start();
  f.app.stop();
  assert.equal(f.calls.stops.agent, 2);
});

test('native quit waits for queued settings, seals writes and acknowledges after stopping', async () => {
  const first = Promise.withResolvers();
  const trace = [];
  let close;
  const f = makeFixture({
    SetPreference: async key => { trace.push(key); if (key === 'ui-theme') await first.promise; },
    Quit: () => { close = f.runtimeListeners.get('app:prepare-exit')('window', 'close-1'); },
    EventsEmit: name => trace.push([name, f.runtimeListeners.size]),
  });
  await f.app.start();
  const storage = f.calls.factories.settings.storage;
  storage.setItem('ui-theme', 'dark');
  storage.setItem('term-theme', 'nord');
  f.elements.get('btn-window-close').click();
  storage.setItem('sidebar-width', '240');
  await settleAsync();
  assert.deepEqual(trace, ['ui-theme']);
  first.resolve();
  await close;
  assert.deepEqual(trace, ['ui-theme', 'term-theme', ['app:exit-ready:close-1', 0]]);
});

test('update preparation flushes preferences and resumes writes on failure without stopping controllers', async () => {
  const trace = [];
  const f = makeFixture({SetPreference: async key => trace.push(key), EventsEmit: name => trace.push(name)});
  await f.app.start();
  const storage = f.calls.factories.settings.storage;
  storage.setItem('ui-theme', 'light');
  await f.runtimeListeners.get('app:prepare-exit')('update', 'update-1');
  storage.setItem('sidebar-width', '280');
  f.runtimeListeners.get('update:state')('更新失败');
  storage.setItem('sidebar-width', '290');
  await storage.flush();
  assert.deepEqual(trace, ['ui-theme', 'app:exit-ready:update-1', 'sidebar-width']);
  assert.equal(f.calls.stops.session, 0);
  f.app.stop();
});
