import test from 'node:test';
import { element, createDom } from './fixtures/dom.js';
import assert from 'node:assert/strict';

import { createDevCssReloader } from '../src/app/dev-css-reload.js';

function makeDoc(initialLinks = [{ rel: 'stylesheet', href: 'main.css' }]) {
  const {documentRef, el} = createDom();
  for (const spec of initialLinks) {
    const link = el('link');
    link.setAttribute('rel', spec.rel);
    link.setAttribute('href', spec.href);
    documentRef.head.appendChild(link);
  }
  return documentRef;
}

test('createDevCssReloader swaps main.css atomically after load without FOUC and preserves base href', () => {
  const doc = makeDoc([
    { rel: 'stylesheet', href: 'other.css' },
    { rel: 'stylesheet', href: 'main.css' },
  ]);
  const initialOther = doc.head.children[0];
  const initialMain = doc.head.children[1];
  const applied = [];
  let clock = 1000;

  const reloader = createDevCssReloader({
    documentRef: doc,
    now: () => ++clock,
    onApplied: (info) => applied.push(info),
  });

  assert.equal(reloader.reload({ updatedAt: 1700000000000 }), true);
  assert.equal(doc.head.children.length, 3);
  assert.equal(doc.head.children[0], initialOther);
  assert.equal(doc.head.children[1], initialMain, 'old stylesheet stays attached until new one loads');
  const firstNext = doc.head.children[2];
  assert.equal(firstNext.getAttribute('href'), 'main.css?t=1700000000000-1');
  assert.equal(applied.length, 0);

  // Simulate load completion: old link removed, new link active, onApplied fired.
  firstNext.dispatch('load');
  assert.deepEqual(doc.head.children, [initialOther, firstNext]);
  assert.equal(applied.length, 1);
  assert.equal(applied[0].href, 'main.css?t=1700000000000-1');

  // Second reload strips prior ?t= query cleanly and uses fallback clock when payload omitted.
  assert.equal(reloader.reload(), true);
  assert.equal(doc.head.children.length, 3);
  const secondNext = doc.head.children[2];
  assert.equal(secondNext.getAttribute('href'), 'main.css?t=1001-2');
  secondNext.dispatch('load');
  assert.deepEqual(doc.head.children, [initialOther, secondNext]);
  assert.equal(applied.length, 2);
});

test('createDevCssReloader preserves existing stylesheet when replacement fails to load', () => {
  const doc = makeDoc();
  const initialMain = doc.head.children[0];
  let appliedCount = 0;

  const reloader = createDevCssReloader({
    documentRef: doc,
    onApplied: () => { appliedCount += 1; },
  });

  assert.equal(reloader.reload({ updatedAt: 500 }), true);
  const failedLink = doc.head.children[1];
  failedLink.dispatch('error');

  assert.deepEqual(doc.head.children, [initialMain]);
  assert.equal(appliedCount, 0);
  assert.equal(failedLink.listenerCount('load'), 0);
  assert.equal(failedLink.listenerCount('error'), 0);
});

test('createDevCssReloader cancels superseded pending link on rapid reloads', () => {
  const doc = makeDoc();
  const initialMain = doc.head.children[0];
  const applied = [];

  const reloader = createDevCssReloader({
    documentRef: doc,
    onApplied: (info) => applied.push(info.href),
  });

  reloader.reload({ updatedAt: 100 });
  const firstPending = doc.head.children[1];
  const firstLoadListeners = [...(firstPending.listeners.get('load') || [])];

  reloader.reload({ updatedAt: 200 });
  const secondPending = doc.head.children[1];
  assert.deepEqual(doc.head.children, [initialMain, secondPending]);
  assert.equal(firstPending.parentNode, null);
  assert.equal(firstPending.listenerCount('load'), 0);

  // Even if an old listener were invoked manually, stale revision must be ignored.
  for (const fn of firstLoadListeners) fn();
  assert.deepEqual(doc.head.children, [initialMain, secondPending]);
  assert.deepEqual(applied, []);

  secondPending.dispatch('load');
  assert.deepEqual(doc.head.children, [secondPending]);
  assert.deepEqual(applied, ['main.css?t=200-2']);
});

test('createDevCssReloader stop cleans up pending swap while remaining restartable', () => {
  const doc = makeDoc();
  const initialMain = doc.head.children[0];
  let appliedCount = 0;

  const reloader = createDevCssReloader({
    documentRef: doc,
    onApplied: () => { appliedCount += 1; },
  });

  reloader.reload({ updatedAt: 300 });
  const pending = doc.head.children[1];
  const staleHandlers = [...(pending.listeners.get('load') || [])];
  reloader.stop();

  assert.deepEqual(doc.head.children, [initialMain]);
  for (const fn of staleHandlers) fn();
  assert.equal(appliedCount, 0);

  // Subsequent reload after restart works normally.
  assert.equal(reloader.reload({ updatedAt: 400 }), true);
  const next = doc.head.children[1];
  next.dispatch('load');
  assert.deepEqual(doc.head.children, [next]);
  assert.equal(appliedCount, 1);
});

test('createDevCssReloader appends into head when no initial link exists and no-ops without head', () => {
  const emptyDoc = makeDoc([]);
  const reloader = createDevCssReloader({ documentRef: emptyDoc });
  assert.equal(reloader.reload({ updatedAt: 999 }), true);
  assert.equal(emptyDoc.head.children.length, 1);
  assert.equal(emptyDoc.head.children[0].getAttribute('href'), 'main.css?t=999-1');

  const headlessReloader = createDevCssReloader({ documentRef: { createElement: () => element('link') } });
  assert.equal(headlessReloader.reload({ updatedAt: 999 }), false);
});
