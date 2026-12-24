import { setImmediate as settleAsync } from 'node:timers/promises';
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildChangeGroups, collectAllDirKeys, flattenGroupFiles } from '../src/gitdiff/tree.js';
import {
  buildDiffViewModel,
  buildUnifiedRows,
  computeInlineDiff,
  extractCodeAnchor,
  formatDiffNotesMarkdown,
} from '../src/gitdiff/diff-model.js';
import { createGitDiffController } from '../src/gitdiff/controller.js';
import { createPreferenceStorage } from '../src/settings/storage.js';
import { createFileInstructionController } from '../src/sessions/file-instructions.js';

function makeFakeElement(tag = 'div') {
  const node = {
    tagName: tag.toUpperCase(),
    id: '',
    className: '',
    textContent: '',
    value: '',
    title: '',
    type: '',
    hidden: false,
    disabled: false,
    dataset: {},
    style: {
      props: new Map(),
      setProperty(k, v) { this.props.set(k, v); },
    },
    attributes: new Map(),
    children: [],
    parentNode: null,
    listeners: new Map(),
    classList: {
      set: new Set(),
      add(...names) { names.forEach((n) => this.set.add(n)); },
      remove(...names) { names.forEach((n) => this.set.delete(n)); },
      toggle(name, force) {
        const next = force === undefined ? !this.set.has(name) : Boolean(force);
        if (next) this.set.add(name);
        else this.set.delete(name);
        return next;
      },
      contains(name) { return this.set.has(name); },
    },
    append(...items) { items.forEach((item) => this.appendChild(item)); },
    appendChild(child) {
      if (child && typeof child === 'object') child.parentNode = this;
      this.children.push(child);
      return child;
    },
    replaceChildren(...items) {
      this.children = [];
      this.append(...items);
    },
    addEventListener(name, fn) {
      if (!this.listeners.has(name)) this.listeners.set(name, new Set());
      this.listeners.get(name).add(fn);
    },
    removeEventListener(name, fn) {
      this.listeners.get(name)?.delete(fn);
    },
    dispatch(name, event = {}) {
      for (const fn of [...(this.listeners.get(name) || [])]) fn(event);
    },
    setAttribute(k, v) { this.attributes.set(k, String(v)); },
    getAttribute(k) { return this.attributes.get(k); },
    focus() {},
    setSelectionRange() {},
    scrollIntoView() {},
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
    querySelectorAll(selector) {
      const parts = String(selector).trim().split(/\s+/);
      const matchSingle = (el, sel) => {
        if (!el || typeof el !== 'object' || el.nodeType === 3) return false;
        if (sel.startsWith('#')) return el.id === sel.slice(1);
        if (sel.startsWith('.')) {
          const classes = sel.slice(1).split('.');
          const actual = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
          for (const c of el.classList?.set || []) actual.add(c);
          return classes.every((c) => actual.has(c));
        }
        if (sel.startsWith('[')) {
          const m = sel.match(/^\[data-([\w-]+)="([^"]+)"\]$/);
          if (!m) return false;
          const camel = m[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          return el.dataset?.[camel] === m[2];
        }
        return String(el.tagName || '').toLowerCase() === sel.toLowerCase();
      };
      const findUnder = (rootNode, sel) => {
        const found = [];
        const walk = (curr) => {
          for (const child of curr.children || []) {
            if (matchSingle(child, sel)) found.push(child);
            if (child?.children) walk(child);
          }
        };
        walk(rootNode);
        return found;
      };
      let current = [this];
      for (const part of parts) {
        const next = [];
        const seen = new Set();
        for (const candidate of current) {
          for (const matched of findUnder(candidate, part)) {
            if (!seen.has(matched)) {
              seen.add(matched);
              next.push(matched);
            }
          }
        }
        current = next;
      }
      return current;
    },
  };
  return node;
}

function makeFakeDoc() {
  const listeners = new Map();
  return {
    createElement: (tag) => makeFakeElement(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    addEventListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
    },
    removeEventListener(name, fn) {
      listeners.get(name)?.delete(fn);
    },
    dispatch(name, event = {}) {
      for (const fn of [...(listeners.get(name) || [])]) fn(event);
    },
  };
}

test('tree builder groups tracked/untracked files, counts directories, and compacts single chains', () => {
  const changes = [
    { path: 'README.md', status: 'modified', additions: 1, deletions: 1 },
    { path: 'internal/app/update.go', status: 'modified', additions: 4, deletions: 2 },
    { path: 'internal/updater/updater.go', status: 'modified', additions: 5, deletions: 1 },
    { path: 'internal/updater/updater_test.go', status: 'modified', additions: 10, deletions: 0 },
    { path: 'a/b/c/draft.txt', status: 'untracked', untracked: true },
  ];

  const groups = buildChangeGroups(changes, { groupByDir: true, showUntracked: true });
  assert.equal(groups.length, 2);
  assert.equal(groups[0].title, '更改');
  assert.equal(groups[0].count, 4);
  assert.equal(groups[0].nodes[0].type, 'dir');
  assert.equal(groups[0].nodes[0].name, 'internal');
  assert.equal(groups[0].nodes[0].fileCount, 3);
  assert.equal(groups[0].nodes[1].type, 'file');
  assert.equal(groups[0].nodes[1].name, 'README.md');

  // Untracked chain a -> b -> c compacts cleanly to a/b/c.
  assert.equal(groups[1].title, '未跟踪的文件');
  assert.equal(groups[1].nodes[0].name, 'a/b/c');
  assert.equal(groups[1].nodes[0].fileCount, 1);

  const flattened = flattenGroupFiles(groups).map((c) => c.path);
  assert.deepEqual(flattened, [
    'internal/app/update.go',
    'internal/updater/updater_test.go',
    'internal/updater/updater.go',
    'README.md',
    'a/b/c/draft.txt',
  ]);
  assert.ok(collectAllDirKeys(groups).includes('tracked:internal'));

  const flat = buildChangeGroups(changes, { groupByDir: false, showUntracked: false });
  assert.equal(flat.length, 1);
  assert.equal(flat[0].nodes.every((n) => n.type === 'file'), true);
});

test('inline word diff highlights changed English tokens and individual Chinese characters', () => {
  const urlDiff = computeInlineDiff(
    '从 [Releases](https://github.com/gp-alex-chen/claude-session-manager/releases/latest) 下载',
    '从 [Releases](https://github.com/gp-alex-chen/TheOne/releases/latest) 下载',
  );
  const leftChanged = urlDiff.left.filter((s) => s.changed).map((s) => s.text).join('');
  const rightChanged = urlDiff.right.filter((s) => s.changed).map((s) => s.text).join('');
  assert.equal(leftChanged, 'claude-session-manager');
  assert.equal(rightChanged, 'TheOne');

  const cnDiff = computeInlineDiff('点击打开当前文件', '点击查看当前文件');
  assert.deepEqual(cnDiff.left.filter((s) => s.changed).map((s) => s.text), ['打开']);
  assert.deepEqual(cnDiff.right.filter((s) => s.changed).map((s) => s.text), ['查看']);
});

test('inline diff handles insertion, deletion and the long-line and token limits', () => {
  const same = text => ({text, changed: false});
  const changed = text => ({text, changed: true});
  const before = [same('前后')], after = [same('前'), changed('中'), same('后')];
  assert.deepEqual(computeInlineDiff('前后', '前中后'), {left: before, right: after});
  assert.deepEqual(computeInlineDiff('前中后', '前后'), {left: after, right: before});
  const long = '甲'.repeat(1200);
  assert.deepEqual(computeInlineDiff('前' + long, '前乙'), {left: [changed('前' + long)], right: [changed('前乙')]});
  const many = '甲'.repeat(259) + '中甲';
  assert.deepEqual(computeInlineDiff('前' + many + '后', '前乙中乙后'), {
    left: [same('前'), changed(many), same('后')],
    right: [same('前'), changed('乙中乙'), same('后')],
  });
});

test('diff model folds long unchanged sections, expands blocks, and derives unified rows', () => {
  const oldLines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  const newLines = [...oldLines];
  newLines[14] = 'line 15 changed'; // 1-based line 15

  const diffResult = {
    fullFile: true,
    oldLines,
    newLines,
    hunks: [{ oldStart: 15, oldCount: 1, newStart: 15, newCount: 1 }],
  };

  const folded = buildDiffViewModel(diffResult, { collapseUnchanged: true, contextLines: 3 });
  assert.equal(folded.totalHunks, 1);
  const collapsedRows = folded.rows.filter((r) => r.kind === 'collapsed');
  assert.equal(collapsedRows.length, 2);
  assert.equal(collapsedRows[0].count, 11); // lines 1..11 hidden, 12..14 shown as 3-line context
  assert.equal(collapsedRows[1].count, 12); // lines 19..30 hidden, 16..18 shown as 3-line context

  // Expanding the first collapsed block restores those 11 lines.
  const expanded = buildDiffViewModel(diffResult, {
    collapseUnchanged: true,
    contextLines: 3,
    expandedBlocks: new Set([collapsedRows[0].id]),
  });
  assert.equal(expanded.rows.filter((r) => r.kind === 'collapsed').length, 1);

  const unified = buildUnifiedRows(folded.rows);
  const delIdx = unified.findIndex((r) => r.kind === 'line' && r.changeType === 'delete');
  const addIdx = unified.findIndex((r) => r.kind === 'line' && r.changeType === 'add');
  assert.ok(delIdx >= 0 && addIdx === delIdx + 1, 'unified delete should immediately precede paired add');
});

test('markdown compiler snapshots code anchors with context and safe fences', () => {
  const diffResult = {
    fullFile: true,
    oldLines: ['a', 'b', 'c'],
    newLines: ['a', '```go', 'fmt.Println("hi")', '```', 'z'],
    hunks: [],
  };
  const snippet = extractCodeAnchor(diffResult, { side: 'right', startLine: 2, endLine: 4, context: 1 });
  assert.match(snippet, /> 2: ```go/);
  assert.match(snippet, /  1: a/);

  const md = formatDiffNotesMarkdown({
    repoRoot: 'D:\\repo',
    branch: 'main',
    headShort: 'cd2a7082',
    generalInstruction: '改完跑测试',
    annotations: [{
      path: 'README.md',
      side: 'right',
      startLine: 2,
      endLine: 4,
      note: '把示例改成 Go 1.25',
      snippet,
    }],
    now: new Date(2026, 11, 18, 12, 0, 0),
  });
  assert.match(md, /# Diff 修改标注/);
  assert.match(md, /`HEAD \(cd2a7082\)` · 分支 `main`/);
  assert.match(md, /````\n[\s\S]*```go[\s\S]*````/, 'must elevate fence length when snippet contains triple backticks');
  assert.match(md, /把示例改成 Go 1\.25/);
});

test('controller manages annotations in memory and dispatches across Codex RPC, AG guarded, and Claude copy', async () => {
  const makeHarness = (provider, token, sessionId) => {
    const doc = makeFakeDoc();
    const root = makeFakeElement('section');
    root.hidden = true;
    const terminalRoot = makeFakeElement('div');
    const toolbarButton = makeFakeElement('button');
    const toolbarBadge = makeFakeElement('span');
    const statuses = [];
    const focusedTokens = [];
    const clipboard = [];
    const savedNotes = [];
    const preparedCalls = [];
    const sentCalls = [];
    const openedFileInstructions = [];

    const state = {
      activeToken: token,
      terminals: new Map([[token, { dir: 'D:\\repo', provider, name: '主会话', exited: false }]]),
      newToReal: new Map(),
      realToNew: new Map(),
      sessionDirs: new Map([[sessionId, 'D:\\repo']]),
      sessionProviders: new Map([[sessionId, provider]]),
      sessionNames: new Map([[sessionId, '主会话']]),
      agentProviders: new Map([
        ['codex', { id: 'codex', name: 'Codex', fileSendMode: 'rpc' }],
        ['antigravity', { id: 'antigravity', name: 'Antigravity', fileSendMode: 'terminal_guarded' }],
        ['claude', { id: 'claude', name: 'Claude', fileSendMode: 'manual' }],
      ]),
    };

    const backend = {
      GetGitStatus: async () => ({
        isRepo: true,
        repoRoot: 'D:\\repo',
        branch: 'main',
        headShort: 'abc1234',
        totalCount: 1,
        changes: [{ path: 'app.go', status: 'modified', additions: 1, deletions: 1 }],
      }),
      GetGitFileDiff: async () => ({
        repoRoot: 'D:\\repo',
        path: 'app.go',
        status: 'modified',
        baseLabel: 'abc1234 app.go',
        currentLabel: '当前版本',
        fullFile: true,
        oldLines: ['package main', 'func old() {}'],
        newLines: ['package main', 'func updated() {}'],
        hunks: [{ oldStart: 2, oldCount: 1, newStart: 2, newCount: 1 }],
        additions: 1,
        deletions: 1,
      }),
      SaveGitDiffNote: async (req) => {
        savedNotes.push(req);
        return { path: 'D:\\repo\\.theone\\diff-notes\\note-1.md', hash: 'h123', size: req.body.length };
      },
      PrepareFileInstruction: async (req) => {
        preparedCalls.push(req);
        return { id: 'task-1', stage: 'prepared' };
      },
      SendFileInstruction: async (id, ready) => {
        sentCalls.push({ id, ready });
        return { id, stage: 'accepted', message: '已接收' };
      },
    };

    const controller = createGitDiffController({
      state,
      backend,
      documentRef: doc,
      windowRef: makeFakeDoc(),
      root,
      terminalRoot,
      toolbarButton,
      toolbarBadge,
      setStatus: (msg, kind) => statuses.push({ msg, kind }),
      writeClipboard: async (text) => clipboard.push(text),
      getActiveDir: () => 'D:\\repo',
      onFocusTerminal: (tok) => focusedTokens.push(tok),
      onCloseRestoreFocus: () => {},
      onOpenFileInstruction: async (session, preset) => openedFileInstructions.push({ session, preset }),
    });
    controller.initialize();
    controller.start();
    return {
      doc, root, terminalRoot, controller, statuses, focusedTokens, clipboard,
      savedNotes, preparedCalls, sentCalls, openedFileInstructions,
    };
  };

  // 1. Codex RPC direct send clears draft and closes Diff.
  const codex = makeHarness('codex', 'codex:1', 'codex:1');
  await codex.controller.open('D:\\repo');
  assert.equal(codex.controller.isOpen(), true);
  assert.equal(codex.terminalRoot.hidden, true);

  // Add annotation via "+ 标注文件" button.
  const annotateFileBtn = codex.root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent.includes('标注文件'));
  annotateFileBtn.dispatch('click');
  const textarea = codex.root.querySelector('textarea');
  assert.ok(textarea, 'inline composer should open');
  textarea.value = '把 updated 改名为 handleUpdate';
  const saveBtn = codex.root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent === '保存标注');
  saveBtn.dispatch('click');

  // Escape when composer is closed closes Diff; re-open retains in-memory draft!
  codex.doc.dispatch('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(codex.controller.isOpen(), false);
  await codex.controller.open('D:\\repo');
  assert.equal(codex.root.querySelectorAll('.gitdiff-note-card').length, 1);

  const sendBtn = codex.root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent.includes('发给 Codex'));
  assert.ok(sendBtn, 'dispatch button should target Codex');
  sendBtn.dispatch('click');
  await settleAsync();

  assert.equal(codex.savedNotes.length, 1);
  assert.match(codex.savedNotes[0].body, /把 updated 改名为 handleUpdate/);
  assert.equal(codex.preparedCalls.length, 1);
  assert.equal(codex.preparedCalls[0].expectedHash, 'h123');
  assert.equal(codex.sentCalls.length, 1);
  assert.equal(codex.controller.isOpen(), false);
  assert.deepEqual(codex.focusedTokens, ['codex:1']);

  // Re-opening after successful send must have empty annotations (no lingering history).
  await codex.controller.open('D:\\repo');
  assert.equal(codex.root.querySelectorAll('.gitdiff-note-card').length, 0);
  codex.controller.stop();

  // 2. Antigravity guarded send reveals terminal and clears draft ONLY when onSent fires.
  const ag = makeHarness('antigravity', 'antigravity:1', 'antigravity:1');
  await ag.controller.open('D:\\repo');
  ag.root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent.includes('标注文件')).dispatch('click');
  ag.root.querySelector('textarea').value = '补一个边界检查';
  ag.root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent === '保存标注').dispatch('click');
  ag.root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent.includes('发给 Antigravity')).dispatch('click');
  await settleAsync();

  assert.equal(ag.openedFileInstructions.length, 1);
  assert.equal(ag.openedFileInstructions[0].preset.lockFile, true, 'AG file-instruction dialog must lock Diff note file');
  assert.equal(ag.controller.isOpen(), false, 'diff should close so user can inspect AG terminal before confirming');
  // Before user confirms AG send, draft is still preserved if they re-open Diff.
  await ag.controller.open('D:\\repo');
  assert.equal(ag.root.querySelectorAll('.gitdiff-note-card').length, 1);
  // Mismatched file path/hash must NOT clear the Diff draft.
  ag.openedFileInstructions[0].preset.onSent({ result: { stage: 'accepted' }, file: { path: 'D:\\repo\\other.md', hash: 'other' } });
  await ag.controller.open('D:\\repo');
  assert.equal(ag.root.querySelectorAll('.gitdiff-note-card').length, 1);
  // Once AG modal confirms the exact saved note file, draft is cleared.
  ag.openedFileInstructions[0].preset.onSent({
    result: { stage: 'submitted' },
    file: { path: 'D:\\repo\\.theone\\diff-notes\\note-1.md', hash: 'h123' },
  });
  await ag.controller.open('D:\\repo');
  assert.equal(ag.root.querySelectorAll('.gitdiff-note-card').length, 0);
  ag.controller.stop();

  // 3. Claude manual copy writes note file, copies short instruction, clears draft and closes Diff.
  const claude = makeHarness('claude', 'claude-1', 'claude-1');
  await claude.controller.open('D:\\repo');
  claude.root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent.includes('标注文件')).dispatch('click');
  claude.root.querySelector('textarea').value = '请顺手补个注释';
  claude.root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent === '保存标注').dispatch('click');
  claude.root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent.includes('复制指令给 Claude')).dispatch('click');
  await settleAsync();

  assert.equal(claude.clipboard.length, 1);
  assert.match(claude.clipboard[0], /D:\\repo\\\.theone\\diff-notes\\note-1\.md/);
  assert.equal(claude.controller.isOpen(), false);
  claude.controller.stop();
});

