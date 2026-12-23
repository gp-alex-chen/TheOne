import test from 'node:test';
import assert from 'node:assert/strict';
import { createSkillSettings } from '../src/skills/settings.js';

class FakeClassList {
  constructor() { this.values = new Set(); }
  add(...names) { names.forEach(n => this.values.add(n)); }
  remove(...names) { names.forEach(n => this.values.delete(n)); }
  contains(name) { return this.values.has(name); }
}

class FakeNode {
  constructor(tag, className, text) {
    this.tagName = tag;
    this.className = className || '';
    this.textContent = text || '';
    this.children = [];
    this.dataset = {};
    this.attributes = new Map();
    this.listeners = new Map();
    this.classList = new FakeClassList();
    this.hidden = false;
    this.disabled = false;
    this.title = '';
  }
  append(...nodes) { nodes.forEach(n => this.appendChild(n)); }
  appendChild(node) { this.children.push(node); return node; }
  set innerHTML(value) { if (value === '') this.children = []; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) || null; }
  addEventListener(name, fn) { this.listeners.set(name, fn); }
  click() { return this.listeners.get('click')?.(); }
}

function findNode(root, predicate) {
  if (predicate(root)) return root;
  for (const child of root.children || []) {
    const hit = findNode(child, predicate);
    if (hit) return hit;
  }
  return null;
}

function baseState(overrides = {}) {
  return {
    skillName: 'theone-review',
    sourceUrl: 'https://github.com/gp-alex-chen/TheOne/blob/main/.agents/skills/theone-review/SKILL.md',
    rawUrl: 'https://raw.githubusercontent.com/gp-alex-chen/TheOne/main/.agents/skills/theone-review/SKILL.md',
    remoteFetched: false,
    remoteContent: '',
    remoteSha256: '',
    targets: [
      { provider: 'antigravity', name: 'Antigravity', path: 'C:\\Users\\u\\.gemini\\config\\skills\\theone-review\\SKILL.md', installed: false },
      { provider: 'claude', name: 'Claude Code', path: 'C:\\Users\\u\\.claude\\skills\\theone-review\\SKILL.md', installed: true, sha256: 'oldhash' },
      { provider: 'codex', name: 'Codex', path: 'C:\\Users\\u\\.codex\\skills\\theone-review\\SKILL.md', installed: false },
    ],
    ...overrides,
  };
}

function fixture(overrides = {}) {
  const root = new FakeNode('section');
  const calls = [];
  const statuses = [];
  const copied = [];
  let current = baseState();
  const sampleBody = '---\nname: theone-review\n---\n# 审核说明\n<script>alert(1)</script>\n';
  const sampleHash = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';

  const backend = {
    GetReviewSkillState: async () => {
      calls.push(['get']);
      return structuredClone(current);
    },
    FetchReviewSkillFromGitHub: async () => {
      calls.push(['fetch']);
      current = {
        ...current,
        remoteFetched: true,
        remoteContent: sampleBody,
        remoteSha256: sampleHash,
        targets: current.targets.map(t => ({ ...t, matchesRemote: t.installed && t.sha256 === sampleHash })),
      };
      return structuredClone(current);
    },
    InstallReviewSkill: async (provider, remoteHash, localHash) => {
      calls.push(['install', provider, remoteHash, localHash]);
      current = {
        ...current,
        targets: current.targets.map(t => t.provider === provider
          ? { ...t, installed: true, conflict: false, error: '', sha256: remoteHash, matchesRemote: true }
          : t),
      };
      return structuredClone(current);
    },
    UninstallReviewSkill: async (provider, localHash) => {
      calls.push(['uninstall', provider, localHash]);
      current = {
        ...current,
        targets: current.targets.map(t => t.provider === provider
          ? { ...t, installed: false, sha256: '', matchesRemote: false }
          : t),
      };
      return structuredClone(current);
    },
    ...overrides,
  };

  const view = createSkillSettings({
    backend,
    el: (tag, cls, text) => new FakeNode(tag, cls, text),
    setStatus: (...args) => statuses.push(args),
    writeClipboard: async text => { copied.push(text); },
  });

  return {
    root,
    calls,
    statuses,
    copied,
    view,
    sampleBody,
    sampleHash,
    action: name => findNode(root, n => n.dataset.skillAction === name),
    field: name => findNode(root, n => n.dataset.skillField === name),
    installBtn: p => findNode(root, n => n.dataset.skillInstall === p),
    uninstallBtn: p => findNode(root, n => n.dataset.skillUninstall === p),
    confirmBox: p => findNode(root, n => n.dataset.skillConfirm === p),
    confirmUninstallBtn: p => findNode(root, n => n.dataset.skillUninstallConfirm === p),
    cancelUninstallBtn: p => findNode(root, n => n.dataset.skillUninstallCancel === p),
    badge: p => findNode(root, n => n.dataset.skillStatus === p),
    link: () => findNode(root, n => n.tagName === 'a'),
  };
}

