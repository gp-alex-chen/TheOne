import { FakeNode } from './dom.js';

export { FakeNode };
export const session = (id, dir = 'work', name = id, time = 'today') => ({ id, dir, name, time });

export function fixtureElement(tag, className, text) {
  const node = new FakeNode();
  node.className = className;
  node.textContent = text || '';
  return node;
}

export function clickProvider(filterRoot, id) {
  const button = filterRoot.children.find(child => child.dataset.provider === id);
  if (!button) throw new Error('Missing rendered provider filter: ' + id);
  return button.click();
}