test('toggling tree folders and expanding diff folds preserve scroll positions, and hunk navigation advances across files without wrapping', async () => {
  const doc = makeFakeDoc();
  const root = makeFakeElement('section');
  root.hidden = true;
  const terminalRoot = makeFakeElement('div');
  const toolbarButton = makeFakeElement('button');
  const toolbarBadge = makeFakeElement('span');

  const diffs = {
    'dirA/first.go': {
      repoRoot: 'D:\\repo',
      path: 'dirA/first.go',
      status: 'modified',
      baseLabel: 'abc dirA/first.go',
      currentLabel: '当前版本',
      fullFile: true,
      oldLines: Array.from({ length: 30 }, (_, i) => `a-line-${i + 1}`),
      newLines: Array.from({ length: 30 }, (_, i) => (i === 1 || i === 24 ? `a-changed-${i + 1}` : `a-line-${i + 1}`)),
      hunks: [
        { oldStart: 2, oldCount: 1, newStart: 2, newCount: 1 },
        { oldStart: 25, oldCount: 1, newStart: 25, newCount: 1 },
      ],
      additions: 2,
      deletions: 2,
    },
    'dirB/second.go': {
      repoRoot: 'D:\\repo',
      path: 'dirB/second.go',
      status: 'modified',
      baseLabel: 'abc dirB/second.go',
      currentLabel: '当前版本',
      fullFile: true,
      oldLines: ['b1', 'b2'],
      newLines: ['b1', 'b2-changed'],
      hunks: [{ oldStart: 2, oldCount: 1, newStart: 2, newCount: 1 }],
      additions: 1,
      deletions: 1,
    },
  };

  const state = {
    activeToken: 'codex:1',
    terminals: new Map(),
    newToReal: new Map(),
    realToNew: new Map(),
    sessionDirs: new Map(),
    sessionProviders: new Map(),
    sessionNames: new Map(),
    agentProviders: new Map(),
  };

  const backend = {
    GetGitStatus: async () => ({
      isRepo: true,
      repoRoot: 'D:\\repo',
      branch: 'main',
      headShort: 'abc',
      totalCount: 2,
      changes: [
        { path: 'dirA/first.go', status: 'modified', additions: 2, deletions: 2 },
        { path: 'dirB/second.go', status: 'modified', additions: 1, deletions: 1 },
      ],
    }),
    GetGitFileDiff: async (_dir, relPath) => diffs[relPath],
  };

  const controller = createGitDiffController({
    state,
    backend,
    documentRef: doc,
    windowRef: makeFakeDoc(),
    root,
    terminalRoot,
    toolbarButton,
    toolbarBadge,
    setStatus: () => {},
    getActiveDir: () => 'D:\\repo',
  });
  controller.initialize();
  controller.start();
  await controller.open('D:\\repo');

  const tree = root.querySelector('.gitdiff-tree');
  const body = root.querySelector('.gitdiff-body');
  const hunkCounter = () => root.querySelector('.gitdiff-hunk-counter').textContent;
  const tabTitle = () => root.querySelector('.gitdiff-tab-title').textContent;
  const prevBtn = () => root.querySelectorAll('.gitdiff-icon-btn').find((b) => b.textContent === '↑');
  const nextBtn = () => root.querySelectorAll('.gitdiff-icon-btn').find((b) => b.textContent === '↓');

  // 1. Expanding/collapsing a folder in the left tree preserves both tree and diff scroll offsets.
  tree.scrollTop = 180;
  body.scrollTop = 240;
  const dirBRow = root.querySelectorAll('.gitdiff-dir-row').find((b) => b.title === 'dirB');
  dirBRow.dispatch('click'); // collapse dirB
  assert.equal(tree.scrollTop, 180, 'tree scrollTop must stay fixed on folder collapse');
  assert.equal(body.scrollTop, 240, 'diff body scrollTop must stay untouched on folder collapse');

  // Expanding a collapsed unchanged diff block preserves diff body scrollTop.
  const foldBtn = root.querySelector('.gitdiff-fold-row');
  assert.ok(foldBtn, 'expected collapsed unchanged block between hunks');
  foldBtn.dispatch('click');
  assert.equal(body.scrollTop, 240, 'diff body scrollTop must stay fixed when expanding folded lines');

  // 2. Hunk navigation advances to next file instead of wrapping back to hunk 1.
  assert.equal(tabTitle(), 'dirA/first.go');
  assert.equal(hunkCounter(), '1/2 处差异');
  assert.equal(prevBtn().disabled, true, 'first hunk of first file disables prev');
  assert.equal(nextBtn().disabled, false);

  // Move to hunk 2/2 within first file.
  nextBtn().dispatch('click');
  assert.equal(tabTitle(), 'dirA/first.go');
  assert.equal(hunkCounter(), '2/2 处差异');
  assert.equal(nextBtn().disabled, false, 'last hunk of non-last file keeps next enabled to advance file');

  // Clicking next at last hunk of first.go advances to second.go hunk 1/1 (and re-expands collapsed dirB!).
  nextBtn().dispatch('click');
  await settleAsync();
  assert.equal(tabTitle(), 'dirB/second.go');
  assert.equal(hunkCounter(), '1/1 处差异');
  assert.equal(nextBtn().disabled, true, 'last hunk of last file disables next instead of looping');
  assert.ok(root.querySelectorAll('.gitdiff-file-row').some((r) => r.dataset.path === 'dirB/second.go'), 'collapsed ancestor dirB should expand on cross-file navigation');

  // Pressing F7 again at last hunk of last file must NOT wrap around.
  doc.dispatch('keydown', { key: 'F7', preventDefault() {}, stopPropagation() {} });
  await settleAsync();
  assert.equal(tabTitle(), 'dirB/second.go');
  assert.equal(hunkCounter(), '1/1 处差异');

  // Clicking prev at first hunk of second.go jumps back to first.go's LAST hunk (2/2).
  prevBtn().dispatch('click');
  await settleAsync();
  assert.equal(tabTitle(), 'dirA/first.go');
  assert.equal(hunkCounter(), '2/2 处差异');

  controller.stop();
});

