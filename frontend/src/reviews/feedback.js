import {providerCapabilities} from '../agents/capabilities.js';
import {providerForSession, resolveLiveSessionToken} from '../sessions/identity.js';
import {createDeliveryRecord, createReceiptPoller} from '../ui/delivery.js';
import {attachModalBehavior, createButton, createField} from '../ui/modal.js';

const VERIFY_DEFAULT_INSTRUCTION = '核对这份审核报告，并在当前会话反馈核对结果。';
const VERIFY_OPINION_INSTRUCTION = '按文件中的报告位置读取原始审核报告，结合用户补充意见，在当前会话反馈核对结果。';
const FIX_DEFAULT_INSTRUCTION = '已确认这份审核报告，请按报告中的建议在当前会话执行修复，并说明结果。';
const FIX_OPINION_INSTRUCTION = '已确认审核报告并附补充意见，请按文件中的报告位置与意见在当前会话执行修复，并说明结果。';

export function createReviewFeedbackController({
  state, backend, documentRef, el, setStatus, workspaceRoot, writeClipboard,
  onOpenParent, onFocusParent, onFileFeedback, onReportSeen, classifyAgent,
  setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout,
}) {
  let overlay, dialog, body, reportPreview, meta, parentStatus, reportLocation, message, history, send, closeButton, cancelButton, refreshButton, parentButton;
  let verifyModeButton, fixModeButton;
  let target = null, view = null, sessionGeneration = 0, loadGeneration = 0, openParentGeneration = 0;
  let busy = false, openingParent = false, loading = null;
  let actionMode = 'verify';
  let dismissConfirmation = null;
  let unresolvedDirectTaskID = '';
  let deliveredReportID = '';
  let newerReportAvailable = false;
  let stickyErrorMessage = '';
  let modal;
  const deferredFileTargets = new Set();
  const poller = createReceiptPoller({
    canPoll: () => Boolean(target && overlay && !overlay.hidden && !busy && !loading),
    onRefresh: () => load(false, true),
    setTimeoutFn,
    clearTimeoutFn,
  });

  const button = (text, cls, action) => createButton(el, text, cls, action);
  const field = (text, input) => createField(el, text, input);

  function parentProviderOf(review) {
    return providerForSession(state, review?.parentId, {explicitProvider: review?.parentProvider});
  }
  function parentSendMode(review) {
    return providerCapabilities(state, parentProviderOf(review)).fileSendMode;
  }
  function canDirectRpc(currentView = view) {
    return Boolean(
      currentView?.canSendFile
      && parentSendMode(currentView.review) === 'rpc'
      && typeof backend.PrepareFileInstruction === 'function'
      && typeof backend.SendFileInstruction === 'function'
    );
  }
  function parentLiveState(currentView = view) {
    const review = currentView?.review;
    if (!review?.parentId || !state?.terminals) return {known: false, status: 'unknown', label: ''};
    const token = resolveLiveSessionToken(state, review.parentId);
    const manual = !currentView.canSendFile || parentSendMode(review) === 'manual';
    if (!token) {
      return {
        known: true,
        status: 'closed',
        label: manual
          ? '原会话未打开（可先后台打开，复制指令后直接粘贴）'
          : '原会话未打开，可先点「打开原会话」在后台恢复（保留当前意见）',
      };
    }
    const kind = typeof classifyAgent === 'function' ? classifyAgent(review.parentId) : 'open';
    if (kind === 'working') {
      return {known: true, status: 'busy', label: manual ? '原会话执行中' : '原会话执行中，等待空闲后再回传'};
    }
    if (kind === 'blocked') {
      return {known: true, status: 'blocked', label: manual ? '原会话等待处理' : '原会话等待处理，请先处理后再回传'};
    }
    return {
      known: true,
      status: 'open',
      label: manual ? '原会话已打开' : canDirectRpc(currentView) ? '原会话已打开，可直接回传' : '原会话已打开，下一步确认输入区就绪后发送',
    };
  }

  function defaultStatusMessage(currentView = view) {
    if (!currentView) return '';
    if (!currentView.canSendFile) {
      return actionMode === 'fix'
        ? '已选择授权按报告修复。确认后将保存并复制修复指令，请在原会话中粘贴发送。'
        : currentView.capabilityNote || '此 Agent 暂不支持带回执的自动投递。确认后将保存反馈文件并复制指令，请在原会话中粘贴发送。';
    }
    if (canDirectRpc(currentView)) {
      return actionMode === 'fix'
        ? '已选择授权原会话按报告执行修复；填写补充意见可限定修复范围。点击按钮即可直接发送到已打开的原会话。'
        : '留空只回传审核报告；填写后会附上补充意见。点击按钮即可直接发送到已打开的原会话。';
    }
    return actionMode === 'fix'
      ? '已选择授权原会话按报告执行修复；填写补充意见可限定修复范围。最终确认后发送到已打开的原会话。'
      : '留空只回传审核报告；填写后会附上补充意见。最终确认后发送到已打开的原会话。';
  }

  function setActionMode(next) {
    if (busy || openingParent || actionMode === next) return;
    if (next !== 'verify' && next !== 'fix') return;
    actionMode = next;
    update();
    if (view && !newerReportAvailable && !unresolvedDirectTaskID && !stickyErrorMessage) {
      message.textContent = defaultStatusMessage(view);
    }
  }

  function ensure() {
    if (overlay) return;
    overlay = el('div', 'review-overlay');overlay.id = 'review-feedback-overlay';overlay.hidden = true;
    dialog = el('section', 'review-dialog review-feedback-dialog');dialog.setAttribute('role', 'dialog');dialog.setAttribute('aria-modal', 'true');dialog.setAttribute('aria-labelledby', 'review-feedback-title');
    const header = el('div', 'review-header'), title = el('h2', '', '审核结果与反馈');title.id = 'review-feedback-title';
    closeButton = button('×', 'review-close', close);closeButton.setAttribute('aria-label', '关闭审核结果');header.append(title, closeButton);
    meta = el('p', 'review-parent');
    parentStatus = el('p', 'review-parent-status');parentStatus.id = 'review-parent-status';parentStatus.hidden = true;parentStatus.setAttribute('role', 'status');
    reportLocation = el('p', 'review-note file-instruction-path');reportLocation.id = 'review-report-location';
    const actions = el('div', 'review-save-row');
    refreshButton = button('读取最新报告', 'review-secondary', () => load(true));
    refreshButton.id = 'review-feedback-refresh';
    parentButton = button('打开原会话', 'review-secondary', openParent);
    parentButton.id = 'review-feedback-parent';
    actions.append(refreshButton, parentButton);
    const details = el('details', 'review-report-details');details.appendChild(el('summary', '', '查看原始审核报告'));
    reportPreview = el('pre', 'review-report-preview');reportPreview.id = 'review-report-preview';details.appendChild(reportPreview);
    const intentOptions = el('div', 'review-mode-options review-feedback-intent');
    intentOptions.setAttribute('role', 'group');intentOptions.setAttribute('aria-label', '回传处理方式');
    verifyModeButton = button('仅核对并反馈', 'review-mode-option', () => setActionMode('verify'));
    verifyModeButton.id = 'review-feedback-mode-verify';
    fixModeButton = button('确认并按报告修复', 'review-mode-option', () => setActionMode('fix'));
    fixModeButton.id = 'review-feedback-mode-fix';
    intentOptions.append(verifyModeButton, fixModeButton);
    const intentField = el('div', 'review-session-options review-feedback-intent-field');
    intentField.append(el('div', 'review-field-label', '回传方式（默认仅核对，按需授权修复）'), intentOptions);
    body = el('textarea', 'review-requirement review-feedback-opinion');body.id = 'review-feedback-body';body.rows = 4;body.maxLength = 65536;
    body.placeholder = '留空时，只让原会话读取审核报告并反馈核对结果。可补充你的意见或特别要求。（Ctrl+Enter 快速回传）';body.addEventListener('input', update);
    body.addEventListener('keydown', (event) => {
      if (event?.isComposing || event?.keyCode === 229) return;
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key === 'Enter') {
        if (event.repeat) {
          event.preventDefault?.();
          event.stopPropagation?.();
          return;
        }
        if (!send.disabled) {
          event.preventDefault?.();
          event.stopPropagation?.();
          void submit();
        }
      }
    });
    message = el('p', 'review-note');message.setAttribute('role', 'status');
    history = el('div', 'review-feedback-history');history.setAttribute('aria-label', '反馈投递记录');
    const footer = el('div', 'review-footer');
    cancelButton = button('关闭', 'review-secondary', close);send = button('回传审核报告…', 'review-primary', submit);send.id = 'review-feedback-send';
    footer.append(cancelButton, send);
    dialog.append(header, meta, parentStatus, reportLocation, actions, details, intentField, field('待回传意见（可选）', body), message, history, footer);
    overlay.appendChild(dialog);documentRef.body.appendChild(overlay);
    modal = attachModalBehavior({overlay, dialog, documentRef, workspaceRoot,
      focusableSelector: 'button, textarea, summary', onRequestClose: close});
  }
  function update() {
    if (!overlay) return;
    const readingReport = loading === 'report';
    const hasOpinions = Boolean(body.value.trim());
    const directRpc = canDirectRpc();
    const directLocked = Boolean(directRpc && unresolvedDirectTaskID);
    const fixMode = actionMode === 'fix';
    const parentInfo = parentLiveState();
    parentStatus.hidden = !parentInfo.known;
    parentStatus.dataset.status = parentInfo.status;
    parentStatus.textContent = parentInfo.label;
    verifyModeButton.setAttribute('aria-pressed', String(!fixMode));
    fixModeButton.setAttribute('aria-pressed', String(fixMode));
    verifyModeButton.disabled = fixModeButton.disabled = busy || openingParent || readingReport || directLocked;
    body.placeholder = fixMode
      ? '留空时按报告建议修复；可补充限定范围（如“仅修高优先级问题”）。（Ctrl+Enter 快速回传）'
      : '留空时，只让原会话读取审核报告并反馈核对结果。可补充你的意见或特别要求。（Ctrl+Enter 快速回传）';
    send.disabled = busy || openingParent || readingReport || !view?.report || directLocked;
    send.textContent = busy ? (directRpc ? '正在发送…' : '正在准备…')
      : directLocked ? '请先核对投递记录'
        : directRpc ? (fixMode ? (hasOpinions ? '回传意见并请求修复' : '回传报告并请求修复') : (hasOpinions ? '回传报告与意见' : '回传审核报告'))
          : view?.canSendFile && onFileFeedback ? (fixMode ? (hasOpinions ? '回传意见并请求修复…' : '回传报告并请求修复…') : (hasOpinions ? '回传报告与意见…' : '回传审核报告…'))
            : (fixMode ? (hasOpinions ? '保存并复制修复指令' : '复制报告修复指令') : (hasOpinions ? '保存并复制回传指令' : '复制报告回传指令'));
    parentButton.textContent = openingParent ? '正在打开原会话…'
      : parentInfo.known && parentInfo.status !== 'closed' ? '切换到原会话' : '打开原会话';
    closeButton.disabled = cancelButton.disabled = busy || openingParent;
    refreshButton.disabled = busy || openingParent || readingReport;
    parentButton.disabled = busy || openingParent || !view;
    body.disabled = busy || readingReport;
  }
  function renderHistory() {
    history.innerHTML = '';
    for (const item of (view?.fileTasks || []).slice(-8).reverse()) {
      history.appendChild(createDeliveryRecord({el, item}));
    }
  }
  function observeDeliveryChanged(event) {
    if (!target || overlay.hidden || !event || typeof event !== 'object' || Array.isArray(event)) return;
    if (event.kind === 'review_report') {
      if (event.reviewId !== target.reviewId || typeof event.reportId !== 'string' || !event.reportId) return;
      deliveredReportID = event.reportId;
      if (view && view.report?.id !== event.reportId) {
        newerReportAvailable = true;
        if (!unresolvedDirectTaskID && !stickyErrorMessage) {
          message.textContent = '检测到新版审核报告，点击“读取最新报告”即可更新预览。';
        }
      }
      return poller.trigger();
    }
    if (event.kind === 'review_feedback' || event.kind === 'review_feedback_sent') {
      if (event.reviewId !== target.reviewId) return;
    } else if (event.kind === 'file_instruction') {
      if (event.reviewId && event.reviewId !== target.reviewId) return;
      if (!view && event.targetId) {deferredFileTargets.add(event.targetId);return;}
      if (event.targetId ? event.targetId !== view?.review.parentId : event.reviewId !== target.reviewId) return;
    } else return;
    return poller.trigger();
  }
  async function load(capture = false, keepBody = false, rethrow = false) {
    if(!target || (busy && !keepBody)) return;
    const selected = target, currentSession = sessionGeneration, request = ++loadGeneration;
    poller.beginLoad();
    loading = keepBody ? 'status' : 'report';update();
    let thrown = false;
    try {
      const capturedReport = capture ? await backend.CaptureReviewReport(selected.reviewId) : null;
      let result = await backend.GetReviewFeedbackView(selected.reviewId);
      if(request !== loadGeneration || currentSession !== sessionGeneration || target !== selected || overlay.hidden) return;
      if(!result?.review || !Array.isArray(result.fileTasks)) throw Error('审核结果格式无效');
      const updateMessage = !keepBody || !view || (!view.report && result.report);
      const pinnedReport = keepBody ? view?.report : null;
      view = capturedReport || pinnedReport ? {...result, report:capturedReport || pinnedReport} : result;
      if (!keepBody) stickyErrorMessage = '';
      const viewedReportID = view.report?.id || '';
      const serverReportID = result.report?.id || '';
      if (viewedReportID) state?.handledReviewReports?.add(viewedReportID);
      if (deliveredReportID && viewedReportID === deliveredReportID) deliveredReportID = '';
      const hasNewerServerReport = Boolean(serverReportID && viewedReportID && serverReportID !== viewedReportID);
      const hasNewerDeliveredReport = Boolean(deliveredReportID && deliveredReportID !== viewedReportID);
      newerReportAvailable = hasNewerServerReport || hasNewerDeliveredReport;
      if (deferredFileTargets.has(result.review.parentId)) poller.setPending();
      deferredFileTargets.clear();
      poller.setReceiptPending(
        parentSendMode(result.review) === 'terminal_guarded'
        && (result.fileTasks || []).some(item => item.stage === 'submitted'),
      );
      reportPreview.textContent = view.report?.body || '尚无已保存的审核报告。';
      meta.textContent = '原会话 · ' + result.review.parentName + (view.report ? ' · 报告 ' + view.report.hash.slice(0,8) : ' · 暂无报告');
      meta.title = result.reportPath || result.review.dir;
      reportLocation.textContent = result.reportPath ? '原始报告位置：' + result.reportPath : '';
      if (newerReportAvailable && !unresolvedDirectTaskID && !stickyErrorMessage) {
        message.textContent = '检测到新版审核报告，点击“读取最新报告”即可更新预览。';
      } else if (updateMessage) {
        message.textContent = defaultStatusMessage(view);
      }
      renderHistory();
      if(!result.report && !capture && !keepBody) {
        try {
          if(request === loadGeneration && currentSession === sessionGeneration && target === selected) {
            loading = null;
            await load(true, false, true);
            return;
          }
        } catch(error) {
          if(currentSession === sessionGeneration && target === selected && !overlay.hidden) {
            const detail = String(error?.message || error || '');
            const missingReport = /尚未保存报告|尚未找到报告|no report/i.test(detail);
            message.textContent = missingReport
              ? '尚无已保存的报告。可在审核结束后点击“读取最新报告”。'
              : '读取失败：' + error;
          }
        }
      }
    } catch(error) {
      if (rethrow) { thrown = true; throw error; }
      if(request === loadGeneration && currentSession === sessionGeneration && !overlay.hidden && (!keepBody || !view)) message.textContent = '读取失败：' + error;
    }
    finally {
      if(request === loadGeneration && currentSession === sessionGeneration) {
        loading = null;update();
        if (!thrown) return poller.settle();
        void poller.settle();
      }
    }
  }
  async function submit() {
    if(send.disabled || busy || openingParent || !view?.report) return;
    const selected = target, currentSession = sessionGeneration, reviewed = view, reportID = reviewed.report.id;
    const hasOpinions = Boolean(body.value.trim());
    const instruction = actionMode === 'fix'
      ? (hasOpinions ? FIX_OPINION_INSTRUCTION : FIX_DEFAULT_INSTRUCTION)
      : (hasOpinions ? VERIFY_OPINION_INSTRUCTION : VERIFY_DEFAULT_INSTRUCTION);
    const directRpc = canDirectRpc(reviewed);
    let preparedTaskID = '';
    busy = true;stickyErrorMessage = '';poller.clearTimer();update();
    try {
      const file = await backend.SaveReviewFeedbackFile({reviewId:selected.reviewId, reportId:reportID, body:body.value, instruction:''});
      if (currentSession !== sessionGeneration || target !== selected || overlay.hidden) return;
      const rec = reviewed.review;
      if (directRpc) {
        const prepared = await backend.PrepareFileInstruction({
          target: rec.parentId,
          path: file.path,
          instruction,
          expectedHash: file.hash || '',
        });
        if (currentSession !== sessionGeneration || target !== selected || overlay.hidden) return;
        preparedTaskID = prepared?.id || '';
        const result = await backend.SendFileInstruction(preparedTaskID, false);
        if (currentSession !== sessionGeneration || target !== selected || overlay.hidden) return;
        if (result?.stage === 'accepted') {
          busy = false;close();
          const okText = result.message || (hasOpinions ? '已将审核报告与意见发送到原会话' : '已将审核报告发送到原会话');
          setStatus(okText, 'ok');
          onFocusParent?.(rec.parentId);
          return;
        }
        if (result?.stage !== 'canceled' && preparedTaskID) {
          unresolvedDirectTaskID = preparedTaskID;
        }
        const statusText = result?.message || '发送状态已保存，请先核对原会话和投递记录。';
        stickyErrorMessage = statusText;
        message.textContent = statusText;
        setStatus(statusText, 'warn');
        poller.setPending();
        return;
      }
      if (reviewed.canSendFile && onFileFeedback) {
        const session = {id:rec.parentId,name:rec.parentName,dir:rec.dir,provider:parentProviderOf(rec)};
        const notice = hasOpinions ? '补充意见已保存，尚未投递。' : '审核报告已准备，尚未投递。';
        const onDismiss = back => {
          if (dismissConfirmation !== onDismiss) return;
          dismissConfirmation = null;
          if (!back) {close();return;}
          update();
          modal.open(body);
          void load(false, true);
        };
        busy = false;poller.reset();
        dismissConfirmation = onDismiss;
        overlay.hidden = true;
        setStatus(notice + '文件：' + file.path, 'ok');
        try {await onFileFeedback({session,file,instruction,message:notice,onDismiss});}
        catch (error) {
          if (dismissConfirmation !== onDismiss) return;
          onDismiss(true);
          stickyErrorMessage = '打开发送面板失败：' + error;
          message.textContent = stickyErrorMessage;
          setStatus('文件已准备于 ' + file.path + '，尚未投递；打开发送面板失败：' + error, 'warn');
        }
        return;
      }
      const promptText = `请读取「${file.path}」，${instruction}`;
      let copied = false;
      if (typeof writeClipboard === 'function') {
        try { copied = (await writeClipboard(promptText)) !== false; } catch { copied = false; }
      }
      if (currentSession !== sessionGeneration || target !== selected || overlay.hidden) return;
      const statusText = copied
        ? '已复制回传指令，请在原会话中粘贴发送。文件：' + file.path
        : '反馈文件已保存：' + file.path + '；请复制路径后在原会话中读取。';
      message.textContent = statusText;
      setStatus(statusText, copied ? 'ok' : 'warn');
      if (copied) onFocusParent?.(rec.parentId);
    } catch(error) {
      if(currentSession === sessionGeneration && target === selected && !overlay.hidden) {
        if (preparedTaskID) {
          unresolvedDirectTaskID = preparedTaskID;
          stickyErrorMessage = '发送未确认：' + error + '；请先核对原会话和投递记录。';
          message.textContent = stickyErrorMessage;
          poller.setPending();
        } else {
          stickyErrorMessage = (directRpc ? '回传失败：' : '准备回传失败：') + error;
          message.textContent = stickyErrorMessage;
        }
      }
    }
    finally {if(currentSession === sessionGeneration && target === selected && !overlay.hidden) {busy = false;update();await poller.settle();}}
  }
  async function openParent() {
    if(!view || busy || openingParent) return;
    const rec = view.review;
    const parentSession = {id:rec.parentId, name:rec.parentName, dir:rec.dir, provider:parentProviderOf(rec)};
    const parentInfo = parentLiveState();
    if (parentInfo.known && parentInfo.status === 'closed') {
      const selected = target, currentSession = sessionGeneration, restoreRequest = ++openParentGeneration;
      openingParent = true;update();
      try {
        const ok = await onOpenParent?.(parentSession, {show: false, focus: false});
        if (restoreRequest !== openParentGeneration || currentSession !== sessionGeneration || target !== selected || overlay.hidden) return;
        message.textContent = ok === false ? '未能打开原会话，请稍后重试。' : '原会话已在后台打开，已保留你的补充意见。';
      } catch (error) {
        if (restoreRequest === openParentGeneration && currentSession === sessionGeneration && target === selected && !overlay.hidden) {
          message.textContent = '打开原会话失败：' + error;
        }
      } finally {
        if (restoreRequest === openParentGeneration && currentSession === sessionGeneration) {openingParent = false;update();}
      }
      return;
    }
    close();
    try {await onOpenParent?.(parentSession);}
    catch(error) {setStatus('打开原会话失败：' + error, 'warn');}
  }
  async function open(session) {
    ensure();if(busy || openingParent || !session.reviewId) return;
    sessionGeneration++;loadGeneration++;openParentGeneration++;
    target = {...session};view = null;actionMode = 'verify';dismissConfirmation = null;unresolvedDirectTaskID = '';deliveredReportID = '';newerReportAvailable = false;stickyErrorMessage = '';
    body.value = '';meta.textContent = '';meta.title = '';parentStatus.hidden = true;parentStatus.textContent = '';reportPreview.textContent = '';reportLocation.textContent = '';history.innerHTML = '';message.textContent = '正在读取审核结果…';
    state?.unreadReviewReports?.delete(session.reviewId);
    onReportSeen?.(session.reviewId);
    poller.reset();deferredFileTargets.clear();
    if(reportPreview.parentElement) reportPreview.parentElement.open = false;
    modal.open(closeButton);
    const selected = target, currentSession = sessionGeneration;
    await load(false);if(overlay.hidden || currentSession !== sessionGeneration || target !== selected) return;body.focus?.();
  }
  function close() {
    if(busy || openingParent || !overlay) return;
    const pendingUnreadReviewID = target?.reviewId && deliveredReportID && !view && !state?.handledReviewReports?.has(deliveredReportID) ? target.reviewId : '';
    const pendingUnreadReportID = pendingUnreadReviewID ? deliveredReportID : '';
    sessionGeneration++;loadGeneration++;openParentGeneration++;
    target = null;loading = null;actionMode = 'verify';dismissConfirmation = null;unresolvedDirectTaskID = '';deliveredReportID = '';newerReportAvailable = false;stickyErrorMessage = '';
    poller.reset();deferredFileTargets.clear();
    modal.close();
    if (pendingUnreadReviewID) {
      if (typeof state?.unreadReviewReports?.set === 'function') {
        state.unreadReviewReports.set(pendingUnreadReviewID, pendingUnreadReportID);
      } else {
        state?.unreadReviewReports?.add?.(pendingUnreadReviewID);
      }
      onReportSeen?.(pendingUnreadReviewID);
    }
  }
  function stop() {busy = false;openingParent = false;deliveredReportID = '';close();}
  function isOpenFor(reviewId) {
    return Boolean(reviewId && target && overlay && !overlay.hidden && target.reviewId === reviewId);
  }
  function refreshParentStatus() {
    if (target && overlay && !overlay.hidden) update();
  }
  return {open, close, stop, refreshStatus: () => poller.trigger(), observeDeliveryChanged, isOpenFor, refreshParentStatus};
}
