import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { applyChange, editorService, openDataStore } from '../apps/server/store-api.mjs';
import { matchesOfflineLease, openManagedLocalDevice, restoreManagedLocalDevice }
  from '../modules/sync/local-device.mjs';

function pin(root, prefix) {
  const directory = mkdtempSync(join(root, prefix));
  const { dev, ino } = statSync(directory, { bigint: true });
  return { directory, directoryId: String(dev) + ':' + String(ino) };
}

test('managed offline editor restores both approved saves without replaying duplicates', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'managed-editor-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, 'data');
  const profile = { deviceId: 'phone', source: 'current', serverId: 'linux',
    storeId: 'journal', generation: 1 };
  const options = { ...pin(root, 'device-'), ...profile,
    privateKey: generateKeyPairSync('ed25519').privateKey,
    serverKey: generateKeyPairSync('ed25519').publicKey };
  const state = join(options.directory, 'state.json');
  const scope = Object.freeze({ ...profile, originStoreId: openDataStore(data).storeId,
    user: 'synthetic', task: '1368', session: 'fake001', attempt: 1, purpose: 'offline-pending-only' });
  const owner = Object.freeze({ ...pin(root, 'recovery-'), scopeId: 'fake001-1368-1', active: () => true,
    editorScope: Object.freeze({ ...scope }) });
  const changes = [
    { changeId: 'save-task', source: 'current', kind: 'task', id: 'item-one', base: 0,
      body: { title: 'One', project: 'demo', status: 'todo', priority: 'mid', note: '' } },
    { changeId: 'save-note', source: 'current', kind: 'note', id: 'item-two', base: 0,
      body: { title: 'Two', project: 'demo', body: 'Text', tags: '' } },
  ];
  const rows = changes.map(change => ({ status: 'pending', delivery: { device: 'phone', ...change } }));
  const intents = [];
  const receipts = [];

  function checkStore(store) {
    assert.deepEqual(store.editorIntents(), intents);
    const { slots, records, conflicts } = store.snapshot();
    assert.equal(slots, intents.length);
    assert.deepEqual(conflicts, []);
    assert.equal(records.length, slots);
    for (const { slot, change } of intents) {
      const { base, ...fields } = change;
      assert.deepEqual(records.find(record => record.slot === slot),
        { ...fields, slot, revision: base + 1, digest: receipts[slot - 1].digest });
    }
  }

  async function session(initialize, work) {
    const device = openManagedLocalDevice({ ...options, initialize }, owner);
    let editor;
    try {
      const origin = openDataStore(data);
      async function check() {
        checkStore(origin.store);
        const doc = await device.snapshot();
        assert.equal(doc.since, 0);
        assert.equal(doc.blocked, false);
        assert.deepEqual(doc.edits, rows.slice(0, intents.length));
        assert.deepEqual(await device.changes(), []);
      }
      // Check persistence before the editor has any chance to fill a missing row.
      if (!initialize) await check();
      assert.equal(matchesOfflineLease(device.snapshot, scope, device.enqueue), true);
      const approvals = [];
      editor = await editorService(origin, Object.freeze({
        scope, device: Object.freeze({ snapshot: device.snapshot, enqueue: device.enqueue }),
        authorize(actual, row) {
          if (!isDeepStrictEqual(actual, scope) ||
              !rows.some(expected => isDeepStrictEqual(expected.delivery, row))) return false;
          approvals.push(row.changeId);
          return true;
        },
      }));
      assert.ok(editor);
      await editor.resume();
      await check();
      await work(change => applyChange({ ...origin, editor }, structuredClone(change)), approvals);
      await check();
    } finally {
      try { await editor?.stop(); } finally { device.close(); }
    }
  }

  async function save(submit, approvals) {
    const slot = intents.length + 1;
    const change = changes[slot - 1];
    const { receipt, conflict } = await submit(change);
    assert.equal(conflict, false);
    assert.equal(receipt.status, 'applied');
    assert.equal(receipt.durable, true);
    assert.equal(receipt.duplicate, false);
    assert.equal(receipt.slot, slot);
    assert.equal(receipt.changeId, change.changeId);
    assert.ok(approvals.filter(id => id === change.changeId).length >= 2);
    const marker = openDataStore(data).store.editorIntents()[slot - 1]?.marker;
    assert.match(marker, /^[a-f0-9]{64}$/);
    receipts.push(receipt);
    intents.push({ slot, marker, change });
  }

  async function retry(submit) {
    for (const [index, change] of changes.entries()) {
      assert.deepEqual((await submit(change)).receipt, { ...receipts[index], duplicate: true });
    }
  }

  await session(true, save);
  const a = readFileSync(state);
  await session(false, save);
  const ab = readFileSync(state);
  assert.ok(!a.equals(ab));
  await session(false, retry);
  assert.deepEqual(readFileSync(state), ab);

  // Roll back only the closed device, leaving the editor and recovery root current.
  writeFileSync(state, a);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.throws(() => openManagedLocalDevice(options, owner),
      error => error instanceof Error && error.message === 'Local device unavailable');
    assert.deepEqual(readFileSync(state), a);
    checkStore(openDataStore(data).store);
  }
  assert.equal(restoreManagedLocalDevice(options, owner), true);
  assert.deepEqual(readFileSync(state), ab);
  await session(false, retry);
  assert.deepEqual(readFileSync(state), ab);
});
