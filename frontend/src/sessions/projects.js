import {dirIdentity, leafOf} from '../utils.js';

export function createSessionProjects({
  state, backend, addProjectButton, setStatus, getGeneration,
  hasLoadedSessions, renderHistory, renderNavigation, syncArchiveView, hasOpenSessionInDirectory,
}) {
  let addProjectBound = false;
  let favoritesVersion = 0;
  const pendingFavorites = new Map();

  function importedDirectories() {
    return new Set(state.projects.map(dirIdentity).filter(Boolean));
  }

  async function loadList(key, read, label, isCurrent) {
    let rows, failure;
    try {
      rows = await read();
    } catch (error) {
      failure = label + ': ' + error;
    }
    if (!isCurrent()) return false;
    if (!failure || key === 'projects') state[key] = Array.isArray(rows) ? rows : [];
    if (hasLoadedSessions()) renderHistory();
    else if (key === 'projects') renderNavigation();
    if (key === 'projects') syncArchiveView();
    if (failure) setStatus(failure, 'warn');
    return !failure;
  }

  function loadProjects(isCurrent = () => true) {
    return loadList('projects', () => backend?.ListProjects?.(), '加载项目失败', isCurrent);
  }

  async function loadProjectFavorites(isCurrent = () => true) {
    // A write while the initial read is pending invalidates the whole snapshot.
    // Re-read to retain unrelated favorites that haven't reached the UI yet.
    const lifecycle = getGeneration();
    const active = () => lifecycle === getGeneration() && isCurrent();
    while (active()) {
      const version = favoritesVersion;
      const loaded = await loadList('projectFavorites', () => backend?.ListProjectFavorites?.(), '加载项目收藏失败',
        () => active() && version === favoritesVersion);
      if (version === favoritesVersion) return loaded;
    }
    return false;
  }

  async function addProjectFromChooser() {
    if (typeof backend?.ChooseProjectDir !== 'function') return;
    const lifecycle = getGeneration();
    let dir;
    try {
      dir = await backend.ChooseProjectDir();
      if (lifecycle !== getGeneration()) return;
    } catch (error) {
      if (lifecycle !== getGeneration()) return;
      setStatus('选择项目目录失败: ' + error, 'warn');
      return;
    }
    if (dir === '' || dir === undefined || dir === null) return;
    if (typeof backend?.AddProject !== 'function') return;
    try {
      await backend.AddProject(dir);
      if (lifecycle !== getGeneration()) return;
      if (await loadProjects(() => lifecycle === getGeneration())) {
        state.collapseAllDone = true;
        state.collapsedDirs.delete(dirIdentity(dir));
        renderNavigation();
        setStatus('已导入文件夹: ' + leafOf(dir), 'ok');
      }
    } catch (error) {
      if (lifecycle !== getGeneration()) return;
      setStatus('添加项目失败: ' + error, 'warn');
    }
  }

  function bindProjectButton() {
    if (addProjectBound || !addProjectButton || typeof addProjectButton.addEventListener !== 'function') return;
    addProjectBound = true;
    addProjectButton.addEventListener('click', addProjectFromChooser);
    return () => {
      addProjectButton.removeEventListener('click', addProjectFromChooser);
      addProjectBound = false;
    };
  }

  async function removeProject(target) {
    const identity = dirIdentity(target.dir);
    if (!importedDirectories().has(identity)) return false;
    if (typeof backend.DeleteProject !== 'function') {
      setStatus('移除项目功能不可用', 'warn');
      return false;
    }
    const lifecycle = getGeneration();
    try {
      await backend.DeleteProject(target.dir);
      if (lifecycle !== getGeneration()) return false;
      favoritesVersion++;
      pendingFavorites.delete(identity);
      state.projects = state.projects.filter(dir => dirIdentity(dir) !== identity);
      state.projectFavorites = state.projectFavorites.filter(dir => dirIdentity(dir) !== identity);
      renderHistory();
      syncArchiveView();
      const hasOpenSession = hasOpenSessionInDirectory(identity);
      setStatus('已移除项目: ' + leafOf(target.dir)
        + (hasOpenSession ? '（文件和已打开会话保留）' : '（文件保留）'), 'ok');
      return true;
    } catch (error) {
      if (lifecycle === getGeneration()) setStatus('移除项目失败: ' + error, 'warn');
      return false;
    }
  }

  async function toggleProjectFavorite(target) {
    if (typeof backend?.SetProjectFavorite !== 'function') {
      setStatus('项目收藏功能不可用', 'warn');
      return false;
    }
    const identity = dirIdentity(target.dir);
    const lifecycle = getGeneration();
    const request = {};
    pendingFavorites.set(identity, request);
    const isCurrent = () => lifecycle === getGeneration() && pendingFavorites.get(identity) === request;
    const favorite = !target.favorite;
    try {
      await backend.SetProjectFavorite(target.dir, favorite);
      if (!isCurrent()) return false;
    } catch (error) {
      if (isCurrent()) setStatus((favorite ? '添加收藏失败: ' : '取消收藏失败: ') + error, 'warn');
      return false;
    } finally {
      if (pendingFavorites.get(identity) === request) pendingFavorites.delete(identity);
    }
    favoritesVersion++;
    const current = Array.isArray(state.projectFavorites) ? state.projectFavorites : [];
    state.projectFavorites = current.filter((dir) => dirIdentity(dir) !== identity);
    if (favorite) state.projectFavorites.unshift(target.dir);
    renderHistory();
    setStatus(favorite ? '已收藏项目: ' + leafOf(target.dir) : '已取消收藏: ' + leafOf(target.dir), 'ok');
    return true;
  }

  async function openFolder(target) {
    if (typeof backend?.OpenFolder !== 'function') {
      setStatus('打开文件夹功能不可用', 'warn');
      return false;
    }
    try {
      await backend.OpenFolder(target.dir);
      return true;
    } catch (error) {
      setStatus('打开文件夹失败: ' + error, 'warn');
      return false;
    }
  }

  return {importedDirectories, loadProjects, loadProjectFavorites, bindProjectButton,
    addProjectFromChooser, removeProject, toggleProjectFavorite, openFolder};
}
