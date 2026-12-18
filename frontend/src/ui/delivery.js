const stageLabels = {
  prepared: '待确认',
  dispatching: '发送中',
  submitted: '接收待核验',
  accepted: '已接收',
  canceled: '未发送',
  unknown: '结果未知',
};

export function deliveryStageLabel(stage) {
  return stageLabels[stage] || stage;
}

export function createDeliveryRecord({el, item}) {
  const row = el('div', 'review-feedback-record');
  row.dataset.taskId = item.id;
  row.append(el('strong', '', deliveryStageLabel(item.stage)), el('span', '', item.message || ''));
  if (item.path) row.title = item.path;
  return row;
}

export function createReceiptPoller({
  canPoll,
  onRefresh,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  initialDelay = 1500,
  maxDelay = 12000,
}) {
  let timer = null;
  let pendingDelivery = false;
  let receiptPending = false;
  let receiptDelay = initialDelay;
  let epoch = 0;

  function clearTimer() {
    if (timer !== null) clearTimeoutFn(timer);
    timer = null;
  }

  function reset() {
    epoch++;
    clearTimer();
    pendingDelivery = false;
    receiptPending = false;
    receiptDelay = initialDelay;
  }

  function sync() {
    if (!receiptPending) receiptDelay = initialDelay;
    if (!receiptPending || !canPoll()) {
      clearTimer();
      return;
    }
    if (timer !== null) return;
    const current = epoch;
    const scheduled = setTimeoutFn(() => {
      if (timer !== scheduled) return;
      timer = null;
      if (current !== epoch) return;
      receiptDelay = Math.min(receiptDelay * 2, maxDelay);
      pendingDelivery = true;
      return settle();
    }, receiptDelay);
    timer = scheduled;
  }

  function settle() {
    if (pendingDelivery && canPoll()) return onRefresh();
    sync();
  }

  function trigger() {
    pendingDelivery = true;
    clearTimer();
    return settle();
  }

  function beginLoad() {
    pendingDelivery = false;
    clearTimer();
  }

  return {
    beginLoad,
    clearTimer,
    reset,
    setPending: () => { pendingDelivery = true; },
    setReceiptPending: (pending) => { receiptPending = Boolean(pending); },
    settle,
    trigger,
  };
}
