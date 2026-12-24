// Each page gets its own Wails bindings, history and pending calls.
const dir = 'C:/example/repository';
window.rows = [
  {id: 's1', dir, name: '前端审查与验证 · 一个足够长的中文会话标题用于检查发送栏的布局', provider: 'claude'},
  {id: 'codex:01900000-0000-7000-8000-000000000022', dir, name: 'Second', provider: 'codex'},
];
if (location.search === '?large') {
  window.rows = Array.from({length: 260}, (_, i) => ({
    id: 'r' + i, dir: i < 180 ? dir : dir + '-other', provider: 'claude',
    name: 'result ' + i + (i % 2 ? '' : ' 标题'.repeat(30)),
  }));
}
const hidden = new Set();
const restoring = location.search === '?restore';
if (restoring) {
  for (const id of ['s3', 's4']) rows.push({id, dir, name: id, provider: 'claude'});
}
const historyFor = (ids, archived = false) => ({
  sessions: rows.filter(row => ids.includes(row.provider) && hidden.has(row.id) === archived),
  succeededProviders: ids,
  warnings: [],
});

window.calls = [];
window.events = {};
window.runtime = new Proxy({
  EventsOn(name, handler) {
    events[name] = handler;
    return () => delete events[name];
  },
}, {get: (target, name) => target[name] || (async (...args) => {
  calls.push([name, ...args]);
  return false;
})});

window.methods = {
  ListAgentProviders: () => [
    {id: 'claude', name: 'Claude', hasRename: true, hasUsage: true, hasProjectUsage: true},
    {id: 'codex', name: 'Codex', fileSendMode: 'rpc'},
  ],
  GetVersion: () => 'v2.1.1-wails',
  LoadPreferences: () => restoring ? {'terminal-layout-mode': 'grid-2x2'} : {},
  GetShell: () => 'cmd',
  ShellInstalled: () => true,
  ListProjects: () => location.search === '?large' ? [dir, dir + '-other'] : [dir],
  ListProjectFavorites: () => [],
  GetAgents: () => [],
  GetOpenSessionRefs: () => restoring ? rows.map(({id, provider}) => ({id, provider})) : [],
  ListSessionsForProviders: ids => historyFor(ids),
  RefreshSessionsForProviders: ids => historyFor(ids),
  ListHiddenSessionsForProviders: ids => historyFor(ids, true),
  DeleteSession: id => { hidden.add(id); },
  UnhideSession: id => { hidden.delete(id); },
  StartSession: id => id,
  LoadReviewState: () => ({
    rules: [],
    sessions: location.search === '?review' ? [{
      id: 'review-1', dir, provider: 'codex', parentId: 's1', parentName: rows[0].name, childId: rows[1].id,
    }] : [],
  }),
  ListReviewModels: () => [],
  StartReviewSession: request => ({...request, id: 'review-1', runtimeToken: 'new-claude-review'}),
  GetAccountQuota: () => ({}),
  GetUsageSummary: () => ({}),
  GetReviewSkillState: () => ({targets: []}),
  GetNotificationConfig: () => ({timeoutSeconds: 10, args: [], events: []}),
  GetNotificationStatus: () => ({}),
  CheckForUpdate: () => ({}),
  GetGitStatus: () => ({
    isRepo: true, repoRoot: dir, branch: 'main', headShort: 'abc123', totalCount: 2,
    changes: ['app.go', 'main.go'].map(path => ({path, status: 'modified', additions: 1, deletions: 1})),
  }),
  GetGitFileDiff: (_, path) => ({
    repoRoot: dir, path, status: 'modified', baseLabel: 'abc123 ' + path, currentLabel: '当前版本',
    fullFile: true, oldLines: ['package main', 'func old() {}', '// end'],
    newLines: ['package main', 'func updated() {}', '// end'],
    hunks: [{oldStart: 2, oldCount: 1, newStart: 2, newCount: 1}], additions: 1, deletions: 1,
  }),
  SaveGitDiffNote: () => ({path: dir + '/note.md', hash: 'test-hash'}),
  PrepareFileInstruction: () => ({id: 'delivery-1'}),
  SendFileInstruction: () => ({stage: 'accepted'}),
};
window.go = {app: {App: new Proxy(methods, {
  get: (target, name) => async (...args) => {
    calls.push([name, ...args]);
    return target[name]?.(...args);
  },
})}};
