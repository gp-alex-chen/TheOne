// Only long search results use a fixed pitch. A card fits two lines of text.
// The same dimensions drive both the CSS boxes and the scroll offsets.
const ROW = 48;
const HEADER = 34;
const GAP = 10;
const BLOCK = 8 * ROW;

export function createSearchWindow(root, groups, searchQuery) {
  const windowed = Boolean(searchQuery) && groups.reduce((n, group) => n + group.items.length + 1, 0) > 120;
  root.classList.toggle('search-window', windowed);
  if (!windowed) return null;

  let height = 0;
  const offsets = groups.map(group => {
    const top = height;
    height += HEADER + group.items.length * ROW + GAP;
    return top;
  });
  root.style.setProperty('--search-height', height + 'px');
  root.style.setProperty('--search-row', ROW + 'px');
  root.style.setProperty('--search-header', HEADER + 'px');

  // Batch scrolling by eight rows, with at least one extra block on each side.
  let previousStart, previousEnd;
  return () => {
    const viewport = root.clientHeight;
    const top = Math.max(0, Math.min(root.scrollTop, height - viewport));
    const start = Math.floor(top / BLOCK) * BLOCK - BLOCK;
    const end = Math.ceil((top + viewport) / BLOCK) * BLOCK + BLOCK;
    if (start === previousStart && end === previousEnd) return null;
    previousStart = start;
    previousEnd = end;

    // Jump directly to the project containing the first buffered row.
    let lo = 0, hi = offsets.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (offsets[mid] <= start) lo = mid;
      else hi = mid;
    }
    const visible = [];
    for (let i = lo; i < groups.length && offsets[i] < end; i++) {
      const group = groups[i];
      const items = group.items;
      const y = offsets[i] + HEADER;
      let first = Math.min(items.length, Math.max(0, Math.floor((start - y) / ROW)));
      let last = Math.max(0, Math.ceil((end - y) / ROW));
      // A review family is a single unit for the SVG connections.
      while (first > 0 && items[first]?.reviewParentId) first--;
      while (items[last]?.reviewParentId) last++;
      visible.push({...group, top: offsets[i] + 'px', inset: first * ROW + 'px', items: items.slice(first, last)});
    }
    return visible;
  };
}
