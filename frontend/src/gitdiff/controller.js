import { dirIdentity, leafOf } from '../utils.js';
import { providerCapabilities, providerDisplayName } from '../agents/capabilities.js';
import { resolveLiveSessionToken } from '../sessions/identity.js';
import { buildChangeGroups, collectAllDirKeys, flattenGroupFiles } from './tree.js';
import { buildDiffViewModel, extractCodeAnchor, formatDiffNotesMarkdown } from './diff-model.js';
import { createGitDiffView } from './view.js';

const PREF_VIEW_MODE = 'gitdiff-view-mode';
const PREF_IGNORE_WS = 'gitdiff-ignore-ws';
const PREF_COLLAPSE = 'gitdiff-collapse-unchanged';
const PREF_SOFT_WRAP = 'gitdiff-soft-wrap';
const PREF_GROUP_DIR = 'gitdiff-group-by-dir';
const PREF_TREE_WIDTH = 'gitdiff-tree-width';

const DEFAULT_NOTE_INSTRUCTION = '按文件中的 Diff 标注逐条修改代码，并在当前会话说明处理结果。';
const DEFAULT_NOTE_INSTRUCTION_WITH_OVERALL = '按文件中的 Diff 标注和总体要求逐条修改代码，并在当前会话说明处理结果。';

function sameDir(a, b) {
  const left = dirIdentity(a);
  const right = dirIdentity(b);
  return Boolean(left && right && left === right);
}

function dirMatchesRepo(sessionDir, repoRoot, openDir) {
  const s = dirIdentity(sessionDir);
  if (!s) return false;
  const r = dirIdentity(repoRoot);
  const o = dirIdentity(openDir);
  if (r && (s === r || s.startsWith(r + '/'))) return true;
  if (o && (s === o || s.startsWith(o + '/'))) return true;
  return false;
}