test('skill settings inspects local state without hitting GitHub and passes both remote and local baseline hashes', async () => {
  const f = fixture();
  await f.view.mount(f.root);

  assert.deepEqual(f.calls, [['get']]);
  assert.equal(f.action('fetch').disabled, false);
  assert.equal(f.action('copy').hidden, true);
  assert.equal(f.installBtn('antigravity').disabled, true);
  assert.equal(f.installBtn('claude').disabled, true);
  assert.equal(f.badge('antigravity').textContent, '未安装');
  assert.equal(f.badge('claude').textContent, '已安装');
  assert.ok(f.uninstallBtn('claude'));
  assert.equal(f.uninstallBtn('antigravity'), null);
  assert.equal(f.link().hidden, false);
  assert.equal(f.link().getAttribute('href'), 'https://github.com/gp-alex-chen/TheOne/blob/main/.agents/skills/theone-review/SKILL.md');

  // Clicking fetch loads full verbatim text, detects diff on claude, and unlocks hash-pinned install.
  await f.action('fetch').click();
  await Promise.resolve();
  assert.equal(f.field('preview').textContent, f.sampleBody);
  assert.equal(f.action('copy').hidden, false);
  assert.equal(f.badge('claude').textContent, '有更新');
  assert.equal(f.installBtn('antigravity').disabled, false);
  assert.equal(f.installBtn('claude').disabled, false);

  // Copy raw skill text works cleanly.
  await f.action('copy').click();
  await Promise.resolve();
  assert.deepEqual(f.copied, [f.sampleBody]);

  // Fresh install sends empty localHash; update sends exact localHash 'oldhash'.
  await f.installBtn('antigravity').click();
  await Promise.resolve();
  assert.deepEqual(f.calls.at(-1), ['install', 'antigravity', f.sampleHash, '']);
  assert.equal(f.badge('antigravity').textContent, '已是最新');
  assert.equal(f.installBtn('antigravity').disabled, true);

  await f.installBtn('claude').click();
  await Promise.resolve();
  assert.deepEqual(f.calls.at(-1), ['install', 'claude', f.sampleHash, 'oldhash']);
  assert.equal(f.badge('claude').textContent, '已是最新');

  // Clicking uninstall opens explicit confirmation showing full path and personal-file warning without deleting yet.
  const callsBeforeUninstall = f.calls.length;
  f.uninstallBtn('antigravity').click();
  assert.equal(f.calls.length, callsBeforeUninstall);
  const box = f.confirmBox('antigravity');
  assert.ok(box, 'expected explicit uninstall confirmation box');
  assert.match(box.children[0].textContent, /C:\\Users\\u\\\.gemini\\config\\skills\\theone-review\\SKILL\.md/);
  assert.match(box.children[0].textContent, /同名自建文件及个人修改/);

  // Canceling closes the confirmation without calling backend.
  f.cancelUninstallBtn('antigravity').click();
  assert.equal(f.confirmBox('antigravity'), null);
  assert.equal(f.calls.length, callsBeforeUninstall);

  // Confirming uninstall sends exact localHash and restores 未安装 state.
  f.uninstallBtn('antigravity').click();
  await f.confirmUninstallBtn('antigravity').click();
  await Promise.resolve();
  assert.deepEqual(f.calls.at(-1), ['uninstall', 'antigravity', f.sampleHash]);
  assert.equal(f.badge('antigravity').textContent, '未安装');
  assert.equal(f.installBtn('antigravity').disabled, false);
  f.view.stop();
});

test('skill settings disables fetch until initial load completes, blocks conflict rows from install or uninstall, and refreshes after failure', async () => {
  let resolveInitial;
  let refreshCount = 0;
  const f = fixture({
    GetReviewSkillState: () => {
      refreshCount += 1;
      if (refreshCount === 1) {
        return new Promise(resolve => { resolveInitial = resolve; });
      }
      return Promise.resolve(baseState({
        remoteFetched: true,
        remoteContent: '---\nname: theone-review\n---\nrefreshed\n',
        remoteSha256: 'hash-after-refresh',
        targets: [
          { provider: 'antigravity', name: 'Antigravity', path: 'C:\\ag', installed: false, conflict: true, error: '目标位置已存在同名文件' },
        ],
      }));
    },
    InstallReviewSkill: async () => { throw new Error('目标位置已出现同名文件'); },
  });

  // Before initial state resolves, fetch button is disabled so manual fetch cannot race initial read.
  const mountPromise = f.view.mount(f.root);
  assert.equal(f.action('fetch').disabled, true);
  await f.action('fetch').click();
  assert.deepEqual(f.calls, []);

  // Resolve initial state with one conflict/oversized target and one normal target.
  resolveInitial(baseState({
    sourceUrl: 'javascript:alert(1)',
    targets: [
      { provider: 'antigravity', name: 'Antigravity', path: 'C:\\ag', installed: false },
      { provider: 'claude', name: 'Claude Code', path: 'C:\\cl', installed: true, conflict: true, sha256: 'bad', error: '已存在的文件超过大小限制' },
    ],
  }));
  await mountPromise;

  assert.equal(f.action('fetch').disabled, false);
  assert.equal(f.link().hidden, true);
  assert.equal(f.badge('claude').textContent, '冲突');
  assert.equal(f.installBtn('claude').disabled, true);
  assert.equal(f.uninstallBtn('claude'), null, 'conflicted/oversized target must never expose uninstall button');

  // After fetching and encountering an install conflict, panel automatically refreshes local state.
  await f.action('fetch').click();
  await Promise.resolve();
  await f.installBtn('antigravity').click();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(refreshCount, 2);
  assert.equal(f.badge('antigravity').textContent, '冲突');
  assert.equal(f.installBtn('antigravity').disabled, true);
  f.view.stop();
});

test('closed skill settings view ignores late initial read', async () => {
  let resolveLate;
  const f = fixture({
    GetReviewSkillState: () => new Promise(resolve => { resolveLate = resolve; }),
  });
  const mounting = f.view.mount(f.root);
  f.view.stop();
  resolveLate(baseState({ remoteFetched: true, remoteContent: 'late', remoteSha256: '1234' }));
  await mounting;
  assert.equal(f.field('preview').textContent.includes('late'), false);
});
