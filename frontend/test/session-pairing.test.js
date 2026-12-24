import test from 'node:test';
import assert from 'node:assert/strict';
import { listSig, pairPendingSessions } from '../src/sessions/pairing.js';
import { session } from './fixtures/session-ui.js';

test('listSig changes for each displayed field independently', () => {
  const row = {...session('a', 'work', 'A', 'one'), provider: 'claude', updatedAtMs: 1000};
  const baseline = listSig([row]);
  assert.equal(listSig([{...row}]), baseline);
  const changes = {id: 'b', dir: 'other', name: 'B', time: 'two', updatedAtMs: 1001, provider: 'codex'};
  for (const [key, value] of Object.entries(changes)) {
    assert.notEqual(listSig([{...row, [key]: value}]), baseline, key);
  }
});

test('Claude pending sessions never pair with Codex history in the same directory', () => {
  const pending = [{ token: 'new-1', dir: 'C:/work' }];
  const newToReal = new Map();
  const remaining = pairPendingSessions({ pending, lastLoaded: [], list: [
    { id: 'codex:existing', provider: 'codex', dir: 'C:/work' },
  ], newToReal, realToNew: new Map() });
  assert.deepEqual(remaining, pending);
  assert.equal(newToReal.size, 0);
});

test('pairPendingSessions maps same-directory pending entries FIFO', () => {
  const realToNew = new Map([['existing', 'new-existing']]);
  const newToReal = new Map();
  const paired = [];
  const remaining = pairPendingSessions({
    pending: [
      { token: 'new-1', dir: 'work' },
      { token: 'new-2', dir: 'work' },
      { token: 'new-3', dir: 'other' },
    ],
    lastLoaded: [session('old', 'work')],
    list: [session('real-1', 'work', 'One'), session('real-2', 'work', 'Two'), session('existing', 'work')],
    realToNew,
    newToReal,
    onPair: (pending, real) => paired.push([pending.token, real]),
  });
  assert.deepEqual(paired, [['new-1', 'real-1'], ['new-2', 'real-2']]);
  assert.deepEqual(remaining, [{ token: 'new-3', dir: 'other' }]);
  assert.equal(newToReal.get('new-1'), 'real-1');
});
