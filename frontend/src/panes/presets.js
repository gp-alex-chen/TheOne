export const PANE_IDS = Object.freeze(['pane-0', 'pane-1', 'pane-2', 'pane-3']);

export const LAYOUT_MODES = Object.freeze([
  'split-rows-2',
  'split-cols-2',
  'split-main-left-3',
  'grid-2x2',
]);

const PRESETS = Object.freeze({
  single: Object.freeze({
    mode: 'single',
    commandOrder: 0,
    title: '切换为单屏布局',
    english: 'Single Pane',
    keywords: Object.freeze(['layout', 'single', 'pane', 'buju', '单屏', '单栏']),
    label: '单屏',
    visiblePaneIds: Object.freeze(['pane-0']),
  }),
  'split-rows-2': Object.freeze({
    mode: 'split-rows-2',
    commandOrder: 2,
    title: '切换为上下双分屏',
    english: 'Split Rows',
    keywords: Object.freeze(['layout', 'split', 'rows', 'horizontal', 'fenping', '上下分屏']),
    label: '上下双屏',
    visiblePaneIds: Object.freeze(['pane-0', 'pane-1']),
  }),
  'split-cols-2': Object.freeze({
    mode: 'split-cols-2',
    commandOrder: 1,
    title: '切换为左右双分屏',
    english: 'Split Columns',
    keywords: Object.freeze(['layout', 'split', 'cols', 'vertical', 'fenping', '左右分屏', '双栏']),
    label: '左右双屏',
    visiblePaneIds: Object.freeze(['pane-0', 'pane-1']),
  }),
  'split-main-left-3': Object.freeze({
    mode: 'split-main-left-3',
    commandOrder: 3,
    title: '切换为左主右双三分屏',
    english: 'Split Three Panes',
    keywords: Object.freeze(['layout', 'split', 'three', '3', 'fenping', '三分屏']),
    label: '三分屏',
    visiblePaneIds: Object.freeze(['pane-0', 'pane-1', 'pane-2']),
  }),
  'grid-2x2': Object.freeze({
    mode: 'grid-2x2',
    commandOrder: 4,
    title: '切换为四宫格分屏',
    english: 'Split Grid 2x2',
    keywords: Object.freeze(['layout', 'grid', '2x2', '4', 'fenping', '四分屏', '四宫格']),
    label: '四分屏',
    visiblePaneIds: Object.freeze(['pane-0', 'pane-1', 'pane-2', 'pane-3']),
  }),
});

const DIVIDER_VISIBILITY = Object.freeze({
  single: Object.freeze({ vertical: false, horizontal: false }),
  'split-rows-2': Object.freeze({ vertical: false, horizontal: true }),
  'split-cols-2': Object.freeze({ vertical: true, horizontal: false }),
  'split-main-left-3': Object.freeze({ vertical: true, horizontal: true }),
  'grid-2x2': Object.freeze({ vertical: true, horizontal: true }),
});

const CLEAR_LAYOUT_TRANSITIONS = Object.freeze({
  single: Object.freeze({}),
  'split-rows-2': Object.freeze({ 'pane-0': 'single', 'pane-1': 'single' }),
  'split-cols-2': Object.freeze({ 'pane-0': 'single', 'pane-1': 'single' }),
  'split-main-left-3': Object.freeze({
    'pane-0': 'split-rows-2',
    'pane-1': 'split-cols-2',
    'pane-2': 'split-cols-2',
  }),
  'grid-2x2': Object.freeze({
    'pane-0': 'split-main-left-3',
    'pane-1': 'split-main-left-3',
    'pane-2': 'split-main-left-3',
    'pane-3': 'split-main-left-3',
  }),
});

const PANE_FILL_ORDERS = Object.freeze({
  single: Object.freeze(['pane-0']),
  'split-rows-2': Object.freeze(['pane-0', 'pane-1']),
  'split-cols-2': Object.freeze(['pane-0', 'pane-1']),
  'split-main-left-3': Object.freeze(['pane-0', 'pane-1', 'pane-2']),
  'grid-2x2': Object.freeze(['pane-0', 'pane-2', 'pane-1', 'pane-3']),
});

export function isValidLayoutMode(mode) {
  return typeof mode === 'string' && Object.prototype.hasOwnProperty.call(PRESETS, mode);
}

export function normalizeLayoutMode(mode) {
  return isValidLayoutMode(mode) ? mode : 'single';
}

export function getPreset(mode) {
  return PRESETS[normalizeLayoutMode(mode)];
}

export function visiblePaneIds(mode) {
  return [...getPreset(mode).visiblePaneIds];
}

export function dividerVisibility(mode) {
  return DIVIDER_VISIBILITY[normalizeLayoutMode(mode)];
}

export function layoutAfterPaneClear(mode, paneId) {
  const normalized = normalizeLayoutMode(mode);
  return CLEAR_LAYOUT_TRANSITIONS[normalized]?.[paneId] || normalized;
}

export function paneFillOrder(mode) {
  return [...PANE_FILL_ORDERS[normalizeLayoutMode(mode)]];
}

export function allPresets() {
  return [PRESETS.single, ...LAYOUT_MODES.map((mode) => PRESETS[mode])];
}