test('in-flight dispatch snapshots isolate cross-repo switching, mid-flight additions/edits, and UTF-8 Chinese overall notes', async () => {
  const doc = makeFakeDoc();
  const root = makeFakeElement('section');
  root.hidden = true;
  const terminalRoot = makeFakeElement('div');
  const statuses = [];
  const savedNotes = [];
  const preparedReqs = [];
  let resolveSend = null;

  const state = {
    activeToken: 'codex:a',
    terminals: new Map([
      ['codex:a', { dir: 'D:\\repoA', provider: 'codex', name: '会话A', exited: false }],
      ['codex:b', { dir: 'D:\\repoB', provider: 'codex', name: '会话B', exited: false }],
    ]),
    newToReal: new Map(),
    realToNew: new Map(),
    sessionDirs: new Map([['codex:a', 'D:\\repoA'], ['codex:b', 'D:\\repoB']]),
    sessionProviders: new Map([['codex:a', 'codex'], ['codex:b', 'codex']]),
    sessionNames: new Map([['codex:a', '会话A'], ['codex:b', '会话B']]),
    agentProviders: new Map([['codex', { id: 'codex', name: 'Codex', fileSendMode: 'rpc' }]]),
  };

  const backend = {
    GetGitStatus: async (dir) => ({
      isRepo: true,
      repoRoot: dir,
      branch: 'main',
      headShort: 'abc1234',
      totalCount: 1,
      changes: [{ path: 'file.go', status: 'modified', additions: 1, deletions: 1 }],
    }),
    GetGitFileDiff: async (dir, path) => ({
      repoRoot: dir,
      path,
      status: 'modified',
      baseLabel: 'abc ' + path,
      currentLabel: '当前版本',
      fullFile: true,
      oldLines: ['a', 'b'],
      newLines: ['a', 'b2'],
      hunks: [{ oldStart: 2, oldCount: 1, newStart: 2, newCount: 1 }],
      additions: 1,
      deletions: 1,
    }),
    SaveGitDiffNote: async (req) => {
      savedNotes.push(req);
      return { path: req.dir + '\\.theone\\diff-notes\\note-1.md', hash: 'h-' + savedNotes.length, size: req.body.length };
    },
    PrepareFileInstruction: async (req) => {
      preparedReqs.push(req);
      return { id: 'ft-' + preparedReqs.length, stage: 'prepared' };
    },
    SendFileInstruction: () => new Promise((resolve) => { resolveSend = resolve; }),
  };

  const controller = createGitDiffController({
    state,
    backend,
    documentRef: doc,
    windowRef: makeFakeDoc(),
    root,
    terminalRoot,
    setStatus: (msg, kind) => statuses.push({ msg, kind }),
    getActiveDir: () => 'D:\\repoA',
  });
  controller.initialize();
  controller.start();

  // Case 1: Send from Repo A with 400 Chinese chars general note, switch to Repo B and add note in B before A resolves.
  await controller.open('D:\\repoA');
  root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent.includes('标注文件')).dispatch('click');
  root.querySelector('textarea').value = 'A的第一条标注';
  root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent === '保存标注').dispatch('click');
  const generalInput = root.querySelector('.gitdiff-sendbar-input');
  const chineseOverall = '请仔细检查边界并补充测试。'.repeat(30); // ~390 Chinese chars (>1100 UTF-8 bytes)
  generalInput.value = chineseOverall;
  generalInput.dispatch('input');

  root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent.includes('发给 Codex')).dispatch('click');
  await settleAsync();

  // Verify instruction sent to PrepareFileInstruction stays well under 1024 UTF-8 bytes while Markdown holds full note.
  assert.equal(preparedReqs.length, 1);
  assert.ok(Buffer.byteLength(preparedReqs[0].instruction, 'utf8') <= 1024);
  assert.ok(savedNotes[0].body.includes(chineseOverall));

  // Switch to Repo B while A's send is still pending, add a note in Repo B.
  await controller.open('D:\\repoB');
  root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent.includes('标注文件')).dispatch('click');
  root.querySelector('textarea').value = 'B的标注绝不能被误清';
  root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent === '保存标注').dispatch('click');

  // Now resolve Repo A's send!
  resolveSend({ id: 'ft-1', stage: 'accepted' });
  await settleAsync();

  assert.equal(controller.isOpen(), true, 'Repo B view must remain open when Repo A finishes');
  assert.equal(root.querySelectorAll('.gitdiff-note-card').length, 1, 'Repo B annotation must stay intact');
  assert.match(statuses.at(-1).msg, /已发送 1 条/);

  // Reopen Repo A: its sent annotation is cleared!
  await controller.open('D:\\repoA');
  assert.equal(root.querySelectorAll('.gitdiff-note-card').length, 0);

  // Case 2: Stay in Repo A, send note #1, add note #2 while in-flight -> only #1 is removed and count reports 1.
  root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent.includes('标注文件')).dispatch('click');
  root.querySelector('textarea').value = '原第一条';
  root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent === '保存标注').dispatch('click');
  root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent.includes('发给 Codex')).dispatch('click');
  await settleAsync();

  // Add second note while first send is still in flight.
  root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent.includes('标注文件')).dispatch('click');
  root.querySelector('textarea').value = '途中新增第二条';
  root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent === '保存标注').dispatch('click');

  resolveSend({ id: 'ft-2', stage: 'accepted' });
  await settleAsync();

  assert.match(statuses.at(-1).msg, /已发送 1 条/, 'must report actual sent count (1), not mutated length (2)');
  assert.equal(controller.isOpen(), true, 'stays open because unsent note #2 remains');
  const remainingCards = root.querySelectorAll('.gitdiff-note-card');
  assert.equal(remainingCards.length, 1);
  assert.match(remainingCards[0].querySelector('.gitdiff-note-text').textContent, /途中新增第二条/);

  controller.stop();
});

