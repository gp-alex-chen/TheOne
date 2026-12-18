function splitPath(filePath) {
  return String(filePath || '').replaceAll('\\', '/').split('/').filter(Boolean);
}

function compareName(a, b) {
  return a.localeCompare(b, 'en', { sensitivity: 'base', numeric: true });
}

function insertPath(root, change) {
  const parts = splitPath(change.path);
  if (!parts.length) return;
  let current = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i];
    let child = current.dirs.get(seg);
    if (!child) {
      child = {
        name: seg,
        fullPath: parts.slice(0, i + 1).join('/'),
        dirs: new Map(),
        files: [],
      };
      current.dirs.set(seg, child);
    }
    current = child;
  }
  current.files.push({
    type: 'file',
    key: change.path,
    path: change.path,
    name: parts[parts.length - 1],
    dirLabel: parts.length > 1 ? parts.slice(0, -1).join('/') : '',
    change,
  });
}

function finalizeDirNode(node, groupId, compact = true) {
  let active = node;
  let displayName = active.name;
  while (compact && active.files.length === 0 && active.dirs.size === 1) {
    const [onlyChild] = active.dirs.values();
    displayName = displayName + '/' + onlyChild.name;
    active = onlyChild;
  }

  const dirChildren = [...active.dirs.values()]
    .sort((a, b) => compareName(a.name, b.name))
    .map((child) => finalizeDirNode(child, groupId, compact));
  const fileChildren = [...active.files]
    .sort((a, b) => compareName(a.name, b.name));

  const fileCount = dirChildren.reduce((sum, item) => sum + item.fileCount, 0) + fileChildren.length;
  return {
    type: 'dir',
    key: `${groupId}:${active.fullPath}`,
    name: displayName,
    fullPath: active.fullPath,
    fileCount,
    children: [...dirChildren, ...fileChildren],
  };
}

function buildGroupNodes(changes, groupId, { groupByDir = true, compactDirs = true } = {}) {
  if (!changes.length) return [];
  if (!groupByDir) {
    return [...changes]
      .sort((a, b) => compareName(a.path, b.path))
      .map((change) => {
        const parts = splitPath(change.path);
        return {
          type: 'file',
          key: change.path,
          path: change.path,
          name: parts[parts.length - 1] || change.path,
          dirLabel: parts.length > 1 ? parts.slice(0, -1).join('/') : '',
          change,
        };
      });
  }

  const root = { name: '', fullPath: '', dirs: new Map(), files: [] };
  for (const change of changes) insertPath(root, change);

  const dirChildren = [...root.dirs.values()]
    .sort((a, b) => compareName(a.name, b.name))
    .map((child) => finalizeDirNode(child, groupId, compactDirs));
  const fileChildren = [...root.files]
    .sort((a, b) => compareName(a.name, b.name));
  return [...dirChildren, ...fileChildren];
}

export function buildChangeGroups(changes = [], options = {}) {
  const { groupByDir = true, showUntracked = true, compactDirs = true } = options;
  const list = Array.isArray(changes) ? changes : [];
  const tracked = [];
  const untracked = [];
  for (const item of list) {
    if (!item?.path) continue;
    if (item.untracked || item.status === 'untracked') untracked.push(item);
    else tracked.push(item);
  }

  const groups = [];
  if (tracked.length > 0 || !showUntracked || untracked.length === 0) {
    groups.push({
      id: 'tracked',
      title: '更改',
      count: tracked.length,
      nodes: buildGroupNodes(tracked, 'tracked', { groupByDir, compactDirs }),
    });
  }
  if (showUntracked && untracked.length > 0) {
    groups.push({
      id: 'untracked',
      title: '未跟踪的文件',
      count: untracked.length,
      nodes: buildGroupNodes(untracked, 'untracked', { groupByDir, compactDirs }),
    });
  }
  return groups;
}

export function collectAllDirKeys(groups = []) {
  const keys = [];
  const walk = (nodes) => {
    for (const node of nodes || []) {
      if (node.type === 'dir') {
        keys.push(node.key);
        walk(node.children);
      }
    }
  };
  for (const group of groups) walk(group.nodes);
  return keys;
}

export function flattenGroupFiles(groups = []) {
  const files = [];
  const walk = (nodes) => {
    for (const node of nodes || []) {
      if (node.type === 'file') files.push(node.change);
      else if (node.type === 'dir') walk(node.children);
    }
  };
  for (const group of groups) walk(group.nodes);
  return files;
}
