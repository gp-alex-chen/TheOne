import { dirIdentity, leafOf } from '../utils.js';
import { isActiveSession, resolveLiveSessionToken } from './identity.js';
import { providerDisplayName } from '../agents/capabilities.js';
import { formatProjectUsage, formatProjectUsageTitle } from '../usage/format.js';
import { paintProviderStatusIcon, renderProviderBadge } from './provider-icons.js';
import { beginReferenceDrag, endReferenceDrag, isDraggableReferenceProvider } from './reference-drag.js';
import {
  sessionPresentation,
  sidebarIndicator,
  paintSessionIndicator,
  syncSessionRowTitle,
  projectNavigationStats,
  shouldFoldSession,
} from './presentation.js';
import { renderSidebar, clearSidebar } from './sidebar.js';
import { selectNavigation } from './navigation.js';
import { createSearchWindow } from './search-window.js';
import { mountReviewConnections, updateReviewConnections, disposeReviewConnections } from '../reviews/flow.js';

// Normalize paths once per render. Prefer exact paths, then the first
// matching Windows alias, even while project requests finish out of order.
function projectUsageLookup(usageByProject) {
  const byIdentity = new Map();
  for (const [dir, summary] of usageByProject || []) {
    const identity = dirIdentity(dir);
    if (!byIdentity.has(identity)) byIdentity.set(identity, summary);
  }
  return (dir, identity) => usageByProject?.has(dir) ? usageByProject.get(dir) : byIdentity.get(identity);
}

function visibleIDs(items, state, identity, agentController, isOpened) {
  const visible = new Set();
  const openParents = new Set();
  for (const item of items) {
    if (shouldFoldSession({state, id: item.id, dir: identity, classification: agentController.classifyAgent(item.id, item.provider)})) continue;
    visible.add(item.id);
    if (isOpened(item)) openParents.add(item.id);
  }
  for (const item of items) {
    if (openParents.has(item.reviewParentId)) visible.add(item.id);
    if (item.reviewParentId && visible.has(item.id)) visible.add(item.reviewParentId);
  }
  return visible;
}

const bindings = new WeakMap();
const rowEvents = ['click', 'keydown', 'contextmenu', 'dragstart', 'dragend'];

function bindRows(root, actions) {
  let binding = bindings.get(root);
  if (!binding) {
    binding = {handle: event => handleRow(event, binding)};
    for (const type of rowEvents) root.addEventListener(type, binding.handle);
    bindings.set(root, binding);
  }
  Object.assign(binding, actions);
}

export function disposeSessionList(root) {
  const binding = bindings.get(root);
  if (!binding) return;
  for (const type of rowEvents) root.removeEventListener(type, binding.handle);
  bindings.delete(root);
  root.classList.remove('search-window');
  disposeReviewConnections(root);
  clearSidebar(root);
}

function handleRow(event, {rows, onOpen, onClose, onContextMenu}) {
  const item = event.target.closest('.session-item');
  if (!item || item.inert) return;
  const row = rows.get(item.dataset.id);
  if (!row) return;
  const {session, provider, canOpenMenu} = row;
  if (event.type === 'dragstart') return beginReferenceDrag(session, event);
  if (event.type === 'dragend') return endReferenceDrag(event);
  if (event.type === 'keydown' && event.target !== item) return;
  const more = event.target.closest('.s-more');
  const close = event.target.closest('.s-close');
  if (event.type === 'click' && close) {
    event.stopPropagation();
    if (!close.hidden) return onClose(session.id);
    return;
  }
  const shortcut = event.type === 'keydown' && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'));
  if (event.type === 'contextmenu' || more || shortcut) {
    event.preventDefault();
    if (more && event.type === 'click') event.stopPropagation();
    if (!canOpenMenu) return;
    let {clientX: x, clientY: y} = event;
    if (event.type !== 'contextmenu') {
      const rect = (more || item).getBoundingClientRect?.();
      x = rect ? rect.left + (more ? 0 : 20) : x ?? 40;
      y = rect ? rect.bottom + 2 : y ?? 40;
    }
    onContextMenu(x, y, {
      type: 'session', id: session.id, dir: session.dir, name: session.name, provider,
      ...(session.reviewParentId ? {reviewParentId: session.reviewParentId} : {}),
      ...(session.reviewId ? {reviewId: session.reviewId} : {}),
      ...(session.deletionPending ? {deletionPending: true} : {}),
      ...(session.temporary ? { temporary: true } : {}),
    });
    return;
  }
  if (event.type === 'keydown') {
    if (!['Enter', ' '].includes(event.key)) return;
    event.preventDefault();
  }
  if (!session.reviewContext) return onOpen(session);
}