test('switching to clean repo invalidates slow old diff, composer survives toggles, preferences persist, and edge states behave cleanly', async () => {
  const doc = makeFakeDoc();
  const root = makeFakeElement('section');
  root.hidden = true;
  const terminalRoot = makeFakeElement('div');
  const savedPrefs = { 'gitdiff-view-mode': 'unified', 'gitdiff-soft-wrap': 'false' };
  const prefWrites = [];
  const prefStorage = createPreferenceStorage({
    backend: {
      LoadPreferences: async () => ({ ...savedPrefs }),
      SetPreference: async (k, v) => { prefWrites.push([k, v]); savedPrefs[k] = v; },
    },
  });
  await prefStorage.initialize();

  let releaseSlowA = null;
  let statusMode = 'repoA';
  const state = {
    activeToken: 'codex:1',
    terminals: new Map([
      ['codex:1', { dir: 'D:\\repoA', provider: 'codex', name: '会话1', exited: false }],
      ['codex:2', { dir: 'D:\\repoA', provider: 'codex', name: '会话2', exited: false }],
    ]),
    newToReal: new Map(),
    realToNew: new Map(),
    sessionDirs: new Map([['codex:1', 'D:\\repoA'], ['codex:2', 'D:\\repoA']]),
    sessionProviders: new Map([['codex:1', 'codex'], ['codex:2', 'codex']]),
    sessionNames: new Map([['codex:1', '会话1'], ['codex:2', '会话2']]),
    agentProviders: new Map([['codex', { id: 'codex', name: 'Codex', fileSendMode: 'rpc' }]]),
  };

  const backend = {
    GetGitStatus: async (dir) => {
      if (dir === 'D:\\repoClean') {
        return { isRepo: true, repoRoot: dir, branch: 'clean-branch', headShort: '111', totalCount: 0, changes: [] };
      }
      if (statusMode === 'untrackedOnly') {
        return {
          isRepo: true, repoRoot: dir, branch: 'main', headShort: '222', totalCount: 1,
          changes: [{ path: 'draft.md', status: 'untracked', untracked: true }],
        };
      }
      return {
        isRepo: true,
        repoRoot: dir,
        branch: 'main',
        headShort: 'aaa',
        totalCount: 2,
        changes: [
          { path: 'big.txt', status: 'modified', additions: 1, deletions: 1 },
          { path: 'slow.ts', status: 'modified', additions: 1, deletions: 1 },
        ],
      };
    },
    GetGitFileDiff: async (dir, path) => {
      if (path === 'slow.ts') {
        return new Promise((resolve) => {
          releaseSlowA = () => resolve({
            repoRoot: dir, path: 'slow.ts', status: 'modified',
            baseLabel: 'aaa slow.ts', currentLabel: '当前版本',
            fullFile: true, oldLines: ['old'], newLines: ['new'],
            hunks: [{ oldStart: 1, oldCount: 1, newStart: 1, newCount: 1 }],
            additions: 1, deletions: 1,
          });
        });
      }
      if (path === 'big.txt') {
        return {
          repoRoot: dir, path: 'big.txt', status: 'modified',
          baseLabel: 'aaa big.txt', currentLabel: '当前版本',
          fullFile: false, hunks: [], tooLarge: true, notice: '文件过大',
        };
      }
      return {
        repoRoot: dir, path, status: 'untracked',
        baseLabel: '新文件', currentLabel: '当前版本',
        fullFile: true, oldLines: [], newLines: ['hello'],
        hunks: [{ oldStart: 0, oldCount: 0, newStart: 1, newCount: 1 }],
        additions: 1, deletions: 0,
      };
    },
  };

  const controller = createGitDiffController({
    state,
    backend,
    storage: prefStorage,
    documentRef: doc,
    windowRef: makeFakeDoc(),
    root,
    terminalRoot,
    setStatus: () => {},
    getActiveDir: () => 'D:\\repoA',
  });
  controller.initialize();
  controller.start();
  await controller.open('D:\\repoA');

  // 1. Persisted preferences restored from real createPreferenceStorage & new changes write through.
  assert.equal(root.querySelector('.gitdiff-segmented').children[1].classList.contains('is-on'), true, 'restored unified mode');
  root.querySelector('.gitdiff-segmented').children[0].dispatch('click'); // switch back to side-by-side
  await prefStorage.flush();
  assert.deepEqual(prefWrites, [['gitdiff-view-mode', 'side-by-side']]);

  // 2. P3-2: tooLarge file allows file-level annotation composer AND composer text survives view toggle (#10).
  root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent.includes('标注文件')).dispatch('click');
  const ta = root.querySelector('.gitdiff-composer textarea');
  assert.ok(ta, 'tooLarge file must render inline composer for file-level note');
  ta.value = '正在输入的半截意见';
  ta.dispatch('input');
  root.querySelector('.gitdiff-segmented').children[1].dispatch('click'); // toggle unified
  assert.equal(root.querySelector('.gitdiff-composer textarea').value, '正在输入的半截意见', 'composer text preserved across mode switch');
  root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent === '保存标注').dispatch('click');
  assert.equal(root.querySelectorAll('.gitdiff-note-card').length, 1);

  // 3. Boundary #1: selected session #2 exits -> never silently falls back to session #1.
  const targetSelect = root.querySelector('.gitdiff-sendbar-target');
  targetSelect.value = 'codex:2';
  targetSelect.dispatch('change');
  state.terminals.get('codex:2').exited = true;
  controller.onContextChanged();
  const dispatchBtn = root.querySelector('.gitdiff-sendbar .gitdiff-action-btn.primary');
  assert.equal(dispatchBtn.disabled, true, 'must disable dispatch when selected target session closed');
  assert.match(dispatchBtn.textContent, /目标已关闭/);

  // 4. Finding #6: slow diff in Repo A must not overwrite clean Repo B.
  root.querySelectorAll('.gitdiff-file-row').find((b) => b.dataset.path === 'slow.ts').dispatch('click');
  await controller.open('D:\\repoClean');
  releaseSlowA();
  await settleAsync();
  assert.equal(root.querySelector('.gitdiff-tab-title').textContent, 'repoClean', 'late slow.ts must not pollute clean repo');
  assert.doesNotMatch(root.querySelector('.gitdiff-body').textContent, /正在加载/);

  // 5. P3-1: hiding untracked in an untracked-only repo distinguishes filter-empty from clean repo and clears right pane.
  statusMode = 'untrackedOnly';
  await controller.open('D:\\repoA');
  assert.equal(root.querySelector('.gitdiff-tab-title').textContent, 'draft.md');
  const untrackedBtn = root.querySelectorAll('.gitdiff-icon-btn').find((b) => b.textContent === '?');
  untrackedBtn.dispatch('click');
  assert.match(root.querySelector('.gitdiff-tree-empty').textContent, /已隐藏全部未跟踪文件/);
  assert.equal(root.querySelector('.gitdiff-tab-title').textContent, 'repoA');

  controller.stop();
});

