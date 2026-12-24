// Register synchronous teardown next to acquisition. Drain in reverse order,
// including partially initialized runs. A failed disposer must not strand peers.
export function createCleanup(onError = console.error) {
  const stack = [];
  function add(dispose) {
    if (typeof dispose === 'function') stack.push(dispose);
  }
  function listen(target, name, handler, options) {
    if (!target?.addEventListener) return;
    target.addEventListener(name, handler, options);
    add(() => target.removeEventListener?.(name, handler, options));
  }
  function dispose() {
    const failures = [];
    while (stack.length) {
      try { stack.pop()(); } catch (error) { failures.push(error); }
    }
    for (const error of failures) onError(error);
  }
  return { add, listen, dispose };
}
