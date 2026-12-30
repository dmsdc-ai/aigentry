import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { openStore } from '../modules/tasks/store.mjs';

const remote = {
  source: 'current', kind: 'task', id: 'item-one', changeId: 'remote-one', base: 0,
  body: { title: 'Pack', project: 'demo', status: 'todo', priority: 'mid', note: '' },
};
const local = { ...remote, changeId: 'local-one', body: { ...remote.body, title: 'Local' } };
const note = {
  source: 'current', kind: 'note', id: 'item-two', changeId: 'local-two', base: 0,
  body: { title: 'Route', project: 'demo', body: 'Bring maps', tags: '' },
};
const reopen = dir => openStore(dir, { openMode: 'existing' });

function fixture(t) {
  const parent = mkdtempSync(join(realpathSync(tmpdir()), 'replica-cas-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  return openStore(join(parent, 'store'));
}

function waitFor(signal, phase) {
  while (Atomics.load(signal, 0) < phase) {
    assert.notEqual(Atomics.wait(signal, 0, phase - 1, 10000), 'timed-out',
      'writer did not reach phase ' + phase);
  }
}

function advance(signal, phase) {
  Atomics.store(signal, 0, phase);
  Atomics.notify(signal, 0);
}

if (!isMainThread && workerData?.ordinaryWriter) {
  const { dir, signal } = workerData;
  const writer = reopen(dir);
  parentPort.postMessage('ready');
  waitFor(signal, 1);
  try {
    parentPort.postMessage(writer.apply(local));
  } finally {
    advance(signal, 2);
  }
} else {
  test('replacing the root during authorization invalidates the old handle', t => {
    const store = fixture(t);
    const moved = store.dir + '-old';
    const before = store.snapshot();
    assert.throws(() => store.applyReplica(remote, () => {
      renameSync(store.dir, moved);
      openStore(store.dir, { openMode: 'exclusive' });
      return true;
    }), /Replica store root changed/);
    assert.throws(() => store.applyReplica(remote, () => true), /Replica store root changed/);
    for (const dir of [moved, store.dir]) {
      assert.deepEqual(reopen(dir).snapshot(), before);
      assert.deepEqual(readdirSync(dir), []);
    }
    assert.equal(reopen(store.dir).applyReplica(remote, () => true).slot, 1);
  });

  test('guard compacts away the proposed slot before publication', t => {
    const store = fixture(t);
    const writer = reopen(store.dir);
    let calls = 0;
    const receipt = store.applyReplica(remote, () => {
      if (++calls === 1) {
        assert.equal(writer.apply(note).slot, 1);
        assert.equal(writer.apply({ ...note, id: 'third', changeId: 'local-three' }).slot, 2);
        assert.equal(writer.compact().checkpoint, 1);
        assert.ok(!readdirSync(store.dir).includes('change-1'));
      }
      return true;
    });
    assert.equal(calls, 2);
    assert.equal(receipt.slot, 3);
    assert.ok(!readdirSync(store.dir).includes('change-1'));
    const state = reopen(store.dir).snapshot();
    assert.equal(state.checkpoint, 1);
    assert.deepEqual(state.history.map(row => row.changeId), [note.changeId, 'local-three', remote.changeId]);
    assert.deepEqual(state.conflicts, []);
    assert.equal(state.records.length, 3);
  });

  test('checkpoint advancement alone requires renewed authorization', t => {
    const store = fixture(t);
    store.apply(note);
    store.apply({ ...note, id: 'third', changeId: 'local-three' });
    let calls = 0;
    assert.throws(() => store.applyReplica(remote, () => {
      if (++calls > 1) return false;
      assert.equal(store.compact().checkpoint, 1);
      return true;
    }), /Replica creation denied/);
    assert.equal(calls, 2);
    assert.equal(reopen(store.dir).snapshot().slots, 2);
  });

  test('exact replay returns every stored receipt field even after the head changes', t => {
    const store = fixture(t);
    const first = store.applyReplica(remote, () => true);
    const { body, ...identity } = remote;
    const stored = reopen(store.dir).snapshot().history[0];
    assert.match(stored.digest, /^[a-f0-9]{64}$/);
    assert.deepEqual(stored, { ...identity, slot: 1, head: 0, revision: 1,
      status: 'applied', digest: stored.digest });
    assert.deepEqual(first, { ...stored, durable: true, duplicate: false });
    store.apply({ ...local, base: 1 });
    for (const compact of [false, true]) {
      if (compact) assert.equal(store.compact().checkpoint, 1);
      const reader = reopen(store.dir);
      const before = reader.snapshot();
      assert.equal(before.records[0].revision, 2);
      const duplicate = reader.applyReplica(structuredClone(remote), () => assert.fail('guard on replay'));
      assert.deepEqual(duplicate, { ...stored, durable: true, duplicate: true });
      assert.deepEqual(reopen(store.dir).snapshot(), before);
    }
  });

  for (const finishFirst of [true, false]) {
    test(finishFirst ? 'ordinary worker commits while the guard waits' :
      'ordinary worker and guarded creator race for the same key', { timeout: 30000 }, async t => {
      const store = fixture(t);
      const signal = new Int32Array(new SharedArrayBuffer(4));
      const worker = new Worker(new URL(import.meta.url), {
        workerData: { ordinaryWriter: true, dir: store.dir, signal },
      });
      try {
        assert.deepEqual(await once(worker, 'message'), ['ready']);
        const result = once(worker, 'message');
        let calls = 0;
        let receipt;
        let rejection;
        try {
          receipt = store.applyReplica(remote, () => {
            calls++;
            advance(signal, 1);
            if (finishFirst) waitFor(signal, 2);
            return true;
          });
        } catch (error) {
          rejection = error;
        }
        const [ordinary] = await result;
        assert.equal(calls, 1);
        const reader = reopen(store.dir);
        const state = reader.snapshot();
        assert.deepEqual(reader.editorIntents(), []);
        assert.equal(state.records.length, 1);
        assert.equal(ordinary.duplicate, false);
        assert.equal(ordinary.durable, true);
        if (finishFirst || ordinary.status === 'applied') {
          assert.match(rejection?.message ?? '', /Replica target is occupied or conflicted/);
          assert.equal(receipt, undefined);
          assert.equal(ordinary.status, 'applied');
          assert.equal(ordinary.slot, 1);
          assert.deepEqual(state.history.map(row => row.changeId), [local.changeId]);
          assert.deepEqual(state.records[0].body, local.body);
          assert.deepEqual(state.conflicts, []);
        } else {
          assert.ifError(rejection);
          assert.equal(receipt.status, 'applied');
          assert.equal(receipt.slot, 1);
          assert.equal(ordinary.status, 'conflict');
          assert.equal(ordinary.slot, 2);
          assert.equal(ordinary.head, 1);
          assert.deepEqual(state.history.map(row => row.changeId), [remote.changeId, local.changeId]);
          assert.deepEqual(state.records[0].body, remote.body);
          assert.deepEqual(state.conflicts.map(row => row.body), [local.body]);
        }
        assert.equal(state.slots, ordinary.slot);
      } finally {
        await worker.terminate();
      }
    });
  }
}
