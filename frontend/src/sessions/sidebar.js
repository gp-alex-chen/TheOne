import { folderIcon, plusIcon } from './sidebar-icons.js';

// Keep the same heading, focus and menu trigger when only its rows change.
const headings = new WeakMap();
const renderedRows = new WeakMap();

// Replacing a focused row with itself blurs it. When the window shifts,
// detach only outgoing nodes and leave the overlapping siblings connected.
function syncChildren(parent, children) {
  if (children.length === parent.children.length && children.every((node, i) => parent.children[i] === node)) return;
  if (!parent.children.length || !children.length || !parent.insertBefore) {
    parent.replaceChildren(...children);
    return;
  }
  const keep = new Set(children);
  for (const child of [...parent.children]) if (!keep.has(child)) child.remove();
  for (const [i, child] of children.entries()) {
    if (parent.children[i] !== child) parent.insertBefore(child, parent.children[i] || null);
  }
}

export function clearSidebar(root) {
  root.replaceChildren();
}

export function renderSidebar(root, groups, el) {
  const previous = new Map();
  for (const node of root.children) {
    const entry = headings.get(node);
    if (entry) previous.set(entry.data.identity, entry);
  }
  const nodes = groups.map(group => {
    const entry = previous.get(group.identity) || createGroup(el);
    entry.data = group;
    const {node, head, name, folder, plus, usage, body} = entry;
    node.style.top = group.top || '';
    body.style.paddingTop = group.inset || '';
    node.classList.toggle('collapsed', group.collapsed);
    head.dataset.dir = group.identity;
    head.dataset.collapseLocked = String(group.forceExpanded);
    head.dataset.favorite = String(group.favorite);
    folder.classList.toggle('favorite', group.favorite);
    folder.title = group.folderTitle;
    if (name.textContent !== group.label) name.textContent = group.label;
    name.title = group.startDir;
    if (usage.textContent !== group.usage) usage.textContent = group.usage;
    usage.hidden = !group.usage;
    usage.title = group.usageTitle;
    plus.title = '在 ' + group.startDir + ' 新建会话';
    plus.setAttribute('aria-label', '在「' + (group.label || '项目') + '」中新建会话');
    const existing = new Map();
    for (const child of body.children) {
      if (child.dataset.id) existing.set(child.dataset.id, child);
    }
    const rows = group.sessions.map(row => {
      const old = existing.get(row.session.id);
      const item = old && sameRow(renderedRows.get(old), row) ? old : createRow(row, group.identity, el);
      item.classList.toggle('fold-hidden', row.folded);
      return item;
    });
    syncChildren(body, rows);
    return node;
  });
  syncChildren(root, nodes);
}

function createGroup(el) {
  const node = el('div', 'group');
  const head = el('div', 'group-head');
  const folder = el('span', 'folder-icon');
  const name = el('span', 'group-name');
  const count = el('span', 'group-count');
  const usage = el('span', 'group-usage');
  const plus = el('button', 'plus');
  const body = el('div', 'group-body');
  const entry = {node, head, name, folder, usage, plus, body};
  headings.set(node, entry);
  head.tabIndex = 0;
  head.setAttribute('role', 'button');
  folder.setAttribute('aria-hidden', 'true');
  folder.innerHTML = folderIcon;
  plus.type = 'button';
  plus.setAttribute('aria-haspopup', 'menu');
  plus.setAttribute('aria-expanded', 'false');
  plus.innerHTML = plusIcon;
  plus.addEventListener('click', event => {
    event.stopPropagation();
    return entry.data.start(event);
  });
  head.addEventListener('click', () => entry.data.toggle(head));
  head.addEventListener('contextmenu', event => {
    event.preventDefault();
    entry.data.menu(event.clientX, event.clientY);
  });
  head.addEventListener('keydown', event => {
    if (event.target !== head) return;
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault();
      const rect = head.getBoundingClientRect?.();
      entry.data.menu(rect ? rect.left + 20 : 40, rect ? rect.bottom + 2 : 40);
    } else if (['Enter', ' '].includes(event.key)) {
      event.preventDefault();
      entry.data.toggle(head);
    }
  });
  head.append(folder, name, count, usage, plus);
  node.append(head, body, el('div', 'group-attention'));
  return entry;
}

// Status, unread, active and fold state are refreshed independently.
function sameRow(previous, row) {
  if (!previous || previous.provider !== row.provider || previous.providerName !== row.providerName) return false;
  const a = previous.session;
  const b = row.session;
  return a.name === b.name && a.time === b.time && a.dir === b.dir && a.temporary === b.temporary
    && a.exitedTemporary === b.exitedTemporary && a.reviewId === b.reviewId && a.reviewParentId === b.reviewParentId
    && a.reviewContext === b.reviewContext && a.deletionPending === b.deletionPending;
}

function createRow(row, identity, el) {
  const {session, provider, providerName, canOpenMenu, draggable} = row;
  const item = el('div', 'session-item');
  renderedRows.set(item, {provider, providerName, session: {...session}});
  Object.assign(item.dataset, {
    id: session.id, provider, providerName, dir: identity,
    name: session.name || '', time: session.time || '', rawDir: session.dir || '',
    temporary: String(Boolean(session.temporary)), exitedTemporary: String(Boolean(session.exitedTemporary)),
    deletionPending: String(Boolean(session.deletionPending)),
  });
  if (session.reviewParentId) {
    item.classList.add('review-session');
    item.dataset.reviewParentId = session.reviewParentId;
    if (session.reviewId) item.dataset.reviewId = session.reviewId;
  }
  if (session.reviewContext) item.classList.add('review-context');
  else item.setAttribute('role', 'button');
  item.draggable = draggable;
  const name = el('div', 's-name');
  const badge = el('span', 'badge idle', '●');
  Object.assign(badge.dataset, {id: session.id, provider, temporary: item.dataset.temporary});
  const indicator = el('span', 's-indicator');
  indicator.setAttribute('aria-hidden', 'true');
  const actions = el('span', 's-actions');
  const more = el('button', 's-more', '⋯');
  more.type = 'button';
  more.hidden = !canOpenMenu;
  more.setAttribute('aria-label', '更多操作 ' + session.name);
  more.title = '更多操作（审核 / 重命名 / 归档）';
  const close = el('button', 's-close', '×');
  close.type = 'button';
  close.setAttribute('aria-label', '关闭会话 ' + session.name);
  close.title = '关闭此终端连接';
  actions.append(more, close);
  name.append(badge, el('span', 's-name-text', session.name), indicator, actions);
  item.appendChild(name);
  return item;
}
