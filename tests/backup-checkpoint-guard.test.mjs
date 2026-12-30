import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { backup, restore } from '../modules/recovery/backup.mjs';
import { openStore } from '../modules/tasks/store.mjs';

// Each case builds its own store in a private folder and is its only writer, so
// it holds the offline window. It takes the pinned state itself, from a snapshot
// made when writing stopped.
const WINDOW = 'test:backup-guard';
const pinned = ({ slots, bytes }) => ({ window: WINDOW, sourceState: { slots, bytes } });

// A copy can return without being verified, so one that must succeed says so.
function verified(receipt) {
  assert.equal(receipt.verified, true, receipt.reason ?? '');
  return receipt;
}

function fixture(t) {
  const root = fs.mkdtempSync(join(fs.realpathSync.native(tmpdir()), 'backup-guard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = openStore(join(root, 'source'));
  const changes = [0, 0, 1, 2].map((base, i) => ({
    changeId: 'edit-' + i, source: 'current', kind: 'note', id: 'example', base,
    body: { title: String(i), text: 'x'.repeat(512) },
  }));
  const receipts = [store.applyEditor(changes[0], () => 'a'.repeat(64)), store.apply(changes[1]),
    store.apply(changes[2])];
  assert.equal(receipts[1].status, 'conflict');
  assert.equal(store.compact().checkpoint, 2);
  receipts.push(store.apply(changes[3]));
  return { store, changes, receipts, held: pinned(store.snapshot()),
    archive: join(root, 'archive'), dest: join(root, 'dest') };
}

test('checkpoint, conflict, editor marker and delta tail survive byte for byte', t => {
  const { store, changes, receipts, held, archive, dest } = fixture(t);
  const snapshot = store.snapshot();
  const intents = store.editorIntents();
  assert.equal(intents.length, 1);
  const names = ['checkpoint-2', 'change-3', 'change-4'];
  const read = root => names.map(name => fs.readFileSync(join(root, name, 'entry')));
  const raw = read(store.dir);
  const saved = verified(backup(store, archive, held));
  assert.equal(saved.slots, 4);
  assert.equal(saved.bytes, snapshot.bytes);
  assert.equal(verified(restore(archive, dest, { window: WINDOW })).digest, saved.digest);
  for (const root of [store.dir, archive, dest]) assert.deepEqual(read(root), raw);
  const recovered = openStore(dest, { openMode: 'existing' });
  assert.deepEqual(recovered.snapshot(), snapshot);
  assert.deepEqual(recovered.editorIntents(), intents);
  changes.forEach((change, i) =>
    assert.deepEqual(recovered.apply(change), { ...receipts[i], duplicate: true }));
});

test('rehashing a checkpoint cannot hide a deleted conflict', t => {
  const { store, held, archive } = fixture(t);
  const path = join(store.dir, 'checkpoint-2', 'entry');
  const value = JSON.parse(fs.readFileSync(path, 'utf8').slice(64));
  value.checkpoint.conflicts.length = 0;
  const json = JSON.stringify(value);
  fs.writeFileSync(path, createHash('sha256').update(json).digest('hex') + json);
  assert.throws(() => backup(store, archive, held), /retain every conflict/);
  assert.equal(fs.existsSync(archive), false);
});

test('backup and restore refuse a gap immediately after the checkpoint', t => {
  const { store, held, archive, dest } = fixture(t);
  verified(backup(store, archive, held));
  for (const root of [store.dir, archive]) fs.rmSync(join(root, 'change-3'), { recursive: true });
  assert.throws(() => backup(store, dest, held), /non-dense/);
  assert.throws(() => restore(archive, dest, { window: WINDOW }), /non-dense/);
  assert.equal(fs.existsSync(dest), false);
});

test('restore rejects a changed checkpoint boundary and a truncated tail before publication', t => {
  const { store, held, archive, dest } = fixture(t);
  verified(backup(store, archive, held));
  const path = join(archive, 'manifest');
  const original = fs.readFileSync(path);
  fs.writeFileSync(path, JSON.stringify({ ...JSON.parse(original), checkpoint: 1 }));
  assert.throws(() => restore(archive, dest, { window: WINDOW }), /manifest/);
  assert.equal(fs.existsSync(dest), false);
  fs.writeFileSync(path, original);
  fs.rmSync(join(archive, 'change-4'), { recursive: true });
  assert.throws(() => restore(archive, dest, { window: WINDOW }), /manifest slot count/);
  assert.equal(fs.existsSync(dest), false);
});
