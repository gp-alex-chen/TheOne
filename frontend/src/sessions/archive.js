import {createCleanup} from '../app/cleanup.js';
import {dirIdentity} from '../utils.js';
import {attachModalBehavior} from '../ui/modal.js';
import {historyResponse} from './history.js';
import {mergeProviderRows} from './order.js';
import {listSig} from './pairing.js';
import {matchesSearch} from './navigation.js';
import {renderHiddenSessions} from './view.js';

export function createSessionArchive({
  state, backend, hiddenPanel, hiddenCount, hiddenButton, archiveOverlay, archiveDialog,
  archiveSearch, archiveClose, documentRef, workspaceRoot, el, setStatus,
  getGeneration, getFilterGeneration, getProviders, importedDirectories, prepareProviderRows,
  withAntigravityAlias, loadSessions,
}) {
  const archiveByProvider = new Map();
  let hiddenOpen = false;
  let hiddenRequestGeneration = 0;
  let lastArchiveSignature = '';
  let archiveModal = null;

  function beginRequest() {return ++hiddenRequestGeneration;}
  function isCurrent(request) {return request === hiddenRequestGeneration;}
  function invalidateRequests() {hiddenRequestGeneration++;}
  function replaceRows(rows, succeededProviders) {
    for (const id of succeededProviders) archiveByProvider.set(id, prepareProviderRows(id, rows));
  }
  function removeSession(id) {
    for (const [provider, rows] of archiveByProvider) archiveByProvider.set(provider, rows.filter(row => row.id !== id));
  }

  async function refreshHidden(silent) {
    const generation = getFilterGeneration();
    const request = ++hiddenRequestGeneration;
    const ids = [...state.selectedProviders].sort();
    let result;
    try {
      result = historyResponse(await backend.ListHiddenSessionsForProviders(ids));
    } catch (error) {
      if (generation !== getFilterGeneration() || request !== hiddenRequestGeneration) return;
      if (!silent || hiddenOpen) setStatus('加载归档失败: ' + error, 'warn');
      return;
    }
    if (generation !== getFilterGeneration() || request !== hiddenRequestGeneration) return;
    const succeeded = result.succeededProviders.filter(id => ids.includes(id));
    replaceRows(result.sessions, succeeded);
    syncArchiveView();
    if ((!silent || hiddenOpen) && result.warnings?.length) {
      const prefix = succeeded.length ? '部分会话来源的归档读取失败: ' : '加载归档失败: ';
      setStatus(prefix + result.warnings.join('; '), 'warn');
    }
  }

  function visibleArchivedSessions() {
    const imported = importedDirectories();
    return mergeProviderRows(getProviders(), archiveByProvider, withAntigravityAlias).filter(item => imported.has(dirIdentity(item.dir))
      && state.selectedProviders.has(item.provider || 'claude'));
  }

  function syncArchiveView() {
    const rows = visibleArchivedSessions();
    const signature = listSig(rows);
    if (signature === lastArchiveSignature) return;
    lastArchiveSignature = signature;
    const count = rows.length;
    hiddenCount.textContent = count ? ' · ' + count : '';
    if (hiddenOpen) renderArchive();
  }

  async function refreshAfterChange(action, session) {
    const lifecycle = getGeneration();
    const refreshed = await loadSessions();
    if (refreshed === null || lifecycle !== getGeneration()) return;
    if (hiddenOpen) archiveSearch?.focus?.();
    if (refreshed) setStatus(action + ': ' + session.name, 'ok');
    else setStatus(action + '，但会话列表刷新失败: ' + session.name, 'warn');
  }

  function renderArchive() {
    const query = String(archiveSearch?.value || '').trim().toLocaleLowerCase();
    renderHiddenSessions({
      hiddenPanel,
      list: visibleArchivedSessions().filter(item => matchesSearch(item, query)),
      emptyMessage: query ? '没有匹配的归档会话' : '（无归档会话）',
      el,
      onRestore: async (session) => {
        const lifecycle = getGeneration();
        try {
          await backend.UnhideSession(session.id);
        } catch (error) {
          if (lifecycle === getGeneration()) setStatus('恢复失败: ' + error, 'warn');
          return;
        }
        if (lifecycle === getGeneration()) await refreshAfterChange('已恢复显示', session);
      },
    });
  }

  function ensureArchiveModal() {
    if (archiveModal) return archiveModal;
    archiveModal = attachModalBehavior({
      overlay: archiveOverlay, dialog: archiveDialog, documentRef, workspaceRoot,
      focusableSelector: 'button, input, [tabindex="0"]', keyboardTarget: documentRef,
      onRequestClose: () => setArchiveOpen(false),
    });
    return archiveModal;
  }

  let archiveReturnFocus = hiddenButton;

  function setArchiveOpen(open, options = true) {
    const restoreFocus = typeof options === 'boolean' ? options : options?.restoreFocus !== false;
    const returnFocus = typeof options === 'object' && options && 'returnFocus' in options
      ? options.returnFocus
      : hiddenButton;
    hiddenOpen = open;
    hiddenPanel.classList.toggle('hidden', !open);
    hiddenButton.setAttribute('aria-expanded', String(open));
    if (open) {
      archiveReturnFocus = returnFocus;
      const modal = ensureArchiveModal();
      modal.open();
      renderArchive();
      archiveSearch?.focus?.();
      refreshHidden(false);
    } else {
      const target = restoreFocus ? archiveReturnFocus : false;
      archiveReturnFocus = hiddenButton;
      archiveModal?.close({restoreFocus: target});
    }
  }

  let controls = null;
  function bindControls() {
    if (controls) return;
    controls = createCleanup();
    controls.listen(hiddenButton, 'click', () => setArchiveOpen(!hiddenOpen));
    controls.listen(archiveClose, 'click', () => setArchiveOpen(false));
    controls.listen(archiveSearch, 'input', renderArchive);
  }
  bindControls();
  function start() {
    bindControls();
    ensureArchiveModal();
  }
  function stop() {
    controls?.dispose();
    controls = null;
    setArchiveOpen(false, false);
    archiveModal?.destroy();
    archiveModal = null;
    invalidateRequests();
  }
  return {refreshAfterChange, beginRequest, isCurrent, invalidateRequests, replaceRows, removeSession,
    refreshHidden, syncArchiveView, open: (options) => setArchiveOpen(true, options), start, stop};
}