export function renderSessionList({
  listRoot,
  list = [],
  projects = [],
  favoriteProjects = [],
  state,
  agentController,
  el,
  onStartNew,
  onToggleGroup,
  onOpen,
  onClose,
  onContextMenu,
  usageByProject,
  searchQuery = '',
  openedOnly = false,
  isOpened = item => Boolean(resolveLiveSessionToken(state, item.id)),
  historyIncomplete = false,
}) {
  const { orderedGroups, labels } = selectNavigation(list, {
    projects, favoriteProjects, searchQuery, openedOnly, isOpened,
  });
  const forceExpanded = Boolean(searchQuery || openedOnly);
  const readWindow = createSearchWindow(listRoot, orderedGroups, searchQuery);
  let mounted = readWindow ? readWindow() : orderedGroups;
  let projectStats;

  function paint(folding = null) {
    const projectUsage = projectUsageLookup(usageByProject ?? state.usageByProject);
    const rows = new Map();
    const groups = mounted.map(({identity, dir, projectDir, items, favorite, top, inset}) => {
      const collapsed = !forceExpanded && state.collapsedDirs.has(identity);
      const shown = collapsed && visibleIDs(items, state, identity, agentController, isOpened);
      const sessions = [];
      for (const session of items) {
        const folded = collapsed && !shown.has(session.id);
        if (folded && folding !== identity) continue;
        const provider = session.provider || 'claude';
        const row = {
          session, provider, folded,
          providerName: providerDisplayName(state, provider),
          draggable: isDraggableReferenceProvider(provider) && !session.reviewContext && !session.temporary && !session.deletionPending,
          canOpenMenu: !session.reviewContext && (!session.temporary || provider === 'antigravity' || Boolean(session.reviewId)),
        };
        sessions.push(row);
        rows.set(session.id, row);
      }
      const startDir = projectDir || dir;
      const summary = projectUsage(dir, identity);
      const label = labels.get(identity);
      return {
        identity, startDir, label, favorite, collapsed, forceExpanded, sessions, top, inset,
        folderTitle: favorite ? '已收藏项目' : (projectDir ? '项目文件夹' : '会话目录'),
        usage: formatProjectUsage(summary), usageTitle: formatProjectUsageTitle(summary),
        start: event => onStartNew(startDir, event),
        toggle: head => onToggleGroup(identity, head.parentNode),
        menu: (x, y) => onContextMenu(x, y, {type: 'directory', dir: startDir, favorite}),
      };
    });
    bindRows(listRoot, {rows, onOpen, onClose, onContextMenu});
    renderSidebar(listRoot, groups, el);
    mountReviewConnections({listRoot, state, agentController});
    updateNavigationPresentation({listRoot, state, agentController, projectStats, historyIncomplete});
  }

  function refresh(incomplete, folding) {
    historyIncomplete = incomplete;
    projectStats = projectNavigationStats(list, state, {
      identify: dirIdentity, classify: id => agentController.classifyAgent(id),
    });
    paint(folding);
  }

  function refreshViewport() {
    const next = readWindow?.();
    if (!next) return false;
    mounted = next;
    paint();
    return true;
  }

  refresh(historyIncomplete);
  return {snapshot: list, refresh, refreshViewport};
}