test('file instruction dialog locks file choice when opened with lockFile for Diff notes', async () => {
  const doc = makeFakeDoc();
  doc.body = makeFakeElement('body');
  const workspaceRoot = makeFakeElement('div');
  let chooseCalls = 0;
  let sentPayload = null;
  const ctrl = createFileInstructionController({
    state: { agentProviders: new Map([['antigravity', { id: 'antigravity', name: 'Antigravity', shortName: 'AG', fileSendMode: 'terminal_guarded' }]]) },
    backend: {
      ChooseInstructionFile: async () => { chooseCalls++; return { path: 'D:\\other.md', hash: 'bad', size: 5 }; },
      ListFileInstructions: async () => [],
      PrepareFileInstruction: async () => ({ id: 't-1', stage: 'prepared' }),
      SendFileInstruction: async () => ({ id: 't-1', stage: 'submitted', message: '已写入' }),
    },
    documentRef: doc,
    el: (tag, cls, text) => {
      const n = makeFakeElement(tag);
      if (cls) n.className = cls;
      if (text !== undefined) n.textContent = text;
      return n;
    },
    workspaceRoot,
    setStatus: () => {},
  });

  await ctrl.open(
    { id: 'antigravity:1', name: 'AG', provider: 'antigravity' },
    {
      file: { path: 'D:\\repo\\.theone\\diff-notes\\note-1.md', hash: 'good-hash', size: 10 },
      lockFile: true,
      instruction: '按标注修改',
      onSent: (info) => { sentPayload = info; },
    },
  );
  const chooseBtn = doc.body.querySelectorAll('button').find((b) => b.id === 'file-instruction-choose');
  assert.equal(chooseBtn.hidden, true);
  assert.equal(chooseBtn.disabled, true);
  chooseBtn.dispatch('click');
  assert.equal(chooseCalls, 0);

  const sendBtn = doc.body.querySelectorAll('button').find((b) => b.id === 'file-instruction-send');
  sendBtn.dispatch('click');
  await settleAsync();
  assert.deepEqual(sentPayload?.file, { path: 'D:\\repo\\.theone\\diff-notes\\note-1.md', hash: 'good-hash' });
  ctrl.stop();
});

