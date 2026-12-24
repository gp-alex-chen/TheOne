import { submitShortcut } from '../ui/keyboard.js';
import { buildUnifiedRows } from './diff-model.js';

const STATUS_LETTERS = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  untracked: 'U',
  conflicted: '!',
};

function defaultEl(documentRef, tag, className, text) {
  const node = documentRef.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function appendCodeContent(container, text, segments, wordClass, documentRef) {
  if (Array.isArray(segments) && segments.length > 0) {
    for (const seg of segments) {
      if (!seg.text) continue;
      if (seg.changed) {
        const mark = documentRef.createElement('span');
        mark.className = wordClass;
        mark.textContent = seg.text;
        container.appendChild(mark);
      } else {
        container.appendChild(documentRef.createTextNode(seg.text));
      }
    }
    return;
  }
  container.textContent = text || ' ';
}

function formatAnnotationRange(ann) {
  const sideText = ann.side === 'left' ? 'HEAD 基线' : '当前版本';
  if (!ann.startLine) return '整文件';
  const lines = ann.endLine && ann.endLine !== ann.startLine
    ? `L${ann.startLine}–L${ann.endLine}`
    : `L${ann.startLine}`;
  return `${sideText} ${lines}`;
}

export function createGitDiffView(deps) {
  const {
    documentRef, windowRef,
    root,
    el = (tag, className, text) => defaultEl(documentRef, tag, className, text),
    onClose,
    onRefresh,
    onSelectFile,
    onToggleGroup,
    onToggleDir,
    onExpandAllDirs,
    onCollapseAllDirs,
    onToggleGroupByDir,
    onToggleShowUntracked,
    onToggleTreeCollapsed,
    onTreeWidthChange,
    onPrevHunk,
    onNextHunk,
    onPrevFile,
    onNextFile,
    onSetViewMode,
    onSetIgnoreWhitespace,
    onToggleCollapseUnchanged,
    onToggleSoftWrap,
    onExpandBlock,
    onOpenComposer,
    onComposerInput,
    onSaveComposer,
    onCancelComposer,
    onEditAnnotation,
    onDeleteAnnotation,
    onClearAnnotations,
    onJumpToAnnotation,
    onGeneralInstructionInput,
    onTargetChange,
    onDispatchAnnotations,
  } = deps;

  let built = false;
  let treeCollapsed = false;
  let popoverOpen = false;
  let dragState = null;
  let activeTreeDragCleanup = null;
  let rangeDrag = null;
  let lastRenderedDiffPath = '';

  // DOM refs
  let sidebar, resizer, branchPill, btnRefreshTree, btnExpandAll, btnCollapseAll, btnGroupByDir, btnShowUntracked, treeRoot;
  let btnToggleTree, tabTitle, tabSub, btnAnnotateFile, btnClose;
  let btnPrevHunk, btnNextHunk, btnPrevFile, btnNextFile, fileCounter, hunkCounter;
  let btnSideBySide, btnUnified, wsSelect, btnCollapseUnchanged, btnSoftWrap, btnRefreshDiff;
  let subhead, subheadLeft, subheadRight, body;
  let sendbar, btnNoteCount, notePopover, popoverList, btnClearAll, generalInput, targetSelect, btnDispatch;

  const cleanupListeners = [];
  const bind = (node, event, fn, opts) => {
    node?.addEventListener?.(event, fn, opts);
    cleanupListeners.push(() => node?.removeEventListener?.(event, fn, opts));
  };

  function iconBtn(label, title, onClick) {
    const btn = el('button', 'gitdiff-icon-btn', label);
    btn.type = 'button';
    btn.title = title;
    btn.setAttribute?.('aria-label', title);
    btn.addEventListener('click', onClick);
    return btn;
  }

  function ensureBuilt() {
    if (built || !root) return;
    built = true;
    root.replaceChildren?.();

    // Left sidebar
    sidebar = el('aside', 'gitdiff-sidebar');
    const treeHeader = el('div', 'gitdiff-tree-header');
    const repoMeta = el('div', 'gitdiff-repo-meta');
    branchPill = el('span', 'gitdiff-branch-pill', 'Git');
    repoMeta.appendChild(branchPill);

    const treeActions = el('div', 'gitdiff-tree-actions');
    btnRefreshTree = iconBtn('↻', '刷新变更 (F5)', () => onRefresh?.());
    btnExpandAll = iconBtn('⊞', '全部展开目录', () => onExpandAllDirs?.());
    btnCollapseAll = iconBtn('⊟', '全部折叠目录', () => onCollapseAllDirs?.());
    btnGroupByDir = iconBtn('树', '按目录分组 / 扁平列表', () => onToggleGroupByDir?.());
    btnShowUntracked = iconBtn('?', '显示或隐藏未跟踪的文件', () => onToggleShowUntracked?.());
    treeActions.append(btnRefreshTree, btnExpandAll, btnCollapseAll, btnGroupByDir, btnShowUntracked);
    treeHeader.append(repoMeta, treeActions);

    treeRoot = el('div', 'gitdiff-tree');
    treeRoot.setAttribute?.('role', 'tree');
    treeRoot.setAttribute?.('aria-label', 'Git 变更文件');
    sidebar.append(treeHeader, treeRoot);

    resizer = el('div', 'gitdiff-resizer');
    resizer.setAttribute?.('role', 'separator');
    resizer.setAttribute?.('aria-orientation', 'vertical');
    resizer.setAttribute?.('aria-label', '调整变更文件树宽度');
    bind(resizer, 'pointerdown', startTreeResize);

    // Right main pane
    const main = el('div', 'gitdiff-main');

    // Tab bar
    const tabbar = el('div', 'gitdiff-tabbar');
    const tabLeft = el('div', 'gitdiff-tab-left');
    btnToggleTree = iconBtn('◧', '显示/收起变更文件树', () => onToggleTreeCollapsed?.());
    const tabChip = el('div', 'gitdiff-tab-chip');
    tabTitle = el('span', 'gitdiff-tab-title', 'Git Diff');
    tabSub = el('span', 'gitdiff-tab-sub', '');
    tabChip.append(tabTitle, tabSub);
    tabLeft.append(btnToggleTree, tabChip);

    const tabRight = el('div', 'gitdiff-tab-right');
    btnAnnotateFile = el('button', 'gitdiff-action-btn', '+ 标注文件');
    btnAnnotateFile.type = 'button';
    btnAnnotateFile.title = '为当前文件添加整文件修改标注';
    btnAnnotateFile.addEventListener('click', () => onOpenComposer?.({ side: 'right', startLine: 0, endLine: 0 }));

    btnClose = el('button', 'gitdiff-action-btn', '返回终端 (Esc)');
    btnClose.type = 'button';
    btnClose.title = '返回终端工作区 (Esc)';
    btnClose.addEventListener('click', () => onClose?.());
    tabRight.append(btnAnnotateFile, btnClose);
    tabbar.append(tabLeft, tabRight);

    // IDEA-style diff toolbar
    const toolbar = el('div', 'gitdiff-toolbar');
    const hunkGroup = el('div', 'gitdiff-tool-group');
    btnPrevHunk = iconBtn('↑', '上一处差异 / 上一个文件 (Shift+F7)', () => onPrevHunk?.());
    btnNextHunk = iconBtn('↓', '下一处差异 / 下一个文件 (F7)', () => onNextHunk?.());
    hunkGroup.append(btnPrevHunk, btnNextHunk);

    const fileGroup = el('div', 'gitdiff-tool-group');
    btnPrevFile = iconBtn('←', '上一个文件 (Alt+←)', () => onPrevFile?.());
    fileCounter = el('span', 'gitdiff-file-counter', '0/0 个文件');
    btnNextFile = iconBtn('→', '下一个文件 (Alt+→)', () => onNextFile?.());
    fileGroup.append(btnPrevFile, fileCounter, btnNextFile);

    const segmented = el('div', 'gitdiff-segmented');
    btnSideBySide = el('button', '', '并排');
    btnSideBySide.type = 'button';
    btnSideBySide.title = '左右并排对比（Side-by-Side）';
    btnSideBySide.addEventListener('click', () => onSetViewMode?.('side-by-side'));
    btnUnified = el('button', '', '单栏');
    btnUnified.type = 'button';
    btnUnified.title = '单栏对比（Unified）';
    btnUnified.addEventListener('click', () => onSetViewMode?.('unified'));
    segmented.append(btnSideBySide, btnUnified);

    wsSelect = el('select', 'gitdiff-select');
    wsSelect.setAttribute?.('aria-label', '空白差异忽略方式');
    wsSelect.title = '空白字符忽略选项';
    for (const [val, label] of [['none', '不忽略空白'], ['eol', '忽略行尾空白'], ['all', '忽略全部空白']]) {
      const opt = el('option', '', label);
      opt.value = val;
      wsSelect.appendChild(opt);
    }
    wsSelect.addEventListener('change', () => onSetIgnoreWhitespace?.(wsSelect.value));

    btnCollapseUnchanged = iconBtn('折叠', '折叠未改动行', () => onToggleCollapseUnchanged?.());
    btnSoftWrap = iconBtn('换行', '自动换行', () => onToggleSoftWrap?.());
    btnRefreshDiff = iconBtn('↻', '刷新当前文件差异', () => onRefresh?.());

    const spacer = el('div', 'gitdiff-toolbar-spacer');
    hunkCounter = el('span', 'gitdiff-hunk-counter', '0 处差异');

    toolbar.append(
      hunkGroup,
      el('span', 'gitdiff-tool-sep'),
      fileGroup,
      el('span', 'gitdiff-tool-sep'),
      segmented,
      wsSelect,
      btnCollapseUnchanged,
      btnSoftWrap,
      btnRefreshDiff,
      spacer,
      hunkCounter,
    );

    // Side-by-side subheader
    subhead = el('div', 'gitdiff-subhead');
    subheadLeft = el('div', 'gitdiff-subhead-left', 'HEAD');
    const subheadCenter = el('div', 'gitdiff-subhead-center', '行号 · 标注');
    subheadRight = el('div', 'gitdiff-subhead-right', '当前版本');
    subhead.append(subheadLeft, subheadCenter, subheadRight);

    // Main scrollable diff body
    body = el('div', 'gitdiff-body');
    bind(body, 'pointerdown', onBodyPointerDown);
    bind(body, 'pointermove', onBodyPointerMove);
    bind(documentRef, 'pointerup', onDocumentPointerUp);
    bind(documentRef, 'pointercancel', cancelPointer);
    bind(documentRef, 'lostpointercapture', cancelPointer);
    bind(windowRef, 'blur', cancelDrags);

    // Bottom sendbar (hidden when zero annotations)
    sendbar = el('div', 'gitdiff-sendbar');
    sendbar.hidden = true;

    notePopover = el('div', 'gitdiff-note-popover');
    notePopover.hidden = true;
    const popHead = el('div', 'gitdiff-note-popover-head');
    popHead.appendChild(el('span', '', '本轮待发送标注'));
    btnClearAll = el('button', 'gitdiff-icon-btn', '清空');
    btnClearAll.type = 'button';
    btnClearAll.title = '清空全部标注';
    btnClearAll.addEventListener('click', () => {
      popoverOpen = false;
      notePopover.hidden = true;
      onClearAnnotations?.();
    });
    popHead.appendChild(btnClearAll);
    popoverList = el('div', 'gitdiff-note-popover-list');
    notePopover.append(popHead, popoverList);

    btnNoteCount = el('button', 'gitdiff-sendbar-count', '已标注 0 处');
    btnNoteCount.type = 'button';
    btnNoteCount.title = '展开或收起全部标注清单';
    btnNoteCount.addEventListener('click', () => {
      popoverOpen = !popoverOpen;
      notePopover.hidden = !popoverOpen;
    });

    generalInput = el('input', 'gitdiff-sendbar-input');
    generalInput.type = 'text';
    generalInput.maxLength = 400;
    generalInput.placeholder = '补充本轮总要求（可选），例如：改完跑一下定向测试';
    generalInput.setAttribute?.('aria-label', '本轮修改总要求');
    generalInput.addEventListener('input', () => onGeneralInstructionInput?.(generalInput.value));

    targetSelect = el('select', 'gitdiff-sendbar-target');
    targetSelect.setAttribute?.('aria-label', '选择接收标注的会话');
    targetSelect.addEventListener('change', () => onTargetChange?.(targetSelect.value));

    btnDispatch = el('button', 'gitdiff-action-btn primary', '发给 Agent');
    btnDispatch.type = 'button';
    btnDispatch.addEventListener('click', () => onDispatchAnnotations?.());

    sendbar.append(notePopover, btnNoteCount, generalInput, targetSelect, btnDispatch);

    main.append(tabbar, toolbar, subhead, body, sendbar);
    root.append(sidebar, resizer, main);
  }

  function startTreeResize(event) {
    if (treeCollapsed || event.button !== 0 || !Number.isFinite(event.clientX)) return;
    if (dragState || rangeDrag) return;
    const previous = root.style?.getPropertyValue?.('--gitdiff-tree-width');
    const width = sidebar.getBoundingClientRect?.().width || 248;
    dragState = { startX: event.clientX, startWidth: width, pointerId: event.pointerId };
    resizer.classList.add('is-dragging');
    const onMove = (e) => {
      if (!dragState || dragState.pointerId !== e.pointerId) return;
      const next = Math.round(Math.max(170, Math.min(440, dragState.startWidth + e.clientX - dragState.startX)));
      root.style?.setProperty?.('--gitdiff-tree-width', `${next}px`);
      e.preventDefault?.();
    };
    const cleanup = () => {
      activeTreeDragCleanup = null;
      dragState = null;
      resizer?.classList?.remove('is-dragging');
      documentRef.removeEventListener?.('pointermove', onMove);
      documentRef.removeEventListener?.('pointerup', onUp);
    };
    const onUp = (e) => {
      if (!dragState || dragState.pointerId !== e.pointerId) return;
      const finalWidth = Math.round(sidebar.getBoundingClientRect?.().width || dragState.startWidth);
      cleanup();
      onTreeWidthChange?.(finalWidth);
    };
    activeTreeDragCleanup = () => {
      cleanup();
      root.style?.setProperty?.('--gitdiff-tree-width', previous || '');
    };
    documentRef.addEventListener?.('pointermove', onMove);
    documentRef.addEventListener?.('pointerup', onUp);
    event.preventDefault?.();
  }

  function updateRangeHighlight() {
    if (!body) return;
    const allRows = body.querySelectorAll?.('.gitdiff-row') || [];
    for (const row of allRows) row.classList.remove('is-range-selected');
    if (!rangeDrag) return;
    const lo = Math.min(rangeDrag.startLine, rangeDrag.endLine);
    const hi = Math.max(rangeDrag.startLine, rangeDrag.endLine);
    const attr = rangeDrag.side === 'left' ? 'oldLine' : 'newLine';
    for (const row of allRows) {
      const ln = Number(row.dataset[attr] || 0);
      if (ln >= lo && ln <= hi) row.classList.add('is-range-selected');
    }
  }

  function onBodyPointerDown(event) {
    const lnCell = event.target?.closest?.('.gitdiff-ln[data-line]');
    if (rangeDrag || dragState || !lnCell || event.button !== 0) return;
    // Direct click on "+" button triggers single-line immediately via click handler.
    if (event.target?.closest?.('.gitdiff-ln-plus')) return;
    const line = Number(lnCell.dataset.line || 0);
    const side = lnCell.dataset.side || 'right';
    if (!line) return;
    rangeDrag = { pointerId: event.pointerId, side, startLine: line, endLine: line };
    body.classList.add('is-selecting');
    updateRangeHighlight();
    event.preventDefault?.();
  }

  function onBodyPointerMove(event) {
    if (!rangeDrag || rangeDrag.pointerId !== event.pointerId) return;
    const target = documentRef.elementFromPoint?.(event.clientX, event.clientY) || event.target;
    const row = target?.closest?.('.gitdiff-row');
    if (!row) return;
    const attr = rangeDrag.side === 'left' ? 'oldLine' : 'newLine';
    const line = Number(row.dataset[attr] || 0);
    if (line && line !== rangeDrag.endLine) {
      rangeDrag.endLine = line;
      updateRangeHighlight();
    }
  }

  function cancelRange() {
    if (!rangeDrag) return;
    rangeDrag = null;
    body.classList.remove('is-selecting');
    updateRangeHighlight();
  }

  function cancelDrags() {
    activeTreeDragCleanup?.();
    cancelRange();
  }

  function cancelPointer(event) {
    if (rangeDrag?.pointerId === event.pointerId || dragState?.pointerId === event.pointerId) cancelDrags();
  }

  function onDocumentPointerUp(event) {
    if (!rangeDrag || rangeDrag.pointerId !== event.pointerId) return;
    const finished = rangeDrag;
    cancelRange();
    const lo = Math.min(finished.startLine, finished.endLine);
    const hi = Math.max(finished.startLine, finished.endLine);
    onOpenComposer?.({ side: finished.side, startLine: lo, endLine: hi });
  }

  function renderTree(vm) {
    ensureBuilt();
    if (!built) return;
    treeCollapsed = Boolean(vm.treeCollapsed);
    sidebar.hidden = treeCollapsed;
    resizer.hidden = treeCollapsed;
    btnToggleTree.classList.toggle('is-on', !treeCollapsed);
    if (Number.isFinite(vm.treeWidth)) {
      root.style?.setProperty?.('--gitdiff-tree-width', `${vm.treeWidth}px`);
    }

    const branchText = vm.status?.isRepo
      ? (vm.status.detached ? `detached @ ${vm.status.headShort || 'HEAD'}` : (vm.status.branch || 'HEAD'))
      : '非 Git 仓库';
    branchPill.textContent = branchText;
    branchPill.title = vm.status?.repoRoot ? `${branchText} · ${vm.status.repoRoot}` : branchText;

    btnGroupByDir.classList.toggle('is-on', Boolean(vm.groupByDir));
    btnShowUntracked.classList.toggle('is-on', Boolean(vm.showUntracked));
    btnExpandAll.disabled = !vm.groupByDir;
    btnCollapseAll.disabled = !vm.groupByDir;

    const prevTreeScrollTop = treeRoot.scrollTop || 0;
    const prevTreeScrollLeft = treeRoot.scrollLeft || 0;
    treeRoot.replaceChildren?.();
    if (vm.loadingStatus && !vm.status) {
      treeRoot.appendChild(el('div', 'gitdiff-tree-empty', '正在读取 Git 变更…'));
      return;
    }
    if (vm.statusError) {
      treeRoot.appendChild(el('div', 'gitdiff-tree-empty', vm.statusError));
      return;
    }
    if (vm.status?.gitMissing) {
      treeRoot.appendChild(el('div', 'gitdiff-tree-empty', '未在 PATH 中找到 git 可执行文件'));
      return;
    }
    if (vm.status && !vm.status.isRepo) {
      treeRoot.appendChild(el('div', 'gitdiff-tree-empty', '当前项目目录不是 Git 仓库'));
      return;
    }
    if (vm.status?.truncated) {
      treeRoot.appendChild(el('div', 'gitdiff-tree-notice', `共 ${vm.status.totalCount} 个变更文件，已展示前 ${vm.status.changes.length} 个`));
    }

    const groups = vm.groups || [];
    const totalVisible = groups.reduce((acc, g) => acc + g.count, 0);
    if (totalVisible === 0) {
      const hiddenUntrackedOnly = (vm.status?.changes?.length || 0) > 0 && !vm.showUntracked;
      treeRoot.appendChild(el(
        'div',
        'gitdiff-tree-empty',
        hiddenUntrackedOnly ? '当前已隐藏全部未跟踪文件（点击上方 ? 显示）' : '工作区干净，没有未提交变更',
      ));
      treeRoot.scrollTop = prevTreeScrollTop;
      treeRoot.scrollLeft = prevTreeScrollLeft;
      return;
    }

    const noteCountByPath = vm.noteCountByPath || new Map();

    const renderNodes = (container, nodes, depth) => {
      for (const node of nodes) {
        if (node.type === 'dir') {
          const isCollapsed = vm.collapsedDirs?.has(node.key);
          const row = el('button', 'gitdiff-dir-row');
          row.type = 'button';
          row.style.paddingLeft = `${8 + depth * 14}px`;
          row.title = node.fullPath;
          row.append(
            el('span', 'gitdiff-caret', isCollapsed ? '▸' : '▾'),
            el('span', 'gitdiff-dir-name', node.name),
            el('span', 'gitdiff-dir-count', `${node.fileCount} 个文件`),
          );
          row.addEventListener('click', () => onToggleDir?.(node.key));
          container.appendChild(row);
          if (!isCollapsed) renderNodes(container, node.children, depth + 1);
        } else if (node.type === 'file') {
          const change = node.change;
          const row = el('button', 'gitdiff-file-row');
          row.type = 'button';
          row.dataset.status = change.status || 'modified';
          row.dataset.path = change.path;
          row.style.paddingLeft = `${8 + depth * 14}px`;
          row.title = change.oldPath ? `${change.oldPath} → ${change.path}` : change.path;
          if (vm.selectedPath === change.path) row.classList.add('is-selected');

          row.append(
            el('span', 'gitdiff-status-tag', STATUS_LETTERS[change.status] || 'M'),
            el('span', 'gitdiff-file-name', node.name),
          );
          if (!vm.groupByDir && node.dirLabel) {
            row.appendChild(el('span', 'gitdiff-file-dir', node.dirLabel));
          }
          const noteCount = noteCountByPath.get(change.path) || 0;
          if (noteCount > 0) {
            const badge = el('span', 'gitdiff-file-note-badge', String(noteCount));
            badge.title = `已有 ${noteCount} 条修改标注`;
            row.appendChild(badge);
          } else if (change.additions || change.deletions) {
            const stat = el('span', 'gitdiff-file-stat');
            if (change.additions) stat.appendChild(el('span', 'gitdiff-stat-add', `+${change.additions}`));
            if (change.deletions) stat.appendChild(el('span', 'gitdiff-stat-del', `-${change.deletions}`));
            row.appendChild(stat);
          }
          row.addEventListener('click', () => onSelectFile?.(change.path));
          container.appendChild(row);
        }
      }
    };

    for (const group of groups) {
      const groupWrap = el('div', 'gitdiff-group');
      const isCollapsed = vm.collapsedGroups?.has(group.id);
      const head = el('button', 'gitdiff-group-head');
      head.type = 'button';
      head.append(
        el('span', 'gitdiff-caret', isCollapsed ? '▸' : '▾'),
        el('span', '', group.title),
        el('span', 'gitdiff-group-count', `${group.count} 个文件`),
      );
      head.addEventListener('click', () => onToggleGroup?.(group.id));
      groupWrap.appendChild(head);
      if (!isCollapsed) renderNodes(groupWrap, group.nodes, 1);
      treeRoot.appendChild(groupWrap);
    }
    treeRoot.scrollTop = prevTreeScrollTop;
    treeRoot.scrollLeft = prevTreeScrollLeft;
  }

  function buildNoteCard(ann, number) {
    const card = el('div', 'gitdiff-note-card');
    card.dataset.annotationId = ann.id;
    const num = el('span', 'gitdiff-note-num', `#${number}`);
    const bodyCol = el('div', 'gitdiff-note-body');
    bodyCol.append(
      el('div', 'gitdiff-note-meta', formatAnnotationRange(ann)),
      el('div', 'gitdiff-note-text', ann.note),
    );
    const actions = el('div', 'gitdiff-note-actions');
    const editBtn = el('button', 'gitdiff-icon-btn', '编辑');
    editBtn.type = 'button';
    editBtn.addEventListener('click', () => onEditAnnotation?.(ann.id));
    const delBtn = el('button', 'gitdiff-icon-btn', '删除');
    delBtn.type = 'button';
    delBtn.addEventListener('click', () => onDeleteAnnotation?.(ann.id));
    actions.append(editBtn, delBtn);
    card.append(num, bodyCol, actions);
    return card;
  }

  function buildComposer(composer) {
    const slot = el('div', 'gitdiff-note-slot');
    const box = el('div', 'gitdiff-composer');
    const head = el('div', 'gitdiff-composer-head');
    const label = composer.editingId ? '编辑标注' : '添加修改标注';
    head.textContent = `${label} · ${composer.path}（${formatAnnotationRange(composer)}）`;

    const textarea = el('textarea');
    textarea.value = composer.text || '';
    textarea.placeholder = '写下要让 Agent 修改的内容…';
    textarea.setAttribute?.('aria-label', '修改标注内容');
    textarea.addEventListener('input', () => onComposerInput?.(textarea.value));
    textarea.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault?.();
        event.stopPropagation?.();
        onCancelComposer?.();
      } else {
        submitShortcut(event, saveBtn, () => onSaveComposer?.(textarea.value));
      }
    });

    const footer = el('div', 'gitdiff-composer-footer');
    footer.appendChild(el('span', 'gitdiff-composer-hint', 'Ctrl+Enter 保存 · Esc 取消'));
    const btns = el('div', 'gitdiff-composer-buttons');
    const cancelBtn = el('button', 'gitdiff-action-btn', '取消');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => onCancelComposer?.());
    const saveBtn = el('button', 'gitdiff-action-btn primary', '保存标注');
    saveBtn.type = 'button';
    saveBtn.addEventListener('click', () => onSaveComposer?.(textarea.value));
    btns.append(cancelBtn, saveBtn);
    footer.appendChild(btns);
    box.append(head, textarea, footer);
    slot.appendChild(box);
    return { slot, textarea };
  }

  function renderDiff(vm) {
    cancelRange();
    ensureBuilt();
    if (!built) return;
    const fileIndex = vm.selectedFileIndex ?? -1;
    const totalFiles = vm.totalFiles ?? 0;
    const totalHunks = vm.diffModel?.totalHunks ?? 0;
    const activeHunk = vm.activeHunkIndex ?? -1;

    // Header & toolbar sync
    if (vm.diff) {
      tabTitle.textContent = vm.diff.path;
      const relation = vm.diff.oldPath
        ? `${vm.diff.oldPath} → 当前版本`
        : `${vm.diff.baseLabel} ↔ ${vm.diff.currentLabel}`;
      const stats = [];
      if (vm.diff.additions) stats.push(`+${vm.diff.additions}`);
      if (vm.diff.deletions) stats.push(`-${vm.diff.deletions}`);
      tabSub.textContent = stats.length ? `(${relation} · ${stats.join(' ')})` : `(${relation})`;
      btnAnnotateFile.disabled = Boolean(vm.diff.binary);
    } else {
      tabTitle.textContent = vm.repoLabel || 'Git Diff';
      tabSub.textContent = '';
      btnAnnotateFile.disabled = true;
    }

    const hasPrevHunk = (totalHunks > 0 && activeHunk > 0) || fileIndex > 0;
    const hasNextHunk = (totalHunks > 0 && activeHunk < totalHunks - 1) || (fileIndex >= 0 && fileIndex < totalFiles - 1);
    btnPrevHunk.disabled = !hasPrevHunk;
    btnNextHunk.disabled = !hasNextHunk;
    btnPrevFile.disabled = totalFiles <= 1 || fileIndex <= 0;
    btnNextFile.disabled = totalFiles <= 1 || fileIndex < 0 || fileIndex >= totalFiles - 1;
    fileCounter.textContent = totalFiles > 0 ? `${Math.max(1, fileIndex + 1)}/${totalFiles} 个文件` : '0/0 个文件';
    hunkCounter.textContent = totalHunks > 0
      ? (activeHunk >= 0 ? `${activeHunk + 1}/${totalHunks} 处差异` : `${totalHunks} 处差异`)
      : '0 处差异';

    btnSideBySide.classList.toggle('is-on', vm.viewMode === 'side-by-side');
    btnUnified.classList.toggle('is-on', vm.viewMode === 'unified');
    wsSelect.value = vm.ignoreWhitespace || 'none';
    btnCollapseUnchanged.classList.toggle('is-on', Boolean(vm.collapseUnchanged));
    btnCollapseUnchanged.disabled = Boolean(vm.diff && !vm.diff.fullFile);
    btnSoftWrap.classList.toggle('is-on', Boolean(vm.softWrap));

    subhead.hidden = vm.viewMode !== 'side-by-side' || !vm.diff || vm.diff.binary || vm.diff.tooLarge;
    if (vm.diff) {
      subheadLeft.textContent = vm.diff.baseLabel || 'HEAD';
      subheadRight.textContent = vm.diff.currentLabel || '当前版本';
    }

    const prevBodyScrollTop = body.scrollTop || 0;
    const prevBodyScrollLeft = body.scrollLeft || 0;
    const preserveBodyScroll = Boolean(vm.diff?.path && vm.diff.path === lastRenderedDiffPath && !vm.loadingDiff);

    body.replaceChildren?.();

    if (vm.loadingDiff) {
      lastRenderedDiffPath = '';
      const box = el('div', 'gitdiff-empty-state');
      box.appendChild(el('span', '', '正在加载文件差异…'));
      body.appendChild(box);
      return;
    }
    if (vm.diffError) {
      lastRenderedDiffPath = '';
      const box = el('div', 'gitdiff-empty-state');
      box.append(el('strong', '', '加载差异失败'), el('span', '', vm.diffError));
      body.appendChild(box);
      return;
    }
    if (!vm.diff) {
      lastRenderedDiffPath = '';
      const box = el('div', 'gitdiff-empty-state');
      const hiddenUntrackedOnly = (vm.status?.changes?.length || 0) > 0 && !vm.showUntracked;
      const heading = vm.status?.gitMissing
        ? '未检测到 git'
        : vm.status && !vm.status.isRepo
          ? '当前目录不是 Git 仓库'
          : hiddenUntrackedOnly
            ? '当前筛选下没有可见变更文件'
            : totalFiles === 0
              ? '工作区没有未提交改动'
              : '从左侧选择一个文件查看变更';
      box.append(el('strong', '', heading), el('span', '', '支持行/多行拖拽标注，汇总后一键发送给当前 Agent。'));
      body.appendChild(box);
      return;
    }
    if (vm.diff.binary) {
      lastRenderedDiffPath = vm.diff.path || '';
      const box = el('div', 'gitdiff-empty-state');
      box.append(el('strong', '', vm.diff.path), el('span', '', vm.diff.notice || '暂不支持内联展示'));
      body.appendChild(box);
      return;
    }
    lastRenderedDiffPath = vm.diff.path || '';

    const fileAnnotations = (vm.annotations || [])
      .map((ann, globalIdx) => ({ ann, number: globalIdx + 1 }))
      .filter((entry) => entry.ann.path === vm.diff.path);

    const composer = vm.composer && vm.composer.path === vm.diff.path ? vm.composer : null;
    let composerTextarea = null;

    if (vm.diff.notice && !vm.diff.tooLarge) {
      body.appendChild(el('div', 'gitdiff-inline-notice', vm.diff.notice));
    }

    // File-level annotations (startLine === 0) appear at the top.
    const fileLevelNotes = fileAnnotations.filter((e) => !e.ann.startLine);
    if (fileLevelNotes.length > 0) {
      const slot = el('div', 'gitdiff-note-slot');
      for (const entry of fileLevelNotes) slot.appendChild(buildNoteCard(entry.ann, entry.number));
      body.appendChild(slot);
    }
    if (composer && !composer.startLine) {
      const builtComposer = buildComposer(composer);
      composerTextarea = builtComposer.textarea;
      body.appendChild(builtComposer.slot);
    }

    if (vm.diff.tooLarge) {
      const box = el('div', 'gitdiff-empty-state');
      box.append(el('strong', '', vm.diff.path), el('span', '', vm.diff.notice || '文件过大，已跳过内联展示（仍可点击上方“+ 标注文件”添加整文件标注）'));
      body.appendChild(box);
      focusComposer();
      return;
    }

    const rowsWrap = el('div', `gitdiff-rows mode-${vm.viewMode} ${vm.softWrap ? 'wrap-on' : 'wrap-off'}`);
    const baseRows = vm.diffModel?.rows || [];
    const renderRows = vm.viewMode === 'unified' ? buildUnifiedRows(baseRows) : baseRows;

    const annotatedRightLines = new Set();
    const annotatedLeftLines = new Set();
    const notesAfterRight = new Map();
    const notesAfterLeft = new Map();

    for (const entry of fileAnnotations) {
      if (!entry.ann.startLine) continue;
      const lo = entry.ann.startLine;
      const hi = entry.ann.endLine || lo;
      const targetSet = entry.ann.side === 'left' ? annotatedLeftLines : annotatedRightLines;
      const anchorMap = entry.ann.side === 'left' ? notesAfterLeft : notesAfterRight;
      for (let ln = lo; ln <= hi; ln++) targetSet.add(ln);
      if (!anchorMap.has(hi)) anchorMap.set(hi, []);
      anchorMap.get(hi).push(entry);
    }

    const appendLineNotesAndComposer = (oldLine, newLine) => {
      const attached = [];
      if (oldLine && notesAfterLeft.has(oldLine)) attached.push(...notesAfterLeft.get(oldLine));
      if (newLine && notesAfterRight.has(newLine)) attached.push(...notesAfterRight.get(newLine));
      if (attached.length > 0) {
        const slot = el('div', 'gitdiff-note-slot');
        for (const entry of attached) slot.appendChild(buildNoteCard(entry.ann, entry.number));
        rowsWrap.appendChild(slot);
      }
      if (composer && composer.startLine) {
        const anchorLine = composer.endLine || composer.startLine;
        const match = (composer.side === 'left' && oldLine === anchorLine)
          || (composer.side !== 'left' && newLine === anchorLine);
        if (match) {
          const builtComposer = buildComposer(composer);
          composerTextarea = builtComposer.textarea;
          rowsWrap.appendChild(builtComposer.slot);
        }
      }
    };

    const makePlusButton = (side, lineNo) => {
      const btn = el('button', 'gitdiff-ln-plus', '+');
      btn.type = 'button';
      btn.title = `在第 ${lineNo} 行添加修改标注（也可按住行号拖选多行）`;
      btn.setAttribute?.('aria-label', `在第 ${lineNo} 行添加修改标注`);
      btn.addEventListener('click', (event) => {
        event.stopPropagation?.();
        onOpenComposer?.({ side, startLine: lineNo, endLine: lineNo });
      });
      return btn;
    };

    for (const row of renderRows) {
      if (row.kind === 'collapsed') {
        const foldBtn = el('button', 'gitdiff-fold-row');
        foldBtn.type = 'button';
        foldBtn.title = `点击展开 ${row.count} 行未改动代码`;
        foldBtn.appendChild(el('span', 'gitdiff-fold-pill', `⌄ ${row.count} 行未改动`));
        foldBtn.addEventListener('click', () => onExpandBlock?.(row.id));
        rowsWrap.appendChild(foldBtn);
        continue;
      }
      if (row.kind === 'hunk-header') {
        const banner = el('div', 'gitdiff-hunk-banner', row.text);
        banner.dataset.hunkStart = String(row.hunkIndex);
        rowsWrap.appendChild(banner);
        continue;
      }

      if (vm.viewMode === 'side-by-side') {
        const elRow = el('div', 'gitdiff-row');
        if (row.isHunkStart) elRow.dataset.hunkStart = String(row.hunkIndex);
        if (row.hunkIndex >= 0 && row.hunkIndex === activeHunk) elRow.classList.add('is-active-hunk');
        if (row.left?.line) elRow.dataset.oldLine = String(row.left.line);
        if (row.right?.line) elRow.dataset.newLine = String(row.right.line);
        if ((row.left?.line && annotatedLeftLines.has(row.left.line))
          || (row.right?.line && annotatedRightLines.has(row.right.line))) {
          elRow.classList.add('has-annotation');
        }

        const leftClass = !row.left ? 'gitdiff-cell-empty'
          : row.changeType === 'modify' ? 'gitdiff-cell-modify'
            : row.changeType === 'delete' ? 'gitdiff-cell-delete' : '';
        const rightClass = !row.right ? 'gitdiff-cell-empty'
          : row.changeType === 'modify' ? 'gitdiff-cell-modify'
            : row.changeType === 'add' ? 'gitdiff-cell-add' : '';

        const leftCode = el('div', `gitdiff-code ${leftClass}`.trim());
        if (row.left) {
          appendCodeContent(leftCode, row.left.text, row.left.segments, 'gitdiff-word-modify', documentRef);
        }

        const leftLn = el('div', `gitdiff-ln ${leftClass}${row.left ? '' : ' is-empty'}`.trim());
        if (row.left?.line) {
          leftLn.dataset.line = String(row.left.line);
          leftLn.dataset.side = 'left';
          leftLn.append(makePlusButton('left', row.left.line), documentRef.createTextNode(String(row.left.line)));
        }

        const center = el('div', 'gitdiff-center');
        if (row.isHunkStart && vm.diff.hunks?.[row.hunkIndex]) {
          const hunk = vm.diff.hunks[row.hunkIndex];
          const hunkBtn = el('button', 'gitdiff-hunk-note-btn', '+');
          hunkBtn.type = 'button';
          hunkBtn.title = '标注整块改动';
          hunkBtn.setAttribute?.('aria-label', '标注整块改动');
          hunkBtn.addEventListener('click', (event) => {
            event.stopPropagation?.();
            if (hunk.newCount > 0) {
              onOpenComposer?.({ side: 'right', startLine: hunk.newStart, endLine: hunk.newStart + hunk.newCount - 1 });
            } else if (hunk.oldCount > 0) {
              onOpenComposer?.({ side: 'left', startLine: hunk.oldStart, endLine: hunk.oldStart + hunk.oldCount - 1 });
            }
          });
          center.appendChild(hunkBtn);
        }

        const rightLn = el('div', `gitdiff-ln ${rightClass}${row.right ? '' : ' is-empty'}`.trim());
        if (row.right?.line) {
          rightLn.dataset.line = String(row.right.line);
          rightLn.dataset.side = 'right';
          rightLn.append(makePlusButton('right', row.right.line), documentRef.createTextNode(String(row.right.line)));
        }

        const rightCode = el('div', `gitdiff-code ${rightClass}`.trim());
        if (row.right) {
          appendCodeContent(rightCode, row.right.text, row.right.segments, 'gitdiff-word-modify', documentRef);
        }

        elRow.append(leftCode, leftLn, center, rightLn, rightCode);
        rowsWrap.appendChild(elRow);
        appendLineNotesAndComposer(row.left?.line || 0, row.right?.line || 0);
      } else {
        // Unified row
        const elRow = el('div', `gitdiff-row uni-${row.changeType}`);
        if (row.isHunkStart) elRow.dataset.hunkStart = String(row.hunkIndex);
        if (row.hunkIndex >= 0 && row.hunkIndex === activeHunk) elRow.classList.add('is-active-hunk');
        if (row.oldLine) elRow.dataset.oldLine = String(row.oldLine);
        if (row.newLine) elRow.dataset.newLine = String(row.newLine);
        if ((row.oldLine && annotatedLeftLines.has(row.oldLine))
          || (row.newLine && annotatedRightLines.has(row.newLine))) {
          elRow.classList.add('has-annotation');
        }

        const cellClass = row.changeType === 'add' ? 'gitdiff-cell-add'
          : row.changeType === 'delete' ? 'gitdiff-cell-delete' : '';
        const oldLn = el('div', `gitdiff-ln ${cellClass}${row.oldLine ? '' : ' is-empty'}`.trim());
        if (row.oldLine) {
          oldLn.dataset.line = String(row.oldLine);
          oldLn.dataset.side = 'left';
          oldLn.textContent = String(row.oldLine);
        }
        const newLn = el('div', `gitdiff-ln ${cellClass}${row.newLine ? '' : ' is-empty'}`.trim());
        if (row.newLine) {
          newLn.dataset.line = String(row.newLine);
          newLn.dataset.side = 'right';
          newLn.textContent = String(row.newLine);
        }
        const markCell = el('div', `gitdiff-uni-mark ${cellClass}`.trim());
        const targetSide = row.newLine ? 'right' : 'left';
        const targetLine = row.newLine || row.oldLine;
        if (targetLine) markCell.appendChild(makePlusButton(targetSide, targetLine));
        markCell.appendChild(documentRef.createTextNode(row.prefix || ' '));

        const codeCell = el('div', `gitdiff-code ${cellClass}`.trim());
        const wordCls = row.changeType === 'add' ? 'gitdiff-word-add' : 'gitdiff-word-delete';
        appendCodeContent(codeCell, row.text, row.segments, wordCls, documentRef);

        elRow.append(oldLn, newLn, markCell, codeCell);
        rowsWrap.appendChild(elRow);
        appendLineNotesAndComposer(row.oldLine || 0, row.newLine || 0);
      }
    }

    body.appendChild(rowsWrap);
    if (preserveBodyScroll) {
      body.scrollTop = prevBodyScrollTop;
      body.scrollLeft = prevBodyScrollLeft;
    } else {
      body.scrollTop = 0;
      body.scrollLeft = 0;
    }
    focusComposer();

    function focusComposer() {
      if (!composerTextarea) return;
      composerTextarea.focus?.({ preventScroll: true });
      composerTextarea.setSelectionRange?.(composerTextarea.value.length, composerTextarea.value.length);
    }
  }

  function renderSendBar(vm) {
    ensureBuilt();
    if (!built) return;
    const annotations = vm.annotations || [];
    sendbar.hidden = annotations.length === 0;
    if (annotations.length === 0) {
      popoverOpen = false;
      notePopover.hidden = true;
      return;
    }

    btnNoteCount.textContent = `已标注 ${annotations.length} 处 ${popoverOpen ? '▾' : '▴'}`;
    if (generalInput.value !== (vm.generalInstruction || '')) {
      generalInput.value = vm.generalInstruction || '';
    }

    // Target session selector
    targetSelect.replaceChildren?.();
    const targets = vm.targetSessions || [];
    if (vm.targetUnavailable) {
      const missingOpt = el('option', '', '原目标会话已关闭，请重新选择');
      missingOpt.value = '__unavailable__';
      missingOpt.disabled = true;
      targetSelect.appendChild(missingOpt);
    }
    if (targets.length === 0) {
      const opt = el('option', '', '仅复制标注指令（无已打开会话）');
      opt.value = '__copy__';
      targetSelect.appendChild(opt);
      targetSelect.value = vm.targetUnavailable ? '__unavailable__' : '__copy__';
    } else {
      for (const item of targets) {
        const opt = el('option', '', item.label);
        opt.value = item.key;
        targetSelect.appendChild(opt);
      }
      const copyOpt = el('option', '', '仅复制标注指令');
      copyOpt.value = '__copy__';
      targetSelect.appendChild(copyOpt);
      targetSelect.value = vm.targetUnavailable ? '__unavailable__' : (vm.selectedTargetKey ?? targets[0].key);
    }

    btnDispatch.disabled = Boolean(vm.dispatching || vm.targetUnavailable);
    btnDispatch.textContent = vm.dispatching ? '正在处理…' : (vm.dispatchLabel || `发给 Agent (${annotations.length})`);

    // Popover list
    popoverList.replaceChildren?.();
    annotations.forEach((ann, idx) => {
      const item = el('div', 'gitdiff-note-popover-item');
      const num = el('span', 'gitdiff-note-num', `#${idx + 1}`);
      const main = el('div', 'gitdiff-note-popover-main');
      main.append(
        el('div', 'gitdiff-note-popover-loc', `${ann.path} · ${formatAnnotationRange(ann)}`),
        el('div', 'gitdiff-note-popover-txt', ann.note),
      );
      const del = el('button', 'gitdiff-icon-btn', '×');
      del.type = 'button';
      del.title = '删除此标注';
      del.addEventListener('click', (event) => {
        event.stopPropagation?.();
        onDeleteAnnotation?.(ann.id);
      });
      item.addEventListener('click', () => {
        popoverOpen = false;
        notePopover.hidden = true;
        onJumpToAnnotation?.(ann.id);
      });
      item.append(num, main, del);
      popoverList.appendChild(item);
    });
  }

  function scrollToHunk(hunkIndex) {
    const node = body?.querySelector?.(`[data-hunk-start="${hunkIndex}"]`);
    node?.scrollIntoView?.({ block: 'center', behavior: 'auto' });
  }

  function scrollToAnnotation(annotationId) {
    const node = body?.querySelector?.(`[data-annotation-id="${annotationId}"]`);
    node?.scrollIntoView?.({ block: 'center', behavior: 'auto' });
  }

  function revealSelectedFile() {
    const node = treeRoot?.querySelector?.('.gitdiff-file-row.is-selected');
    node?.scrollIntoView?.({ block: 'nearest', behavior: 'auto' });
  }

  function render(vm) {
    renderTree(vm);
    renderDiff(vm);
    renderSendBar(vm);
  }

  function stop() {
    cancelDrags();
    lastRenderedDiffPath = '';
    built = false;
    while (cleanupListeners.length) cleanupListeners.pop()();
  }

  return {
    render,
    renderTree,
    renderSendBar,
    scrollToHunk,
    scrollToAnnotation,
    revealSelectedFile,
    cancelDrags,
    stop,
  };
}
