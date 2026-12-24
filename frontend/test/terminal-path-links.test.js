import test from 'node:test';
import { createDom, element } from './fixtures/dom.js';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createPathLinkProvider } from '../src/terminal/path-links.js';
import { createPathMenu } from '../src/terminal/path-menu.js';

globalThis.self ??= globalThis;
const { Terminal } = createRequire(import.meta.url)('@xterm/xterm');

async function writeTerminal(t, output, cols) {
  const term = new Terminal({ cols, rows: 8 });
  t.after(() => term.dispose());
  await new Promise((resolve) => term.write(output, resolve));
  return term;
}

function linksOn(provider, row) {
  let links;
  provider.provideLinks(row, (value) => { links = value; });
  return links;
}

test('terminal paths are extracted from displayed text and retain their cell ranges', async (t) => {
  const term = await writeTerminal(t,
    '\x1b[4:4moutputs/windows/portable\x1b[0m，(src/main.go:12:3) D:\\out\\build.exe build.log ../..\r\n'
    + 'src/cache.go:316–330\r\n'
    + 'https://example.com/main.go \\\\server\\share\\out.exe C:relative.exe v1.5.1 (L316) 普通文本', 100);
  const calls = [];
  const provider = createPathLinkProvider(term, (...args) => calls.push(args));
  const links = linksOn(provider, 1);
  assert.deepEqual(links.map(({ text }) => text),
    ['outputs/windows/portable', 'src/main.go:12:3', 'D:\\out\\build.exe', 'build.log', '../..']);
  assert.deepEqual(links[0].range, { start: { x: 1, y: 1 }, end: { x: 24, y: 1 } });
  assert.deepEqual(linksOn(provider, 2).map(({ text }) => text), ['src/cache.go:316–330']);
  assert.equal(linksOn(provider, 3), undefined);
  assert.equal(calls.length, 0);
  const click = { button: 0, ctrlKey: false };
  links[0].activate(click, links[0].text);
  assert.deepEqual(calls, [[click, 'outputs/windows/portable']]);
});

test('both rows of a soft-wrapped path link to the full path with spaces and wide characters', async (t) => {
  const term = await writeTerminal(t, '产物 "./输出目录/构建 文件.exe"', 20);
  assert.equal(term.buffer.active.getLine(1).isWrapped, true);
  const provider = createPathLinkProvider(term, () => {});
  for (const row of [1, 2]) {
    const [link] = linksOn(provider, row);
    assert.equal(link.text, './输出目录/构建 文件.exe');
    assert.deepEqual(link.range, { start: { x: 7, y: 1 }, end: { x: 11, y: 2 } });
  }
});

test('path menu ignores scroll from other panes, closes on own host or document scroll, and respects inert modals', () => {
  const {documentRef, el} = createDom();
  Object.assign(documentRef.documentElement, { clientWidth: 1200, clientHeight: 800 });
  documentRef.defaultView = element('window');
  let removed = 0;
  documentRef.createElement = tag => {
    const node = el(tag);
    node.getBoundingClientRect = () => ({ width: 160, height: 100 });
    const remove = node.remove.bind(node);
    node.remove = () => { removed++; remove(); };
    return node;
  };
  const workspaceRoot = { inert: false };
  const hostA = el('div');
  const hostAChild = el('div');
  hostA.appendChild(hostAChild);
  const hostB = el('div');
  const sessionA = { visible: true, dir: 'work', host: hostA, term: { getSelection: () => '', focus() {} } };
  const menu = createPathMenu(documentRef, async () => {}, () => {}, async () => {}, workspaceRoot);

  // Blocked while modal marks workspace inert.
  workspaceRoot.inert = true;
  menu.show(sessionA, { button: 0, clientX: 40, clientY: 50 }, 'src/main.go');
  assert.equal(documentRef.body.children.length, 0);

  workspaceRoot.inert = false;
  menu.show(sessionA, { button: 0, clientX: 40, clientY: 50 }, 'src/main.go');
  assert.equal(documentRef.body.children.length, 1);

  const buttons = documentRef.body.children[0].children.slice(1);
  assert.equal(documentRef.activeElement, buttons[0]);
  for (const [key, index] of [['ArrowUp', 2], ['ArrowDown', 0], ['End', 2], ['Home', 0], ['ArrowDown', 1]]) {
    assert.equal(documentRef.dispatch('keydown', {key}).defaultPrevented, true, key);
    assert.equal(documentRef.activeElement, buttons[index], key);
  }

  // Scroll inside another pane must NOT dismiss path menu.
  documentRef.dispatch('scroll', { target: hostB });
  assert.equal(documentRef.body.children.length, 1);

  // Keydown when activeElement moved outside the menu (e.g. into a modal) must not steal End/Home/Escape.
  const externalInput = el('input');
  documentRef.activeElement = externalInput;
  assert.equal(documentRef.dispatch('keydown', {key: 'End'}).defaultPrevented, false);
  assert.equal(documentRef.activeElement, externalInput);

  // Scroll inside source terminal host dismisses the menu cleanly.
  documentRef.dispatch('scroll', { target: hostAChild });
  assert.equal(documentRef.body.children.length, 0);
  assert.equal(removed, 1);

  // Reopen and verify document scroll also dismisses it.
  menu.show(sessionA, { button: 0, clientX: 40, clientY: 50 }, 'src/main.go');
  assert.equal(documentRef.body.children.length, 1);
  documentRef.dispatch('scroll', { target: documentRef });
  assert.equal(documentRef.body.children.length, 0);
  assert.equal(removed, 2);
  assert.equal(documentRef.listeners.size, 0);
  assert.equal(documentRef.defaultView.listeners.size, 0);
});
