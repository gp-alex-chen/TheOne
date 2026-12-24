export class FakeClassList {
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

export class FakeNode {
  constructor(id = '') {
    this.id = id;
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.focused = false;
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.style = {
      setProperty(name, value) { this[name] = value; },
      getPropertyValue(name) { return this[name] || ''; },
    };
    this.classList = new FakeClassList();
    this.className = '';
    this.listeners = new Map();
    this.listenerCounts = new Map();
    this._innerHTML = '';
    this.textContent = '';
    this.attributes = new Map();
  }
  get innerHTML() { return this._innerHTML; }
  set innerHTML(value) {
    this._innerHTML = String(value);
    this.children = [];
  }
  append(...children) {
    for (const child of children) {
      child.parentNode = this;
      this.children.push(child);
    }
  }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  replaceChildren(...children) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.textContent = '';
    this.append(...children);
  }
  addEventListener(name, callback) {
    this.listeners.set(name, callback);
    this.listenerCounts.set(name, (this.listenerCounts.get(name) || 0) + 1);
  }
  removeEventListener(name, callback) {
    if (!callback || this.listeners.get(name) === callback) this.listeners.delete(name);
  }
  closest(selector) {
    for (let node = this; node; node = node.parentNode) {
      if (selector.startsWith('.') && node.className.split(' ').includes(selector.slice(1))) return node;
    }
    return null;
  }
  dispatchEvent(event) {
    if (!event.target) event.target = this;
    const result = this.listeners.get(event.type)?.(event);
    if (event.bubbles && !event.cancelBubble) this.parentNode?.dispatchEvent(event);
    return result;
  }
  click() {
    const event = {
      type: 'click',
      bubbles: true,
      cancelBubble: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.cancelBubble = true; },
    };
    return this.dispatchEvent(event);
  }
  get options() { return this.children; }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  focus() { this.focused = true; }
  querySelectorAll(selector) {
    const found = [];
    const visit = node => {
      for (const child of node.children || []) {
        if (selector.startsWith('.') && child.className?.split(' ').includes(selector.slice(1))) found.push(child);
        if (selector.startsWith('#') && child.id === selector.slice(1)) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  contains(node) {
    return Boolean(node && (node === this || this.children.some((child) => child.contains?.(node))));
  }
  remove() {
    this.removed = true;
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this);
    this.parentNode = null;
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
}
