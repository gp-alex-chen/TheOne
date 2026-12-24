import { installListeners, createEvent, dispatchFrom } from './events.js';

class FakeClassList {
  constructor() { this.values = new Set(); }
  add(...names) { names.forEach((name) => this.values.add(name)); }
  remove(...names) { names.forEach((name) => this.values.delete(name)); }
  contains(name) { return this.values.has(name); }
  forEach(callback) { this.values.forEach(callback); }
  toggle(name, force = !this.contains(name)) {
    if (force) this.add(name);
    else this.remove(name);
    return force;
  }
}

// Only the simple selectors used by these tests. Layout, CSS and advanced
// selectors belong in the browser suite, not in this fixture.
function matchesPart(node, part) {
  if (part === '*') return true;
  const tag = part.match(/^[\w-]+/)?.[0] || '';
  if (tag && tag.toUpperCase() !== node.tagName) return false;
  let rest = part.slice(tag.length);
  while (rest) {
    const token = /^(?:([.#])([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\])/.exec(rest);
    if (!token) return false;
    const [raw, prefix, name, attr, value] = token;
    if (prefix === '.' && !node.classList.contains(name)) return false;
    if (prefix === '#' && node.id !== name) return false;
    if (attr) {
      const actual = attr.startsWith('data-')
        ? node.dataset[attr.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())]
        : attr === 'hidden' && node.hidden ? '' : node.getAttribute(attr);
      if (actual == null || (value !== undefined && String(actual) !== value)) return false;
    }
    rest = rest.slice(raw.length);
  }
  return !!part;
}

function matches(node, selector) {
  return selector.split(',').some(part => {
    const parts = part.trim().split(/\s+/);
    let current = node;
    if (!matchesPart(current, parts.pop())) return false;
    while (parts.length) {
      const ancestor = parts.pop();
      current = current.parentNode;
      while (current && !matchesPart(current, ancestor)) current = current.parentNode;
      if (!current) return false;
    }
    return true;
  });
}

export class FakeNode {
  constructor(id = '', tag = 'div') {
    this.id = id;
    this.tagName = tag.toUpperCase();
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.title = '';
    this.focused = false;
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.style = {
      setProperty(name, value) { this[name] = String(value); },
      getPropertyValue(name) { return this[name] || ''; },
      removeProperty(name) { delete this[name]; },
    };
    this.classList = new FakeClassList();
    this.listenerCounts = new Map();
    this.listeners = installListeners(this);
    this._innerHTML = '';
    this.textContent = '';
    this.attributes = new Map();
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const siblings = this.parentNode.children;
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  get localName() { return this.tagName.toLowerCase(); }
  get className() { return [...this.classList.values].join(' '); }
  set className(value) { this.classList.values = new Set(String(value || '').split(/\s+/).filter(Boolean)); }
  get innerHTML() { return this._innerHTML; }
  set innerHTML(value) {
    this.replaceChildren();
    this._innerHTML = String(value);
  }
  append(...children) { for (const child of children) this.appendChild(child); }
  appendChild(child) { return this.insertBefore(child, null); }
  insertBefore(child, next) {
    if (next && !this.children.includes(next)) throw new Error('Missing reference child');
    if (child === next) return child;
    if (child.parentNode) child.remove();
    child.parentNode = this;
    child.removed = false;
    if (next) this.children.splice(this.children.indexOf(next), 0, child);
    else this.children.push(child);
    return child;
  }
  replaceChildren(...children) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this._innerHTML = '';
    this.textContent = '';
    this.append(...children);
  }
  remove() {
    this.removed = true;
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this);
    this.parentNode = null;
  }
  listenerCount(name) { return this.listeners.get(name)?.size || 0; }
  dispatchEvent(event) { return dispatchFrom(this, event); }
  dispatch(type, values) {
    const event = createEvent(type, values);
    this.dispatchEvent(event);
    return event;
  }
  // Preserve promises from async click handlers for deterministic tests.
  click(values) { return this.dispatchEvent(createEvent('click', {bubbles: true, ...values})); }
  get options() { return this.children; }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === 'class') this.className = value;
  }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  removeAttribute(name) { this.attributes.delete(name); }
  focus() {
    if (this.disabled) return;
    this.focused = true;
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
    this.dispatch('focus');
  }
  closest(selector) {
    for (let node = this; node; node = node.parentNode) if (matches(node, selector)) return node;
    return null;
  }
  querySelectorAll(selector) {
    const found = [];
    const visit = node => {
      for (const child of node.children || []) {
        if (child.nodeType === 3) continue;
        if (matches(child, selector)) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  contains(node) {
    for (let current = node; current; current = current.parentNode) if (current === this) return true;
    return false;
  }
}

export function element(tag = 'div', className = '', text = '') {
  const node = new FakeNode('', tag);
  node.className = className;
  node.textContent = text;
  return node;
}

export function createDom() {
  const documentRef = element('document');
  documentRef.activeElement = null;
  const el = (...args) => Object.assign(element(...args), {ownerDocument: documentRef});
  documentRef.createElement = el;
  documentRef.createTextNode = text => Object.assign(el('text', '', String(text)), {nodeType: 3});
  documentRef.documentElement = el('html');
  documentRef.head = el('head');
  documentRef.body = el('body');
  documentRef.append(documentRef.documentElement);
  documentRef.documentElement.append(documentRef.head, documentRef.body);
  documentRef.getElementById = id => documentRef.querySelector('#' + id);
  return {documentRef, el};
}
