export function installListeners(target, bubble = new Map(), capture = bubble) {
  const store = options => (typeof options === 'boolean' ? options : options?.capture) ? capture : bubble;
  target.addEventListener = (name, fn, useCapture = false) => {
    const listeners = store(useCapture);
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name).add(fn);
    if (target.listenerCounts) target.listenerCounts.set(name, (target.listenerCounts.get(name) || 0) + 1);
  };
  target.removeEventListener = (name, fn, useCapture = false) => {
    const listeners = store(useCapture);
    listeners.get(name)?.delete(fn);
    if (listeners.get(name)?.size === 0) listeners.delete(name);
  };
  return bubble;
}

export function createEvent(type, values = {}) {
  return {
    type, defaultPrevented: false, cancelBubble: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.cancelBubble = true; },
    stopImmediatePropagation() { this.immediateStopped = this.cancelBubble = true; },
    ...values,
  };
}

function notify(target, listeners, event) {
  event.currentTarget = target;
  let result;
  // Snapshot additions, but skip callbacks removed by an earlier listener.
  for (const fn of [...(listeners || [])]) {
    if (listeners.has(fn)) result = fn.call(target, event);
    if (event.immediateStopped) break;
  }
  return result;
}

// Save the path before a handler can remove or reparent a row.
export function dispatchFrom(target, event, documentRef, capture, bubble) {
  event.target ??= target;
  const path = [];
  for (let node = target; node && node !== documentRef; node = node.parentNode) path.push(node);
  if (capture) notify(documentRef, capture.get(event.type), event);
  let result;
  for (const node of path) {
    if (event.cancelBubble) break;
    const value = notify(node, node.listeners?.get(event.type), event);
    if (node === target) result = value;
    if (!event.bubbles) break;
  }
  if (bubble && event.bubbles && !event.cancelBubble) notify(documentRef, bubble.get(event.type), event);
  return result;
}

export function installDocumentEvents(documentRef) {
  const docCapture = new Map();
  const docBubble = installListeners(documentRef, documentRef.listeners, docCapture);
  function dispatch(target, type, extra = {}) {
    const event = createEvent(type, {bubbles: true, ...extra});
    dispatchFrom(target, event, documentRef, docCapture, docBubble);
    return event;
  }
  return {docCapture, docBubble, dispatch};
}
