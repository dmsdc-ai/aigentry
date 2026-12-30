import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyChange, applyResolve, buildState, openDataStore } from '../apps/server/store-api.mjs';

const key = { source: 'current', kind: 'task', id: '1366' };
const body = title => ({ title, project: 'demo', status: 'todo', priority: 'mid', note: title });
const choice = { ...key, slot: 1, changeId: 'choose', base: 0, body: body('chosen') };
const view = { sessions: [], hosts: [], devices: [], capabilities: { sessions: false } };

function checkpoint(server) {
  // compact keeps the last slot live. Push the subject into the checkpoint.
  const before = server.store.snapshot();
  const id = String(2000 + before.slots);
  const tail = { ...key, id, changeId: 'tail-' + id, base: 0, body: body('other') };
  assert.equal(applyChange(server, tail).receipt.status, 'applied');
  const saved = server.store.snapshot();
  assert.equal(server.store.compact().compacted, true);
  const reopened = openDataStore(server.root, { existing: true });
  const after = reopened.store.snapshot();
  assert.equal(after.checkpoint, before.slots);
  assert.deepEqual(after.history, saved.history);
  assert.deepEqual(after.conflicts, saved.conflicts);
  assert.deepEqual(after.records, saved.records);
  return reopened;
}

function missing(t, compact) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'workbench-head-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = openDataStore(join(dir, 'origin'));
  const proposal = { ...key, changeId: 'proposal', base: 1, body: body('original') };
  const { receipt } = applyChange(server, proposal);
  assert.equal(receipt.status, 'conflict');
  const current = compact ? checkpoint(server) : server;
  const state = buildState(current, view);
  assert.deepEqual(state.conflicts, [{ ...proposal, slot: 1, head: 0 }]);
  assert.ok(!state.records.some(row => row.id === key.id));
  return current;
}

for (const compact of [false, true]) {
  const stage = compact ? 'checkpoint' : 'journal';

  test('baseline + candidate: one legacy creation from ' + stage, t => {
    let server = missing(t, compact);
    const before = server.store.snapshot();
    const { receipt } = applyResolve(server, choice);
    assert.equal(receipt.status, 'applied');
    assert.equal(receipt.changeId, 'r1.choose');
    assert.equal(receipt.revision, 1);
    assert.equal(receipt.duplicate, false);
    assert.equal(receipt.durable, true);
    const closed = server.store.snapshot();
    assert.equal(closed.slots, before.slots + 1);
    assert.deepEqual(closed.history.slice(0, -1), before.history);
    assert.deepEqual(closed.conflicts, before.conflicts);
    assert.deepEqual(buildState(server, view).conflicts, []);
    assert.deepEqual(buildState(server, view).records.find(row => row.id === key.id),
      { ...key, revision: 1, body: choice.body });

    for (const reopen of [false, true]) {
      if (reopen) server = checkpoint(server);
      const saved = server.store.snapshot();
      assert.deepEqual(applyResolve(server, choice),
        { conflict: false, receipt: { ...receipt, duplicate: true } });
      assert.throws(() => applyResolve(server, { ...choice, body: body('changed') }), { status: 409 });
      assert.throws(() => applyResolve(server, { ...choice, changeId: 'second', base: 1 }), { status: 409 });
      assert.deepEqual(server.store.snapshot(), saved);
      assert.deepEqual(buildState(server, view).conflicts, []);
    }
  });

  // The landed version journals stale choices as conflicts and treats wr2 IDs as opaque.
  for (const [name, request] of [
    ['stale base', { ...choice, base: 1 }],
    ['guard without a head', { ...choice, changeId: 'wr2.00000000-0000-4000-8000-000000000001.' + '0'.repeat(64) }],
  ]) {
    test('candidate only: refuse ' + name + ' on ' + stage, t => {
      const server = missing(t, compact);
      const before = server.store.snapshot();
      assert.throws(() => applyResolve(server, request), { status: 409 });
      assert.deepEqual(server.store.snapshot(), before);
    });
  }
}
