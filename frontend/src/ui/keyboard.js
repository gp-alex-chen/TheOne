export function menuIndex(key, current, count, horizontal = false) {
  if (!count) return -1;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  if (key === 'ArrowDown' || (horizontal && key === 'ArrowRight')) return (current + 1) % count;
  if (key === 'ArrowUp' || (horizontal && key === 'ArrowLeft')) return current <= 0 ? count - 1 : current - 1;
  return -1;
}

export function focusMenuItem(event, items, active) {
  const next = menuIndex(event.key, items.indexOf(active), items.length);
  if (next < 0) return;
  event.preventDefault?.();
  event.stopPropagation?.();
  items[next].focus?.({ preventScroll: true });
}

export function submitShortcut(event, button, submit) {
  if (event.isComposing || event.keyCode === 229 || event.altKey) return;
  const modified = event.ctrlKey || event.metaKey;
  const chord = modified && event.key === 'Enter';
  const heldButton = event.repeat && !modified && event.target === button && ['Enter', ' '].includes(event.key);
  if (!chord && !heldButton) return;
  if (!event.repeat && (button.disabled || button.hidden)) return;
  event.preventDefault?.();
  event.stopPropagation?.();
  if (!event.repeat) void submit();
}
