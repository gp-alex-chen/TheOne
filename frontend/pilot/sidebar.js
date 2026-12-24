import { h, render } from 'vue';
import Sidebar from './Sidebar.vue';

// The controller reads anchors and measures row heights immediately after a
// render. Commit synchronously and pass plain snapshots, never xterm objects.
export function renderSidebar(root, groups) {
  if (!groups.length) return clearSidebar(root);
  root.querySelector('.session-list-empty')?.remove();
  render(h(Sidebar, {groups}), root);
}

export function clearSidebar(root) {
  render(null, root);
  root.replaceChildren();
}