test('R1/R2/R6: unsaved composer input survives receipts, late AG save does not hijack switched repo, and default target follows active session', async () => {
  const doc = makeFakeDoc();
  const root = makeFakeElement('section');
  root.hidden = true;
  const terminalRoot = makeFakeElement('div');
  const statuses = [];
  const savedNotes = [];
  const preparedReqs = [];
  const agModalCalls = [];
  const focusedTokens = [];
  let saveGate = null;
  let sendGate = null;
  let copyGate = null;

  const state = {
    activeToken: 'codex:first',
    terminals: new Map([
      ['codex:first', { dir: 'D:\\repoA', provider: 'codex', name: '第一会话', exited: false }],
      ['codex:second', { dir: 'D:\\repoA', provider: 'codex', name: '第二会话', exited: false }],
      ['ag:a', { dir: 'D:\\repoA', provider: 'antigravity', name: 'AG会话A', exited: false }],
      ['claude:a', { dir: 'D:\\repoA', provider: 'claude', name: 'Claude会话A', exited: false }],
      ['codex:b', { dir: 'D:\\repoB', provider: 'codex', name: '仓库B会话', exited: false }],
    ]),
    newToReal: new Map(),
    realToNew: new Map(),
    sessionDirs: new Map([
      ['codex:first', 'D:\\repoA'],
      ['codex:second', 'D:\\repoA'],
      ['ag:a', 'D:\\repoA'],
      ['claude:a', 'D:\\repoA'],
      ['codex:b', 'D:\\repoB'],
    ]),
    sessionProviders: new Map([
      ['codex:first', 'codex'],
      ['codex:second', 'codex'],
      ['ag:a', 'antigravity'],
      ['claude:a', 'claude'],
      ['codex:b', 'codex'],
    ]),
    sessionNames: new Map([
      ['codex:first', '第一会话'],
      ['codex:second', '第二会话'],
      ['ag:a', 'AG会话A'],
      ['claude:a', 'Claude会话A'],
      ['codex:b', '仓库B会话'],
    ]),
    agentProviders: new Map([
      ['codex', { id: 'codex', name: 'Codex', fileSendMode: 'rpc' }],
      ['antigravity', { id: 'antigravity', name: 'Antigravity', fileSendMode: 'terminal_guarded' }],
      ['claude', { id: 'claude', name: 'Claude', fileSendMode: 'manual' }],
    ]),
  };

  const backend = {
    GetGitStatus: async (dir) => ({
      isRepo: true,
      repoRoot: dir,
      branch: 'main',
      headShort: 'abc1234',
      totalCount: 1,
      changes: [{ path: 'main.go', status: 'modified', additions: 1, deletions: 1 }],
    }),
    GetGitFileDiff: async (dir, path) => ({
      repoRoot: dir,
      path,
      status: 'modified',
      baseLabel: 'abc1234 ' + path,
      currentLabel: '当前版本',
      fullFile: true,
      oldLines: ['a', 'b'],
      newLines: ['a', 'b2'],
      hunks: [{ oldStart: 2, oldCount: 1, newStart: 2, newCount: 1 }],
      additions: 1,
      deletions: 1,
    }),
    SaveGitDiffNote: async (req) => {
      savedNotes.push(req);
      if (saveGate) {
        const g = saveGate;
        saveGate = null;
        await g.promise;
      }
      return { path: req.dir + '\\.theone\\diff-notes\\note-x.md', hash: 'hx-' + savedNotes.length, size: req.body.length };
    },
    PrepareFileInstruction: async (req) => {
      preparedReqs.push(req);
      return { id: 'ft-' + preparedReqs.length, stage: 'prepared' };
    },
    SendFileInstruction: async (id) => {
      if (sendGate) {
        const g = sendGate;
        sendGate = null;
        return g.promise;
      }
      return { id, stage: 'accepted' };
    },
  };

  const controller = createGitDiffController({
    state,
    backend,
    documentRef: doc,
    windowRef: makeFakeDoc(),
    root,
    terminalRoot,
    setStatus: (msg, kind) => statuses.push({ msg, kind }),
    writeClipboard: async () => {
      if (copyGate) {
        const g = copyGate;
        copyGate = null;
        await g.promise;
      }
      return true;
    },
    getActiveDir: () => 'D:\\repoA',
    onFocusTerminal: (tok) => focusedTokens.push(tok),
    onOpenFileInstruction: async (session, preset) => { agModalCalls.push({ session, preset }); },
  });
  controller.initialize();
  controller.start();

  // R6: open repoA under codex:first with 0 notes (no manual target selection), close,
  // switch active session to codex:second, reopen repoA -> default target must follow codex:second!
  await controller.open('D:\\repoA');
  controller.close({ restoreFocus: false });
  state.activeToken = 'codex:second';
  await controller.open('D:\\repoA');

  root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent.includes('标注文件')).dispatch('click');
  const ta0 = root.querySelector('.gitdiff-composer textarea');
  ta0.value = '第一条待发送标注';
  ta0.dispatch('input');
  root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent === '保存标注').dispatch('click');

  assert.equal(root.querySelector('.gitdiff-sendbar-target').value, 'codex:second', 'R6: unpicked default must follow newly active session');

  // R1 (Case A): Send via Codex, hold SendFileInstruction, open NEW unsaved composer and type before accepted arrives.
  sendGate = Promise.withResolvers();
  const gateA = sendGate;
  root.querySelectorAll('.gitdiff-sendbar .gitdiff-action-btn.primary')[0].dispatch('click');
  await settleAsync();
  assert.equal(preparedReqs.at(-1).target, 'codex:second', 'R6: PrepareFileInstruction must target codex:second');

  root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent.includes('标注文件')).dispatch('click');
  const unsavedNewTa = root.querySelector('.gitdiff-composer textarea');
  unsavedNewTa.value = '还没来得及点保存的新增内容';
  unsavedNewTa.dispatch('input');

  gateA.resolve({ id: 'ft-1', stage: 'accepted' });
  await settleAsync();

  assert.equal(controller.isOpen(), true, 'R1: Diff must stay open while new composer has unsaved text');
  assert.equal(root.querySelector('.gitdiff-composer textarea')?.value, '还没来得及点保存的新增内容');
  assert.equal(savedNotes.at(-1).body.includes('还没来得及点保存的新增内容'), false, 'sent file must contain only old note');
  // User can still save the unsaved text after receipt!
  root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent === '保存标注').dispatch('click');
  assert.equal(root.querySelectorAll('.gitdiff-note-card').length, 1);

  // R1 (Case B): Send that note, hold SendFileInstruction, click Edit on that sent note and type unsaved edits before accepted arrives.
  sendGate = Promise.withResolvers();
  const gateB = sendGate;
  root.querySelectorAll('.gitdiff-sendbar .gitdiff-action-btn.primary')[0].dispatch('click');
  await settleAsync();

  root.querySelectorAll('.gitdiff-note-actions .gitdiff-icon-btn').find((b) => b.textContent === '编辑').dispatch('click');
  const editTa = root.querySelector('.gitdiff-composer textarea');
  editTa.value = '修改后的未保存内容';
  editTa.dispatch('input');

  gateB.resolve({ id: 'ft-2', stage: 'accepted' });
  await settleAsync();

  assert.equal(controller.isOpen(), true, 'R1: Diff must stay open when editing sent note with unsaved changes');
  assert.equal(root.querySelector('.gitdiff-composer textarea')?.value, '修改后的未保存内容');
  root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent === '保存标注').dispatch('click');
  assert.equal(root.querySelectorAll('.gitdiff-note-card').length, 1);
  assert.equal(root.querySelector('.gitdiff-note-text').textContent, '修改后的未保存内容');

  // R1 (Case C): Manual copy branch also preserves open unsaved composer when clipboard resolves.
  const targetSel = root.querySelector('.gitdiff-sendbar-target');
  targetSel.value = 'claude:a';
  targetSel.dispatch('change');
  copyGate = Promise.withResolvers();
  const gateCopy = copyGate;
  root.querySelectorAll('.gitdiff-sendbar .gitdiff-action-btn.primary')[0].dispatch('click');
  await settleAsync();
  root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent.includes('标注文件')).dispatch('click');
  const copyTa = root.querySelector('.gitdiff-composer textarea');
  copyTa.value = '复制回执前的新草稿';
  copyTa.dispatch('input');
  gateCopy.resolve();
  await settleAsync();
  assert.equal(controller.isOpen(), true, 'R1: copy branch must stay open while composer is active');
  assert.equal(root.querySelector('.gitdiff-composer textarea')?.value, '复制回执前的新草稿');
  root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent === '保存标注').dispatch('click');

  // R2: AG SaveGitDiffNote delayed; user switches to Repo B and opens B's Diff + composer before A finishes saving.
  const targetSelAg = root.querySelector('.gitdiff-sendbar-target');
  targetSelAg.value = 'ag:a';
  targetSelAg.dispatch('change');
  saveGate = Promise.withResolvers();
  const gateAgSave = saveGate;
  const focusedBefore = focusedTokens.length;
  root.querySelectorAll('.gitdiff-sendbar .gitdiff-action-btn.primary')[0].dispatch('click');
  await settleAsync();

  // Switch to Repo B while A's save is still pending!
  state.activeToken = 'codex:b';
  await controller.open('D:\\repoB');
  root.querySelectorAll('.gitdiff-action-btn').find((b) => b.textContent.includes('标注文件')).dispatch('click');
  const repoBTa = root.querySelector('.gitdiff-composer textarea');
  repoBTa.value = '仓库B正在输入的文字';
  repoBTa.dispatch('input');

  // Release Repo A's delayed SaveGitDiffNote!
  gateAgSave.resolve();
  await settleAsync();

  assert.equal(agModalCalls.length, 0, 'R2: late AG save must NOT open file-instruction modal after user switched away');
  assert.equal(focusedTokens.length, focusedBefore, 'R2: late AG save must NOT steal terminal focus');
  assert.equal(controller.isOpen(), true, 'R2: Repo B Diff must stay open');
  assert.equal(root.querySelector('.gitdiff-composer textarea')?.value, '仓库B正在输入的文字', 'R2: Repo B composer text must survive');

  // Repo A's unsent annotation draft is still preserved when returning to Repo A!
  await controller.open('D:\\repoA');
  assert.equal(root.querySelectorAll('.gitdiff-note-card').length, 1);

  await controller.open('D:\\repoB');
  assert.equal(root.querySelector('.gitdiff-composer textarea')?.value, '仓库B正在输入的文字');
  controller.close();
  await controller.open('D:\\repoB');
  assert.equal(root.querySelector('.gitdiff-composer textarea')?.value, '仓库B正在输入的文字');

  controller.stop();
});