export function createGitDiffController({
  state,
  backend,
  storage,
  documentRef,
  windowRef,
  el,
  root,
  terminalRoot,
  toolbarButton,
  toolbarBadge,
  workspaceRoot,
  setStatus,
  writeClipboard,
  getActiveDir,
  onFocusTerminal,
  onCloseRestoreFocus,
  onOpenFileInstruction,
}) {
  let openState = false;
  let currentDir = '';
  let statusData = null;
  let statusError = '';
  let loadingStatus = false;
  let selectedPath = '';
  let diffData = null;
  let diffError = '';
  let loadingDiff = false;
  let activeHunkIndex = -1;
  let statusRequestGen = 0;
  let diffRequestGen = 0;
  let badgeRead = null;
  let lifecycleGen = 0;
  let openSessionSeq = 0;
  let started = false;
  let dispatching = false;
  let nextAnnotationSeq = 1;
  let nextAnnotationRev = 1;

  // User UI preferences (persisted lightly)
  let viewMode = 'side-by-side';
  let ignoreWhitespace = 'none';
  let collapseUnchanged = true;
  let softWrap = true;
  let groupByDir = true;
  let showUntracked = true;
  let treeCollapsed = false;
  let treeWidth = 248;

  // Transient UI state (in-memory only, never persisted)
  const collapsedGroups = new Set();
  const collapsedDirs = new Set();
  const expandedBlocks = new Set();
  const annotationsByDir = new Map(); // dirIdentity -> Array<Annotation>
  const generalInstructionByDir = new Map(); // dirIdentity -> string
  const composers = new Map(); // One unsaved edit per repository and file.
  let selectedTargetKey = null;
  let selectedTargetExplicit = false;
  let targetUnavailable = false;

  function activeBucketKey() {
    return dirIdentity(statusData?.repoRoot || currentDir) || '__default__';
  }

  function composerKey(path = selectedPath, bucket = activeBucketKey()) {
    return bucket + '\0' + path;
  }

  function currentComposer() {
    return composers.get(composerKey());
  }

  function canReplaceComposer() {
    const draft = currentComposer();
    if (!draft) return true;
    const original = currentAnnotations().find(item => item.id === draft.editingId)?.note || '';
    return draft.text === original || windowRef?.confirm?.('当前标注尚未保存，放弃输入的内容？');
  }

  function currentAnnotations() {
    const key = activeBucketKey();
    let list = annotationsByDir.get(key);
    if (!list) {
      list = [];
      annotationsByDir.set(key, list);
    }
    return list;
  }

  function currentGeneralInstruction() {
    return generalInstructionByDir.get(activeBucketKey()) || '';
  }

  function setCurrentGeneralInstruction(value) {
    generalInstructionByDir.set(activeBucketKey(), String(value || ''));
  }

  function clearCurrentDraft() {
    annotationsByDir.delete(activeBucketKey());
    generalInstructionByDir.delete(activeBucketKey());
    for (const key of composers.keys()) {
      if (key.startsWith(activeBucketKey() + '\0')) composers.delete(key);
    }
  }

  function reconcileSentDraft(bucketKey, sentItems, sentGeneral) {
    const list = annotationsByDir.get(bucketKey);
    if (list) {
      const sentRevById = new Map(sentItems.map((item) => [item.id, item.revision]));
      const remaining = list.filter((ann) => sentRevById.get(ann.id) !== ann.revision);
      if (remaining.length > 0) annotationsByDir.set(bucketKey, remaining);
      else annotationsByDir.delete(bucketKey);
    }
    if ((generalInstructionByDir.get(bucketKey) || '') === sentGeneral) {
      generalInstructionByDir.delete(bucketKey);
    }
    for (const sent of sentItems) {
      const key = composerKey(sent.path, bucketKey);
      const draft = composers.get(key);
      if (draft?.editingId !== sent.id || annotationsByDir.get(bucketKey)?.some(item => item.id === sent.id)) continue;
      // Edits typed during delivery become a new note, even in an inactive repository.
      if (draft.text.trim() && draft.text.trim() !== sent.note.trim()) draft.editingId = null;
      else composers.delete(key);
    }
  }

  function collectTargetSessions() {
    const repoRoot = statusData?.repoRoot || '';
    const candidates = [];
    const seen = new Set();

    const addCandidate = (token, terminal) => {
      if (!terminal || terminal.exited) return;
      const realId = state.newToReal?.get?.(token) || token;
      const isTemporary = Boolean(token.startsWith('new-') && !state.newToReal?.has?.(token));
      const key = isTemporary ? `temp:${token}` : realId;
      if (seen.has(key)) return;
      seen.add(key);

      const dir = terminal.dir || state.sessionDirs?.get?.(realId) || '';
      if (!dirMatchesRepo(dir, repoRoot, currentDir)) return;

      const provider = terminal.provider || state.sessionProviders?.get?.(realId) || 'claude';
      const caps = providerCapabilities(state, provider);
      const providerName = providerDisplayName(state, provider);
      const name = terminal.labelText || terminal.name || state.sessionNames?.get?.(realId) || providerName;
      const canDirectSend = !isTemporary && (caps.fileSendMode === 'rpc' || caps.fileSendMode === 'terminal_guarded');
      const modeTag = !isTemporary && caps.fileSendMode === 'rpc'
        ? '直发'
        : !isTemporary && caps.fileSendMode === 'terminal_guarded'
          ? '确认发送'
          : '复制指令';

      candidates.push({
        key,
        id: realId,
        runtimeToken: token,
        provider,
        name,
        dir,
        fileSendMode: canDirectSend ? caps.fileSendMode : 'manual',
        isActive: token === state.activeToken,
        label: `${name} · ${providerName} (${modeTag})`,
      });
    };

    if (state.activeToken && state.terminals?.has?.(state.activeToken)) {
      addCandidate(state.activeToken, state.terminals.get(state.activeToken));
    }
    for (const [token, terminal] of state.terminals?.entries?.() || []) {
      addCandidate(token, terminal);
    }
    return candidates;
  }

  function syncTargetSelection(targets) {
    if (selectedTargetKey === '__copy__') {
      targetUnavailable = false;
      return;
    }
    const hasDraft = currentAnnotations().length > 0;
    if (selectedTargetKey === null || (!selectedTargetExplicit && !hasDraft)) {
      targetUnavailable = false;
      selectedTargetKey = targets[0]?.key || '__copy__';
      return;
    }
    if (targets.some((t) => t.key === selectedTargetKey)) {
      targetUnavailable = false;
      return;
    }
    // Never silently fall back to a different live session when the selected
    // target session disappeared; require explicit re-selection.
    targetUnavailable = true;
  }

  function resolveDispatchPlan(targets) {
    const count = currentAnnotations().length;
    if (targetUnavailable) {
      return { mode: 'unavailable', target: null, label: '目标已关闭，请重选' };
    }
    if (!targets.length || selectedTargetKey === '__copy__') {
      return { mode: 'copy', target: null, label: `生成并复制指令 (${count})` };
    }
    const chosen = targets.find((t) => t.key === selectedTargetKey);
    if (!chosen) {
      return { mode: 'unavailable', target: null, label: '目标已关闭，请重选' };
    }
    const providerName = providerDisplayName(state, chosen.provider);
    if (chosen.fileSendMode === 'rpc') {
      return { mode: 'rpc', target: chosen, label: `发给 ${providerName} (${count})` };
    }
    if (chosen.fileSendMode === 'terminal_guarded') {
      return { mode: 'guarded', target: chosen, label: `发给 ${providerName} (${count})…` };
    }
    return { mode: 'copy', target: chosen, label: `复制指令给 ${providerName} (${count})` };
  }

  function buildViewModel({ includeDiff = true } = {}) {
    const changes = statusData?.changes || [];
    const groups = buildChangeGroups(changes, { groupByDir, showUntracked });
    const visibleFiles = flattenGroupFiles(groups);
    const selectedFileIndex = visibleFiles.findIndex((f) => f.path === selectedPath);
    const diffModel = includeDiff && diffData
      ? buildDiffViewModel(diffData, { collapseUnchanged, expandedBlocks })
      : { rows: [], totalHunks: 0 };
    const annotations = currentAnnotations();
    const noteCountByPath = new Map();
    for (const ann of annotations) {
      noteCountByPath.set(ann.path, (noteCountByPath.get(ann.path) || 0) + 1);
    }
    const targetSessions = collectTargetSessions();
    syncTargetSelection(targetSessions);
    const plan = resolveDispatchPlan(targetSessions);

    return {
      repoLabel: currentDir ? leafOf(currentDir) : 'Git Diff',
      status: statusData,
      statusError,
      loadingStatus,
      groups,
      visibleFiles,
      selectedPath,
      selectedFileIndex,
      totalFiles: visibleFiles.length,
      diff: diffData,
      diffError,
      loadingDiff,
      diffModel,
      activeHunkIndex,
      viewMode,
      ignoreWhitespace,
      collapseUnchanged,
      softWrap,
      groupByDir,
      showUntracked,
      treeCollapsed,
      treeWidth,
      collapsedGroups,
      collapsedDirs,
      annotations,
      noteCountByPath,
      composer: currentComposer(),
      generalInstruction: currentGeneralInstruction(),
      targetSessions,
      selectedTargetKey,
      targetUnavailable,
      dispatching,
      dispatchLabel: plan.label,
    };
  }

  function updateToolbarButton(count) {
    if (toolbarButton) {
      toolbarButton.classList.toggle('is-active', openState);
      toolbarButton.setAttribute?.('aria-pressed', String(openState));
      const label = openState ? '返回终端工作区 (Alt+G / Esc)' : '查看当前项目 Git Diff (Alt+G)';
      toolbarButton.title = label;
    }
    if (toolbarBadge && count !== undefined) {
      const n = Number(count) || 0;
      toolbarBadge.textContent = n > 99 ? '99+' : String(n);
      toolbarBadge.hidden = n <= 0;
    }
  }

  const view = createGitDiffView({
    documentRef, windowRef,
    root,
    el,
    onClose: () => close(),
    onRefresh: () => void refresh({ keepSelection: true }),
    onSelectFile: (path) => void selectFile(path),
    onToggleGroup: (groupId) => {
      if (collapsedGroups.has(groupId)) collapsedGroups.delete(groupId);
      else collapsedGroups.add(groupId);
      view.renderTree(buildViewModel({ includeDiff: false }));
    },
    onToggleDir: (dirKey) => {
      if (collapsedDirs.has(dirKey)) collapsedDirs.delete(dirKey);
      else collapsedDirs.add(dirKey);
      view.renderTree(buildViewModel({ includeDiff: false }));
    },
    onExpandAllDirs: () => {
      collapsedDirs.clear();
      collapsedGroups.clear();
      view.renderTree(buildViewModel({ includeDiff: false }));
    },
    onCollapseAllDirs: () => {
      const groups = buildChangeGroups(statusData?.changes || [], { groupByDir, showUntracked });
      for (const key of collectAllDirKeys(groups)) collapsedDirs.add(key);
      view.renderTree(buildViewModel({ includeDiff: false }));
    },
    onToggleGroupByDir: () => {
      groupByDir = !groupByDir;
      storage?.setItem?.(PREF_GROUP_DIR, String(groupByDir));
      render();
    },
    onToggleShowUntracked: () => {
      showUntracked = !showUntracked;
      const { files } = visibleFileList();
      if (selectedPath && !files.some((f) => f.path === selectedPath)) {
        if (files.length > 0) {
          void selectFile(files[0].path);
          return;
        }
        diffRequestGen++;
        loadingDiff = false;
        selectedPath = '';
        diffData = null;
        diffError = '';
        activeHunkIndex = -1;
      } else if (!selectedPath && files.length > 0) {
        void selectFile(files[0].path);
        return;
      }
      render();
    },
    onToggleTreeCollapsed: () => {
      treeCollapsed = !treeCollapsed;
      render();
    },
    onTreeWidthChange: (width) => {
      treeWidth = width;
      storage?.setItem?.(PREF_TREE_WIDTH, String(width));
    },
    onPrevHunk: () => navigateHunk(-1),
    onNextHunk: () => navigateHunk(1),
    onPrevFile: () => navigateFile(-1),
    onNextFile: () => navigateFile(1),
    onSetViewMode: (mode) => {
      if (mode !== 'side-by-side' && mode !== 'unified') return;
      viewMode = mode;
      storage?.setItem?.(PREF_VIEW_MODE, mode);
      render();
    },
    onSetIgnoreWhitespace: (mode) => {
      ignoreWhitespace = ['none', 'eol', 'all'].includes(mode) ? mode : 'none';
      storage?.setItem?.(PREF_IGNORE_WS, ignoreWhitespace);
      if (selectedPath) void loadSelectedFileDiff(selectedPath);
      else render();
    },
    onToggleCollapseUnchanged: () => {
      collapseUnchanged = !collapseUnchanged;
      storage?.setItem?.(PREF_COLLAPSE, String(collapseUnchanged));
      render();
    },
    onToggleSoftWrap: () => {
      softWrap = !softWrap;
      storage?.setItem?.(PREF_SOFT_WRAP, String(softWrap));
      render();
    },
    onExpandBlock: (blockId) => {
      expandedBlocks.add(blockId);
      render();
    },
    onOpenComposer: ({ side, startLine, endLine }) => {
      if (!selectedPath || !diffData || loadingDiff || diffData.binary || !canReplaceComposer()) return;
      composers.set(composerKey(), {
        path: selectedPath,
        side: side === 'left' ? 'left' : 'right',
        startLine: Number(startLine) || 0,
        endLine: Number(endLine) || Number(startLine) || 0,
        text: '',
        editingId: null,
      });
      render();
    },
    onComposerInput: (value) => {
      const composer = currentComposer();
      if (composer) composer.text = String(value ?? '');
    },
    onSaveComposer: (text) => saveComposer(text),
    onCancelComposer: () => {
      composers.delete(composerKey());
      render();
    },
    onEditAnnotation: (id) => {
      const target = currentAnnotations().find((a) => a.id === id);
      if (!target || !canReplaceComposer()) return;
      composers.set(composerKey(), {
        path: target.path,
        side: target.side,
        startLine: target.startLine,
        endLine: target.endLine,
        text: target.note,
        editingId: target.id,
      });
      render();
    },
    onDeleteAnnotation: (id) => {
      const list = currentAnnotations();
      const idx = list.findIndex((a) => a.id === id);
      if (idx < 0) return;
      const key = composerKey(list[idx].path);
      const draft = composers.get(key);
      if (draft?.editingId === id) {
        if (draft.text !== list[idx].note) draft.editingId = null;
        else composers.delete(key);
      }
      list.splice(idx, 1);
      render();
    },
    onClearAnnotations: () => {
      if ([...composers].some(([key, edit]) => key.startsWith(activeBucketKey() + '\0') && edit.text)
          && !windowRef?.confirm?.('同时放弃当前仓库未保存的标注？')) return;
      clearCurrentDraft();
      render();
    },
    onJumpToAnnotation: (id) => void jumpToAnnotation(id),
    onGeneralInstructionInput: (value) => {
      setCurrentGeneralInstruction(value);
    },
    onTargetChange: (key) => {
      if (key === '__unavailable__') return;
      selectedTargetKey = key;
      selectedTargetExplicit = true;
      targetUnavailable = false;
      view.renderSendBar(buildViewModel({ includeDiff: false }));
    },
    onDispatchAnnotations: () => void dispatchAnnotations(),
  });

  function render() {
    if (!openState || !root) return;
    view.render(buildViewModel());
  }

  function saveComposer(rawText) {
    const composer = currentComposer();
    if (!composer) return;
    const note = String(rawText || '').trim();
    if (!note) {
      setStatus?.('标注内容不能为空', 'warn');
      return;
    }
    const list = currentAnnotations();
    if (composer.editingId) {
      const existing = list.find((a) => a.id === composer.editingId);
      if (existing) {
        existing.note = note;
        existing.revision = nextAnnotationRev++;
      }
    } else {
      const snippet = composer.startLine
        ? extractCodeAnchor(diffData, {
          side: composer.side,
          startLine: composer.startLine,
          endLine: composer.endLine,
          context: 2,
        })
        : '';
      list.push({
        id: `ann-${nextAnnotationSeq++}`,
        revision: nextAnnotationRev++,
        path: composer.path,
        side: composer.side,
        startLine: composer.startLine,
        endLine: composer.endLine,
        note,
        snippet,
      });
    }
    composers.delete(composerKey());
    render();
  }

  async function jumpToAnnotation(id) {
    const target = currentAnnotations().find((a) => a.id === id);
    if (!target) return;
    if (selectedPath !== target.path) {
      await selectFile(target.path);
    }
    view.scrollToAnnotation(id);
  }

  function visibleFileList() {
    const groups = buildChangeGroups(statusData?.changes || [], { groupByDir, showUntracked });
    return { groups, files: flattenGroupFiles(groups) };
  }

  function revealAncestorsForPath(path) {
    const { groups } = visibleFileList();
    const walk = (nodes, groupId, trail) => {
      for (const node of nodes || []) {
        if (node.type === 'file' && node.path === path) {
          collapsedGroups.delete(groupId);
          for (const dirKey of trail) collapsedDirs.delete(dirKey);
          return true;
        }
        if (node.type === 'dir' && walk(node.children, groupId, [...trail, node.key])) return true;
      }
      return false;
    };
    for (const group of groups) {
      if (walk(group.nodes, group.id, [])) break;
    }
  }

  function navigateHunk(delta) {
    const total = diffData?.hunks?.length || 0;
    if (delta > 0) {
      if (total > 0 && activeHunkIndex < total - 1) {
        activeHunkIndex = activeHunkIndex < 0 ? 0 : activeHunkIndex + 1;
        render();
        view.scrollToHunk(activeHunkIndex);
        return;
      }
      const { files } = visibleFileList();
      const idx = files.findIndex((f) => f.path === selectedPath);
      if (idx >= 0 && idx < files.length - 1) {
        void selectFile(files[idx + 1].path, { initialHunk: 'first', revealInTree: true });
      }
      return;
    }
    if (delta < 0) {
      if (total > 0 && activeHunkIndex > 0) {
        activeHunkIndex -= 1;
        render();
        view.scrollToHunk(activeHunkIndex);
        return;
      }
      if (total > 0 && activeHunkIndex < 0) {
        activeHunkIndex = total - 1;
        render();
        view.scrollToHunk(activeHunkIndex);
        return;
      }
      const { files } = visibleFileList();
      const idx = files.findIndex((f) => f.path === selectedPath);
      if (idx > 0) {
        void selectFile(files[idx - 1].path, { initialHunk: 'last', revealInTree: true });
      }
    }
  }

  function navigateFile(delta) {
    const { files } = visibleFileList();
    if (files.length <= 1) return;
    const idx = files.findIndex((f) => f.path === selectedPath);
    const next = idx < 0 ? 0 : Math.max(0, Math.min(files.length - 1, idx + delta));
    if (files[next] && files[next].path !== selectedPath) {
      void selectFile(files[next].path, { initialHunk: 'first', revealInTree: true });
    }
  }

  async function selectFile(path, { initialHunk = 'first', revealInTree = false } = {}) {
    if (!path) return;
    selectedPath = path;
    expandedBlocks.clear();
    activeHunkIndex = -1;
    if (revealInTree) revealAncestorsForPath(path);
    await loadSelectedFileDiff(path, { initialHunk, revealInTree });
  }

  async function loadSelectedFileDiff(path, { initialHunk = 'first', revealInTree = false } = {}) {
    if (!path || !currentDir || typeof backend?.GetGitFileDiff !== 'function') return;
    const req = ++diffRequestGen;
    const life = lifecycleGen;
    const reqDir = currentDir;
    const change = (statusData?.changes || []).find((item) => item.path === path);
    loadingDiff = true;
    diffError = '';
    render();
    try {
      const result = await backend.GetGitFileDiff(reqDir, path, {
        ignoreWhitespace,
        oldPath: change?.oldPath || '',
        untracked: Boolean(change?.untracked || change?.status === 'untracked'),
        recreated: Boolean(change?.recreated),
      });
      if (req !== diffRequestGen || life !== lifecycleGen || !openState || !sameDir(reqDir, currentDir) || path !== selectedPath) return;
      diffData = result;
      loadingDiff = false;
      const hunkCount = result?.hunks?.length || 0;
      activeHunkIndex = hunkCount > 0 ? (initialHunk === 'last' ? hunkCount - 1 : 0) : -1;
      render();
      if (activeHunkIndex >= 0) view.scrollToHunk(activeHunkIndex);
      if (revealInTree) view.revealSelectedFile();
    } catch (error) {
      if (req !== diffRequestGen || life !== lifecycleGen || !openState || !sameDir(reqDir, currentDir) || path !== selectedPath) return;
      loadingDiff = false;
      diffData = null;
      diffError = String(error?.message || error || '读取文件差异失败');
      render();
    }
  }

  async function refresh({ keepSelection = true } = {}) {
    if (!currentDir || typeof backend?.GetGitStatus !== 'function') return;
    const req = ++statusRequestGen;
    const life = lifecycleGen;
    const reqDir = currentDir;
    loadingStatus = true;
    statusError = '';
    render();
    try {
      const result = await readStatus(reqDir);
      if (req !== statusRequestGen || life !== lifecycleGen || !sameDir(reqDir, currentDir)) return;
      statusData = result;
      loadingStatus = false;
      if (!openState) return;
      const groups = buildChangeGroups(result?.changes || [], { groupByDir, showUntracked });
      const visible = flattenGroupFiles(groups);
      if (visible.length === 0) {
        diffRequestGen++;
        loadingDiff = false;
        selectedPath = '';
        diffData = null;
        diffError = '';
        activeHunkIndex = -1;
        render();
        return;
      }
      const nextPath = (keepSelection && visible.some((f) => f.path === selectedPath))
        ? selectedPath
        : visible[0].path;
      selectedPath = nextPath;
      render();
      await loadSelectedFileDiff(nextPath);
    } catch (error) {
      if (req !== statusRequestGen || life !== lifecycleGen || !sameDir(reqDir, currentDir)) return;
      diffRequestGen++;
      loadingDiff = false;
      loadingStatus = false;
      statusError = String(error?.message || error || '读取 Git 状态失败');
      render();
    }
  }

  async function dispatchAnnotations() {
    if (dispatching) return;
    const liveList = currentAnnotations();
    if (!liveList.length) return;
    if (typeof backend?.SaveGitDiffNote !== 'function') {
      setStatus?.('当前环境不支持保存 Diff 标注', 'warn');
      return;
    }

    const targets = collectTargetSessions();
    syncTargetSelection(targets);
    const plan = resolveDispatchPlan(targets);
    if (plan.mode === 'unavailable') {
      setStatus?.('原目标会话已关闭，请重新选择接收会话或改为复制指令', 'warn');
      render();
      return;
    }

    // Freeze an immutable snapshot before the first await so switching repos or
    // adding/editing annotations while in-flight never corrupts another draft.
    const snapshotBucket = activeBucketKey();
    const snapshotDir = statusData?.repoRoot || currentDir;
    const dispatchOpenSeq = openSessionSeq;
    const snapshotAnnotations = liveList.map((ann) => ({ ...ann }));
    const snapshotCount = snapshotAnnotations.length;
    const snapshotGeneral = currentGeneralInstruction();
    const trimmedGeneral = snapshotGeneral.trim();
    const instructionLine = trimmedGeneral
      ? DEFAULT_NOTE_INSTRUCTION_WITH_OVERALL
      : DEFAULT_NOTE_INSTRUCTION;
    const markdown = formatDiffNotesMarkdown({
      repoRoot: snapshotDir,
      branch: statusData?.branch || '',
      headShort: statusData?.headShort || '',
      generalInstruction: trimmedGeneral,
      annotations: snapshotAnnotations,
    });

    function focusTarget() {
      if (!plan.target) return;
      const token = resolveLiveSessionToken(state, plan.target.id, plan.target.runtimeToken);
      if (token) onFocusTerminal?.(token);
    }

    function finishDelivery() {
      reconcileSentDraft(snapshotBucket, snapshotAnnotations, snapshotGeneral);
      dispatching = false;
      if (!openState) return;
      if (activeBucketKey() !== snapshotBucket || openSessionSeq !== dispatchOpenSeq
          || annotationsByDir.get(snapshotBucket)?.length || currentComposer()) {
        render();
        return;
      }
      selectedTargetExplicit = false;
      close({ restoreFocus: !plan.target });
      focusTarget();
    }

    dispatching = true;
    render();
    const life = lifecycleGen;
    try {
      const saved = await backend.SaveGitDiffNote({ dir: snapshotDir, body: markdown });
      if (life !== lifecycleGen) return;

      if (plan.mode === 'rpc' && plan.target) {
        const prepared = await backend.PrepareFileInstruction({
          target: plan.target.id,
          path: saved.path,
          instruction: instructionLine,
          expectedHash: saved.hash || '',
        });
        if (life !== lifecycleGen) return;
        const sent = await backend.SendFileInstruction(prepared.id, false);
        if (life !== lifecycleGen) return;
        if (sent?.stage === 'accepted' || sent?.stage === 'submitted') {
          finishDelivery();
          setStatus?.(`已发送 ${snapshotCount} 条 Diff 标注给 ${plan.target.name}`, 'ok');
          return;
        }
        throw new Error(sent?.message || '目标会话暂未接收该指令');
      }

      if (plan.mode === 'guarded' && plan.target && typeof onOpenFileInstruction === 'function') {
        dispatching = false;
        const stillCurrent = openState
          && activeBucketKey() === snapshotBucket
          && openSessionSeq === dispatchOpenSeq;
        if (!stillCurrent) {
          setStatus?.('已保存原仓库 Diff 标注，因视图已切换未弹出发送确认，可返回该仓库继续发送', 'warn');
          if (openState) render();
          return;
        }
        close({ restoreFocus: false });
        focusTarget();
        await onOpenFileInstruction(plan.target, {
          file: saved,
          lockFile: true,
          instruction: instructionLine,
          message: `已生成 ${snapshotCount} 条 Diff 标注文件，请确认输入区空闲后发送。`,
          onSent: (info) => {
            const deliveredPath = info?.file?.path;
            const deliveredHash = info?.file?.hash;
            if (deliveredPath !== saved.path || (saved.hash && deliveredHash !== saved.hash)) return;
            if (life !== lifecycleGen) return;
            reconcileSentDraft(snapshotBucket, snapshotAnnotations, snapshotGeneral);
            if ((annotationsByDir.get(snapshotBucket)?.length || 0) === 0 && activeBucketKey() === snapshotBucket) {
              selectedTargetExplicit = false;
            }
            if (openState) render();
          },
        });
        return;
      }

      // Manual copy mode (Claude / unconfirmed / no active session).
      const promptText = `请读取「${saved.path}」，${instructionLine}`;
      if (typeof writeClipboard === 'function') {
        await writeClipboard(promptText);
      }
      if (life !== lifecycleGen) return;
      finishDelivery();
      const suffix = plan.target ? `，按 Ctrl+V 粘贴给 ${plan.target.name}` : '，按 Ctrl+V 粘贴给 Agent';
      setStatus?.(`已复制 ${snapshotCount} 条 Diff 标注指令${suffix}`, 'ok');
    } catch (error) {
      if (life !== lifecycleGen) return;
      dispatching = false;
      setStatus?.(`发送 Diff 标注失败：${error?.message || error}`, 'warn');
      if (openState) render();
    }
  }

  async function open(dirOverride) {
    const dir = String(dirOverride || getActiveDir?.() || '').trim();
    if (!dir) {
      setStatus?.('请先选择或打开一个项目目录后再查看 Git Diff', 'warn');
      return false;
    }
    const dirChanged = !sameDir(dir, currentDir);
    currentDir = dir;
    openSessionSeq++;
    if (dirChanged) {
      diffRequestGen++;
      loadingDiff = false;
      statusData = null;
      diffData = null;
      diffError = '';
      selectedPath = '';
      expandedBlocks.clear();
      collapsedDirs.clear();
      activeHunkIndex = -1;
      selectedTargetKey = null;
      selectedTargetExplicit = false;
      targetUnavailable = false;
    } else if (!selectedTargetExplicit) {
      selectedTargetKey = null;
      targetUnavailable = false;
    }
    openState = true;
    if (terminalRoot) terminalRoot.hidden = true;
    if (root) root.hidden = false;
    updateToolbarButton();
    render();
    await refresh({ keepSelection: !dirChanged });
    return true;
  }

  function close({ restoreFocus = true } = {}) {
    if (!openState) return;
    openSessionSeq++;
    diffRequestGen++;
    loadingDiff = false;
    openState = false;
    view.cancelDrags();
    if (root) root.hidden = true;
    if (terminalRoot) terminalRoot.hidden = false;
    updateToolbarButton();
    if (restoreFocus) onCloseRestoreFocus?.();
  }

  function toggle(dirOverride) {
    if (openState && (!dirOverride || sameDir(dirOverride, currentDir))) {
      close();
      return false;
    }
    return open(dirOverride);
  }

  // A full refresh supersedes older badge reads. Passive notifications for
  // the same directory share the in-flight read, including a full refresh.
  async function readStatus(dir) {
    const request = {dir};
    if (sameDir(dir, getActiveDir?.())) badgeRead = request;
    try {
      const result = await backend.GetGitStatus(dir);
      if (badgeRead === request && sameDir(dir, getActiveDir?.())) {
        updateToolbarButton(result?.isRepo ? (result.totalCount ?? result.changes?.length ?? 0) : 0);
      }
      return result;
    } catch (error) {
      if (badgeRead === request && sameDir(dir, getActiveDir?.())) updateToolbarButton(0);
      throw error;
    } finally {
      if (badgeRead === request) badgeRead = null;
    }
  }

  function refreshBadge() {
    if (!started || typeof backend?.GetGitStatus !== 'function') return;
    const dir = String(getActiveDir?.() || '').trim();
    if (!dir) {
      badgeRead = null;
      updateToolbarButton(0);
    } else if (!sameDir(dir, badgeRead?.dir)) {
      void readStatus(dir).catch(() => {}); // readStatus already cleared the badge.
    }
  }

  function onKeydown(event) {
    if (!openState || !started || event?.defaultPrevented || event?.isComposing) return;
    if (workspaceRoot?.inert) return;
    const targetTag = String(event.target?.tagName || '').toUpperCase();
    const editingField = targetTag === 'TEXTAREA' || targetTag === 'INPUT' || targetTag === 'SELECT';

    if (event.key === 'Escape') {
      if (currentComposer()) {
        event.preventDefault?.();
        event.stopPropagation?.();
        composers.delete(composerKey());
        render();
        return;
      }
      if (editingField) {
        event.target?.blur?.();
        return;
      }
      event.preventDefault?.();
      event.stopPropagation?.();
      close();
      return;
    }

    if (editingField) return;

    if (event.key === 'F7') {
      event.preventDefault?.();
      event.stopPropagation?.();
      navigateHunk(event.shiftKey ? -1 : 1);
      return;
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey && event.key === 'ArrowLeft') {
      event.preventDefault?.();
      event.stopPropagation?.();
      navigateFile(-1);
      return;
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey && event.key === 'ArrowRight') {
      event.preventDefault?.();
      event.stopPropagation?.();
      navigateFile(1);
      return;
    }
    if (event.key === 'F5') {
      event.preventDefault?.();
      event.stopPropagation?.();
      void refresh({ keepSelection: true });
    }
  }

  const onButtonClick = () => { void toggle(); };
  const onWindowFocus = () => {
    if (!started) return;
    if (openState) return;
    void refreshBadge();
  };

  function initialize() {
    const savedMode = storage?.getItem?.(PREF_VIEW_MODE);
    if (savedMode === 'side-by-side' || savedMode === 'unified') viewMode = savedMode;
    const savedWs = storage?.getItem?.(PREF_IGNORE_WS);
    if (['none', 'eol', 'all'].includes(savedWs)) ignoreWhitespace = savedWs;
    const savedCollapse = storage?.getItem?.(PREF_COLLAPSE);
    if (savedCollapse === 'true' || savedCollapse === 'false') collapseUnchanged = savedCollapse === 'true';
    const savedWrap = storage?.getItem?.(PREF_SOFT_WRAP);
    if (savedWrap === 'true' || savedWrap === 'false') softWrap = savedWrap === 'true';
    const savedGroup = storage?.getItem?.(PREF_GROUP_DIR);
    if (savedGroup === 'true' || savedGroup === 'false') groupByDir = savedGroup === 'true';
    const savedWidth = Number(storage?.getItem?.(PREF_TREE_WIDTH));
    if (Number.isFinite(savedWidth) && savedWidth >= 170 && savedWidth <= 440) treeWidth = Math.round(savedWidth);
    updateToolbarButton(0);
  }

  function start() {
    if (started) return;
    started = true;
    lifecycleGen += 1;
    toolbarButton?.addEventListener?.('click', onButtonClick);
    documentRef?.addEventListener?.('keydown', onKeydown);
    windowRef?.addEventListener?.('focus', onWindowFocus);
    void refreshBadge();
  }

  function stop() {
    if (!started) return;
    started = false;
    badgeRead = null;
    lifecycleGen += 1;
    dispatching = false;
    toolbarButton?.removeEventListener?.('click', onButtonClick);
    documentRef?.removeEventListener?.('keydown', onKeydown);
    windowRef?.removeEventListener?.('focus', onWindowFocus);
    close({ restoreFocus: false });
    view.stop();
  }

  return {
    initialize,
    start,
    stop,
    open,
    close,
    toggle,
    refresh,
    isOpen: () => openState,
    onContextChanged: () => {
      if (openState) view.renderSendBar(buildViewModel({ includeDiff: false }));
      else void refreshBadge();
    },
  };
}
