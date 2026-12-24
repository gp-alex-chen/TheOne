export function installListeners(target, bubble = new Map(), capture = bubble) {
  target.addEventListener = (name, fn, useCapture = false) => {
    const listeners = useCapture ? capture : bubble;
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name).add(fn);
  };
  target.removeEventListener = (name, fn, useCapture = false) => {
    const listeners = useCapture ? capture : bubble;
    listeners.get(name)?.delete(fn);
    if (listeners.get(name)?.size === 0) listeners.delete(name);
  };
  return bubble;
}

export function installDocumentEvents(documentRef) {
  const docCapture = new Map();
  const docBubble = installListeners(documentRef, new Map(), docCapture);

  function dispatchDom(target, type, extra = {}) {
    const event = {
      type,
      target,
      currentTarget: target,
      bubbles: true,
      defaultPrevented: false,
      propagationStopped: false,
      immediateStopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; },
      stopImmediatePropagation() {
        this.immediateStopped = true;
        this.propagationStopped = true;
      },
      ...extra,
    };
    for (const fn of [...(docCapture.get(type) || [])]) {
      fn(event);
      if (event.immediateStopped) return event;
    }
    if (event.propagationStopped) return event;
    let node = target;
    while (node) {
      event.currentTarget = node;
      node.listeners?.get(type)?.(event);
      if (event.propagationStopped || !event.bubbles) break;
      node = node.parentNode || null;
    }
    if (!event.propagationStopped) {
      for (const fn of [...(docBubble.get(type) || [])]) {
        fn(event);
        if (event.immediateStopped) break;
      }
    }
    return event;
  }

  return {docCapture, docBubble, dispatch: dispatchDom};
}