test('passive badge reads coalesce per directory and cannot overwrite newer status or a restart', async () => {
  let dir = 'D:/work';
  const reads = [];
  const toolbarBadge = makeFakeElement('span');
  const controller = createGitDiffController({
    state: {terminals: new Map()}, toolbarBadge, documentRef: makeFakeDoc(), windowRef: makeFakeDoc(),
    getActiveDir: () => dir,
    backend: {GetGitStatus: () => {
      const gate = Promise.withResolvers();
      reads.push(gate);
      return gate.promise;
    }},
  });
  controller.start();
  dir = 'd:/Work/';
  controller.onContextChanged();
  controller.onContextChanged();
  assert.equal(reads.length, 1);
  const opening = controller.open();
  assert.equal(reads.length, 2);
  reads[1].resolve({isRepo: true, totalCount: 2});
  await opening;
  reads[0].resolve({isRepo: true, totalCount: 17});
  await settleAsync();
  assert.equal(toolbarBadge.textContent, '2');
  controller.close();
  controller.onContextChanged();
  dir = 'D:/second';
  controller.onContextChanged();
  reads[3].resolve({isRepo: true, totalCount: 4});
  reads[2].reject(new Error('old failure'));
  await settleAsync();
  assert.equal(toolbarBadge.textContent, '4');
  controller.onContextChanged();
  controller.stop();
  controller.start();
  reads[5].reject(new Error('offline'));
  reads[4].resolve({isRepo: true, totalCount: 8});
  await settleAsync();
  assert.equal(toolbarBadge.hidden, true);
  controller.onContextChanged();
  reads[6].resolve({isRepo: true, totalCount: 1});
  await settleAsync();
  assert.equal(toolbarBadge.textContent, '1');
  controller.stop();
});