export function syncActiveRow(item, state) {
  const active = isActiveSession(state, item.dataset.id);
  item.classList.toggle('active', active);
  item.setAttribute('aria-current', String(active));
}

export function updateNavigationPresentation({ listRoot, state, agentController, projectStats, historyIncomplete = false }) {
  for (const item of listRoot.querySelectorAll('.session-item')) {
    const info = sessionPresentation(state, item.dataset.id, agentController.classifyAgent(item.dataset.id, item.dataset.provider));
    const deletionPending = item.dataset.deletionPending === 'true';
    paintSessionIndicator(item.querySelector('.s-indicator'), sidebarIndicator(info, { deletionPending }));
    syncSessionRowTitle(item, info, deletionPending);
    const badge = item.querySelector('.badge');
    if (badge) {
      if (badge.dataset) badge.dataset.deletionPending = String(deletionPending);
      if (agentController.repaintBadge) agentController.repaintBadge(badge);
      else {
        const name = item.dataset.providerName;
        const note = item.dataset.temporary === 'true'
          ? badge.dataset.provider === 'antigravity' ? ' · 退出时确认保存后恢复' : ' · 临时终端，重启不自动恢复' : '';
        badge.title = name + ' · ' + (deletionPending ? '删除待核验' : info.statusText) + note;
        badge.setAttribute('role', 'img');
        badge.setAttribute('aria-label', badge.title);
        paintProviderStatusIcon(badge, badge.dataset.provider);
      }
    }
    item.classList.toggle('has-unread', info.unread);
    const folded = item.classList.contains('fold-hidden');
    const reviewContext = item.classList.contains('review-context');
    item.tabIndex = folded || reviewContext ? -1 : 0;
    item.inert = folded;
    const more = item.querySelector('.s-more');
    if (more) more.tabIndex = folded || more.hidden ? -1 : 0;
    const close = item.querySelector('.s-close');
    const exitedTemporary = item.dataset.exitedTemporary === 'true';
    const showClose = Boolean((info.live || exitedTemporary) && !reviewContext && !deletionPending);
    if (close) {
      close.hidden = !showClose;
      close.tabIndex = folded || !showClose ? -1 : 0;
    }
    const actions = item.querySelector('.s-actions');
    if (actions) actions.hidden = (!more || more.hidden) && (!close || close.hidden);
    item.setAttribute('aria-hidden', String(folded));
    syncActiveRow(item, state);
  }
  for (const head of listRoot.querySelectorAll('.group-head')) {
    const group = head.parentNode;
    const info = projectStats.get(dirIdentity(head.dataset.dir)) || { total: 0, opened: 0, attention: 0, unread: 0 };
    const count = head.querySelector('.group-count');
    if (count) {
      count.textContent = historyIncomplete ? info.opened + ' 开' : info.opened + '/' + info.total;
      count.title = historyIncomplete ? '历史未完整载入；当前已打开 ' + info.opened + ' 个会话'
        : '已打开 ' + info.opened + ' / 已知会话 ' + info.total + '（当前来源及保留的已打开会话，不含归档；不随搜索变化）';
    }
    const collapsed = group.classList.contains('collapsed');
    head.setAttribute('aria-expanded', String(!collapsed));
    const attention = group.querySelector('.group-attention');
    if (attention) {
      attention.textContent = [info.attention ? info.attention + ' 待处理' : '', info.unread ? info.unread + ' 未读' : ''].filter(Boolean).join(' · ');
      attention.hidden = !collapsed || (!info.attention && !info.unread);
    }
  }
  updateReviewConnections(listRoot);
  syncTruncatedSessionNames(listRoot);
}

