import { dirIdentity } from '../utils.js';
import { retainReviewParents } from '../reviews/hierarchy.js';
import { orderProjectGroups } from './order.js';

function projectLabels(groups) {
  const labels = new Map();
  const byName = new Map();
  for (const group of groups) {
    if (!group.identity) {
      labels.set(group.identity, '未指定项目');
      continue;
    }
    const dir = group.projectDir || group.dir;
    const parts = dir.trim().replaceAll('\\', '/').split('/').filter(Boolean);
    const leaf = /^[A-Za-z]:\/$/.test(dir.trim().replaceAll('\\', '/')) ? dir : parts.at(-1) || dir;
    const entry = { identity: group.identity, dir, leaf, parents: parts.slice(0, -1) };
    const key = leaf.toLowerCase();
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(entry);
  }
  for (const entries of byName.values()) {
    for (const entry of entries) {
      let label = entry.leaf;
      if (entries.length > 1) {
        // Use the shortest parent suffix that distinguishes this directory.
        let qualifier = entry.dir;
        for (let depth = 1; depth <= entry.parents.length; depth++) {
          const suffix = entry.parents.slice(-depth).join('/');
          if (entries.every(other => other === entry
            || other.parents.slice(-depth).join('/').toLowerCase() !== suffix.toLowerCase())) {
            qualifier = suffix;
            break;
          }
        }
        label += ' · ' + qualifier;
      }
      labels.set(entry.identity, label);
    }
  }
  return labels;
}

export function groupSessionsByProject(list, { projects = [], favoriteProjects = [] } = {}) {
  const groups = new Map();
  for (const session of list) {
    const identity = dirIdentity(session.dir);
    if (!groups.has(identity)) {
      groups.set(identity, {
        identity,
        dir: session.dir,
        projectDir: null,
        items: [],
      });
    }
    groups.get(identity).items.push(session);
  }
  for (const projectDir of Array.isArray(projects) ? projects : []) {
    const identity = dirIdentity(projectDir);
    const existing = groups.get(identity);
    if (existing) {
      if (!existing.projectDir) existing.projectDir = projectDir;
      continue;
    }
    groups.set(identity, {
      identity,
      dir: projectDir,
      projectDir,
      items: [],
    });
  }

  const orderedGroups = orderProjectGroups(groups.values(), favoriteProjects, { identify: dirIdentity });
  return { orderedGroups, labels: projectLabels(orderedGroups) };
}

export function matchesSearch(session, query) {
  return !query || String(session.name || '').toLocaleLowerCase().includes(query)
    || String(session.dir || '').toLocaleLowerCase().includes(query);
}

// Search the ordered history, including unmounted rows. A matching review
// always keeps its parent, even if the parent did not match the query.
export function selectNavigation(snapshot, { projects, favoriteProjects, searchQuery, openedOnly, isOpened }) {
  if (!searchQuery && !openedOnly) return groupSessionsByProject(snapshot, { projects, favoriteProjects });
  const opened = openedOnly && new Set(snapshot.filter(isOpened).map(session => session.id));
  const filtered = snapshot.filter(session => {
    if (opened && !opened.has(session.id) && !opened.has(session.reviewParentId)) return false;
    return matchesSearch(session, searchQuery);
  });
  const visible = filtered.some(item => item.reviewParentId) ? retainReviewParents(snapshot, filtered) : filtered;
  const dirs = openedOnly && new Set(visible.map(session => dirIdentity(session.dir)));
  return groupSessionsByProject(visible, {
    projects: projects.filter(dir => (!searchQuery || dir.toLocaleLowerCase().includes(searchQuery)) && (!dirs || dirs.has(dirIdentity(dir)))),
    favoriteProjects,
  });
}
