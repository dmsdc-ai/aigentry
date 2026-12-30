import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openStore } from '../modules/tasks/store.mjs';

const task = { source: 'current', kind: 'task', id: 'item-one', changeId: 'linux-one', base: 0,
  body: { title: 'Pack', project: 'demo', status: 'todo', priority: 'mid', note: '' } };
const note = { source: 'current', kind: 'note', id: 'item-two', changeId: 'linux-two', base: 0,
  body: { title: 'Route', project: 'demo', body: 'Bring maps', tags: '' } };
const local = { ...task, changeId: 'local-one', body: { ...task.body, title: 'Local' } };
const allow = () => true;

function fixture(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'replica-create-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(dir);
  assert.equal(typeof store.applyReplica, 'function');
  return store;
}

// Include immutable file identity as well as bytes to detect replay rewrites.
function disk(dir) {
  return readdirSync(dir).sort().map(name => {
    const path = join(dir, name);
    const stat = statSync(path, { bigint: true });
    return [name, stat.ino, stat.mtimeNs, stat.isDirectory() ? disk(path) : readFileSync(path)];
  });
}

function reopen(store) {
  const reader = openStore(store.dir, { openMode: 'existing' });
  assert.deepEqual(reader.editorIntents(), []);
  return reader.snapshot();
}

function attempt(store, change, guard) {
  let result;
  try {
    result = store.applyReplica(structuredClone(change), guard);
  } catch {
    return; // Synchronous rejection and a no-op are both allowed.
  }
  assert.notEqual(typeof result?.then, 'function');
}

function unchanged(store, change, guard = allow) {
  const before = reopen(store);
  const files = disk(store.dir);
  attempt(store, change, guard);
  assert.deepEqual(disk(store.dir), files);
  assert.deepEqual(reopen(store), before);
}

function create(store, change, guard = allow) {
  const result = store.applyReplica(structuredClone(change), guard);
  assert.notEqual(typeof result?.then, 'function');
}

function assertCreates(store, changes) {
  const state = reopen(store);
  assert.equal(state.slots, changes.length);
  assert.equal(state.records.length, changes.length);
  assert.deepEqual(state.conflicts, []);
  assert.deepEqual(state.history.map(row => row.changeId), changes.map(change => change.changeId));
  changes.forEach(({ base, ...change }, index) => {
    const slot = index + 1;
    const record = state.records.find(row => row.slot === slot);
    assert.deepEqual(record, { ...change, slot, revision: 1, digest: record?.digest });
    const { body, ...identity } = change;
    assert.deepEqual(state.history[index], { ...identity, slot, base, head: 0, revision: 1,
      status: 'applied', digest: record.digest });
  });
}

test('task and note retain original identities without outbound intent across replay and compaction', t => {
  const store = fixture(t);
  create(store, task);
  create(store, note);
  assertCreates(store, [task, note]);
  unchanged(store, task);
  unchanged(store, note);
  assert.equal(store.compact().checkpoint, 1);
  assertCreates(store, [task, note]);
  unchanged(store, task);
  unchanged(store, { ...task, id: 'different-key' });
  unchanged(store, { ...task, body: local.body });
  unchanged(store, local);
  const third = { ...note, id: 'item-three', changeId: 'linux-three' };
  create(store, third);
  assert.equal(store.compact().checkpoint, 2);
  unchanged(store, note);
  assertCreates(store, [task, note, third]);
});

test('only literal synchronous true authorizes a create and failures leave the slot reusable', t => {
  const store = fixture(t);
  for (const guard of [null, () => false, async () => true, () => 1, () => { throw Error('revoked'); }]) {
    unchanged(store, task, guard);
  }
  for (const invalid of [{ base: 1 }, { base: '0' }, { kind: 'other' }, { body: [] },
    { changeId: '' }, { editorIntent: 'a'.repeat(64) }]) {
    unchanged(store, { ...task, ...invalid });
  }
  let calls = 0;
  create(store, task, () => { calls++; return true; });
  assert.ok(calls > 0);
  assertCreates(store, [task]);
});

test('ordinary head blocks overwrite, matching-base update and changeId reuse on another key', t => {
  const store = fixture(t);
  assert.equal(store.apply(local).status, 'applied');
  unchanged(store, task);
  unchanged(store, { ...task, base: 1 });
  unchanged(store, { ...note, changeId: local.changeId });
  assertCreates(store, [local]);
});

test('a conflict alone reserves its key even after checkpointing', t => {
  const store = fixture(t);
  const stale = { ...local, base: 3 };
  assert.equal(store.apply(stale).status, 'conflict');
  const before = reopen(store);
  assert.deepEqual(before.records, []);
  assert.equal(before.conflicts.length, 1);
  assert.deepEqual(before.conflicts[0].body, stale.body);
  unchanged(store, task);
  create(store, note);
  assert.equal(store.compact().checkpoint, 1);
  unchanged(store, task);
  const after = reopen(store);
  assert.deepEqual(after.conflicts, before.conflicts);
  assert.deepEqual(after.records.map(row => row.changeId), [note.changeId]);
  assert.equal(after.slots, 2);
});

test('same-key ordinary writer inside the guard wins without a replica conflict slot', t => {
  const store = fixture(t);
  const writer = openStore(store.dir);
  let receipt;
  attempt(store, task, () => {
    receipt ??= writer.apply(local);
    return true;
  });
  assert.equal(receipt?.status, 'applied');
  assertCreates(store, [local]);
});

for (const renewed of [false, true]) {
  test(`unrelated writer takes slot one, next guard returns ${renewed}`, t => {
    const store = fixture(t);
    const writer = openStore(store.dir);
    let calls = 0;
    const guard = () => {
      if (++calls > 1) return renewed;
      writer.apply(local);
      return true;
    };
    if (renewed) create(store, note, guard);
    else attempt(store, note, guard);
    assert.ok(calls >= 2, 'a lost slot requires fresh authorization');
    assertCreates(store, renewed ? [local, note] : [local]);
  });
}

test('damaged prior entry prevents publication and stays intact until fixture repair', t => {
  const store = fixture(t);
  store.apply(local);
  const path = join(store.dir, 'change-1', 'entry');
  const original = readFileSync(path);
  writeFileSync(path, original.subarray(0, original.length - 1));
  const damaged = disk(store.dir);
  assert.throws(() => store.snapshot());
  attempt(store, note, allow);
  assert.deepEqual(disk(store.dir), damaged);
  writeFileSync(path, original);
  assertCreates(store, [local]);
  create(store, note);
  assertCreates(store, [local, note]);
});