function measureSecondLineFade(node) {
  const createRange = node.ownerDocument?.createRange;
  const box = node.getBoundingClientRect?.();
  if (typeof createRange !== 'function' || !box || !Number.isFinite(box.width) || !Number.isFinite(box.height)
    || box.width <= 0 || box.height <= 0) {
    return null;
  }
  const range = createRange.call(node.ownerDocument);
  range.selectNodeContents(node);
  const rects = range.getClientRects?.() || [];
  const lineSplit = box.height * 0.5;
  let lineLeft = Infinity;
  let lineRight = 0;
  for (const rect of rects) {
    if (!rect || rect.width <= 0 || rect.height <= 0) continue;
    const midY = (rect.top + rect.bottom) / 2 - box.top;
    if (midY < lineSplit || midY > box.height + 1) continue;
    const left = Math.max(0, rect.left - box.left);
    const right = Math.min(box.width, rect.right - box.left);
    if (right <= left) continue;
    if (left < lineLeft) lineLeft = left;
    if (right > lineRight) lineRight = right;
  }
  if (!Number.isFinite(lineLeft) || lineRight <= lineLeft) return null;
  const lineWidth = lineRight - lineLeft;
  const fadeWidth = Math.min(42, lineWidth * 0.6);
  const fadeEnd = lineRight;
  const fadeStart = Math.max(lineLeft, fadeEnd - fadeWidth);
  return {
    start: `${Number(fadeStart.toFixed(2))}px`,
    end: `${Number(fadeEnd.toFixed(2))}px`,
  };
}

export function syncTruncatedSessionNames(listRoot) {
  const nodes = listRoot?.querySelectorAll?.('.s-name-text') || [];
  const states = [];
  for (const node of nodes) {
    // Expanding a group refreshes its titles after removing fold-hidden.
    if (node.closest?.('.fold-hidden')) continue;
    const clientHeight = node.clientHeight;
    const scrollHeight = node.scrollHeight;
    if (!Number.isFinite(clientHeight) || !Number.isFinite(scrollHeight) || clientHeight <= 0) {
      states.push([node, false, null]);
      continue;
    }
    const truncated = scrollHeight > clientHeight + 1;
    states.push([node, truncated, truncated ? measureSecondLineFade(node) : null]);
  }
  for (const [node, truncated, fade] of states) {
    node.classList?.toggle?.('is-truncated', truncated);
    if (truncated && fade) {
      node.style?.setProperty?.('--s-fade-start', fade.start);
      node.style?.setProperty?.('--s-fade-end', fade.end);
    } else {
      node.style?.removeProperty?.('--s-fade-start');
      node.style?.removeProperty?.('--s-fade-end');
    }
  }
}

export function updateProjectUsageLabels({ listRoot, usageByProject }) {
  const projectUsage = projectUsageLookup(usageByProject);
  for (const head of listRoot.querySelectorAll('.group-head')) {
    const identity = dirIdentity(head.dataset.dir || '');
    const usage = head.querySelector?.('.group-usage');
    if (!usage) continue;
    const summary = projectUsage(head.dataset.dir || '', identity);
    const usageText = formatProjectUsage(summary);
    const title = formatProjectUsageTitle(summary);
    if (usage.textContent !== usageText) usage.textContent = usageText;
    if (usage.hidden !== !usageText) usage.hidden = !usageText;
    if (usage.title !== title) usage.title = title;
  }
}

export function renderHiddenSessions({
  hiddenPanel,
  list,
  el,
  onRestore,
  emptyMessage = '（无归档会话）',
}) {
  hiddenPanel.innerHTML = '';
  if (!list.length) {
    hiddenPanel.appendChild(el('div', 'hidden-item', emptyMessage));
    return;
  }
  for (const session of list) {
    const row = el('div', 'hidden-item');
    const name = el('span', 'h-name', session.name);
    name.title = session.dir;
    row.append(name, renderProviderBadge({ provider: session.provider || 'claude', el }),
      el('span', 'h-dir', leafOf(session.dir)));
    const restore = el('button', '', '恢复');
    restore.title = '在列表中重新显示此会话';
    restore.addEventListener('click', () => onRestore(session));
    row.appendChild(restore);
    hiddenPanel.appendChild(row);
  }
}
