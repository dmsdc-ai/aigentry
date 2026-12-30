import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isDeepStrictEqual as equal } from 'node:util';
import { applyChange, editorService, openDataStore } from '../apps/server/store-api.mjs';
import { backup, restore } from '../modules/recovery/backup.mjs';
import { openLocalDevice } from '../modules/sync/local-device.mjs';

// Each case builds its own store in a private folder. Once its editor has
// stopped and its device is closed nothing writes there, so it holds the offline
// window, and the snapshot it takes then is the state it pins.
const WINDOW = 'test:checkpoint-recovery';

const task = { changeId: 'save-one', source: 'current', kind: 'task', id: 'item-one', base: 0,
  body: { title: 'First', project: 'demo', status: 'todo', priority: 'mid', note: '' } };
const note = { changeId: 'save-two', source: 'current', kind: 'note', id: 'item-two', base: 0,
  body: { title: 'Second', project: 'demo', body: 'Original text', tags: '' } };
const changes = [task, note,
  { ...task, changeId: 'revise-one', base: 1, body: { ...task.body, title: 'Later' } },
  { ...note, changeId: 'save-three', id: 'item-three', body: { ...note.body, body: 'Tail' } }];
const profile = { deviceId: 'phone', source: 'current', serverId: 'linux', storeId: 'journal', generation: 1 };
const pending = changes.filter(c => !c.base).map(change =>
  ({ status: 'pending', delivery: { device: profile.deviceId, ...change } }));

for (const compact of [false, true]) {
  test(`restore editor history and replay original profile from ${compact ? 'checkpoint and tail' : 'dense slots'}`, async t => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'checkpoint-recovery-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const data = join(root, 'data');
    const original = openDataStore(data);
    const { store } = original;
    const directory = join(root, 'device');
    mkdirSync(directory, { mode: 0o700 });
    const { dev, ino } = statSync(directory, { bigint: true });
    const config = { ...profile, directory, directoryId: `${dev}:${ino}`,
      privateKey: generateKeyPairSync('ed25519').privateKey,
      serverKey: generateKeyPairSync('ed25519').publicKey };
    const scope = Object.freeze({ ...profile, originStoreId: original.storeId, user: 'synthetic',
      task: '1368', session: 'fake018', attempt: 1, purpose: 'offline-pending-only' });

    async function withEditor(context, initialize, run) {
      const device = openLocalDevice({ ...config, initialize });
      let editor;
      try {
        // During seeding authorize each creation once, withholding its immediate handoff.
        const seen = new Set();
        editor = await editorService(context, Object.freeze({ scope,
          device: Object.freeze({ snapshot: device.snapshot, enqueue: device.enqueue }),
          authorize(actual, row) {
            if (!equal(actual, scope) || !pending.some(p => equal(p.delivery, row))) return false;
            if (initialize && seen.has(row.changeId)) return false;
            seen.add(row.changeId);
            return true;
          },
        }));
        assert.ok(editor);
        await run(editor, device);
      } finally {
        try { await editor?.stop(); } finally { device.close(); }
      }
    }

    const receipts = [];
    await withEditor(original, true, async (editor, device) => {
      for (const change of changes) {
        const { receipt } = await applyChange({ store, editor }, structuredClone(change));
        assert.equal(receipt.status, 'applied');
        assert.equal(receipt.durable, true);
        assert.equal(receipt.slot, receipts.length + 1);
        receipts.push(receipt);
      }
      assert.deepEqual((await device.snapshot()).edits, []);
    });
    const intents = store.editorIntents();
    assert.deepEqual(intents.map(({ slot, change }) => [slot, change]), [[1, task], [2, note], [4, changes[3]]]);
    const before = store.snapshot();
    if (compact) {
      assert.equal(store.compact().checkpoint, 3);
      assert.equal(existsSync(join(store.dir, 'change-1')), false);
      assert.ok(existsSync(join(store.dir, 'change-4', 'entry')));
      assert.deepEqual(store.editorIntents(), intents);
      assert.deepEqual(store.snapshot().history, before.history);
    }
    const snapshot = store.snapshot();
    const archive = join(root, 'archive');
    let lost = pending.length;
    try {
      const { slots, bytes } = snapshot;
      const saved = backup(store, archive, { window: WINDOW, sourceState: { slots, bytes } });
      // The origin ID is path-bound. Vacate the path for a fresh restore.
      renameSync(store.dir, join(root, 'source'));
      assert.equal(existsSync(store.dir), false);
      const restored = restore(archive, store.dir, { window: WINDOW });
      assert.ok(existsSync(store.dir));
      const recovered = openDataStore(data);
      assert.equal(recovered.storeId, original.storeId);
      const rows = recovered.store.editorIntents();
      await withEditor(recovered, false, async (editor, device) => {
        assert.deepEqual((await device.snapshot()).edits, []);
        await editor.resume();
        await editor.resume();
      });
      const reader = openLocalDevice(config);
      let edits;
      try { edits = (await reader.snapshot()).edits; } finally { reader.close(); }
      lost = pending.filter((expected, i) => {
        const id = expected.delivery.changeId;
        return !equal(rows.filter(r => r.change.changeId === id), [intents[i]]) ||
          !equal(edits.filter(r => r.delivery.changeId === id), [expected]);
      }).length;
      assert.deepEqual(edits, pending);
      assert.deepEqual(rows, intents);
      assert.equal(saved.verified, true);
      assert.equal(restored.verified, true);
      assert.equal(restored.digest, saved.digest);
      assert.deepEqual(recovered.store.snapshot(), snapshot);
      for (const [i, change] of changes.entries()) {
        assert.deepEqual(recovered.store.apply(change), { ...receipts[i], duplicate: true });
      }
      assert.throws(() => recovered.store.apply({ ...task, body: changes[2].body }), /does not match/);
      assert.deepEqual(recovered.store.snapshot(), snapshot);
      assert.deepEqual(recovered.store.editorIntents(), intents);
    } finally {
      t.diagnostic(`lost or invalid restored editor edits = ${lost}/${pending.length}`);
    }
  });
}
