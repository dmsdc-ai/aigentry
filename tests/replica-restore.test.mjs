import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applyChange, buildState, editorService, openDataStore, prepareReplicaImport, validateChange }
  from '../apps/server/store-api.mjs';
import { backup, restore } from '../modules/recovery/backup.mjs';

const task = { source: 'current', kind: 'task', id: 'item-one', changeId: 'linux-one', base: 0,
  body: { title: 'Pack', project: 'demo', status: 'todo', priority: 'mid', note: 'Bring maps' } };
const note = { source: 'current', kind: 'note', id: 'item-two', changeId: 'linux-two', base: 0,
  body: { title: 'Route', project: 'demo', body: 'Take the train', tags: 'travel' } };
const local = { ...task, id: 'item-three', changeId: 'local-one', body: { ...task.body, title: 'Print' } };
const edit = { ...local, changeId: 'local-two', base: 1, body: { ...local.body, note: 'Two copies' } };
const marker = 'a'.repeat(64);
const intents = [{ slot: 2, marker, change: local }];
const allow = () => true;
// The case is the only writer of its store, so it holds the offline window.
const WINDOW = 'test:replica-restore';
const sessionView = { sessions: [], hosts: [], devices: [], capabilities: { sessions: false } };

function expectedReceipt({ body, ...identity }, slot) {
  const digest = createHash('sha256').update(JSON.stringify(body, Object.keys(body).sort())).digest('hex');
  return { ...identity, slot, digest, head: identity.base, revision: identity.base + 1,
    status: 'applied', durable: true, duplicate: false };
}

function checkReplay(app, expected) {
  const { store } = app;
  assert.deepEqual(store.snapshot(), expected);
  assert.deepEqual(store.editorIntents(), intents);
  for (const [change, slot] of [[task, 1], [note, 3]]) {
    assert.deepEqual(store.applyReplica(change, allow), { ...expectedReceipt(change, slot), duplicate: true });
    assert.deepEqual(store.snapshot(), expected);
    assert.deepEqual(store.editorIntents(), intents);
  }
  const state = buildState(app, sessionView);
  assert.equal(state.storeId, app.storeId);
  assert.equal(state.slots, 4);
  assert.deepEqual(state.conflicts, []);
  assert.equal(state.records.length, 3);
  for (const { source, kind, id, base, body } of [task, note, edit]) {
    assert.deepEqual(state.records.find(row => row.id === id), { source, kind, id, revision: base + 1, body });
  }
}

test('editor ledger restores two replica creations and preserves only the original local intent', async t => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'replica-restore-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = openDataStore(join(root, 'original'));
  const { store } = app;
  const archive = join(root, 'backup');
  const target = join(root, 'restored');
  mkdirSync(target, { mode: 0o700 });

  // Synthetic sibling data must stay outside the editor ledger and its archive.
  const canary = 'synthetic-device-material-0002';
  mkdirSync(join(app.root, 'device'), { mode: 0o700 });
  writeFileSync(join(app.root, 'device', 'credentials'), canary, { mode: 0o600 });

  assert.deepEqual(store.applyReplica(validateChange(task), allow), expectedReceipt(task, 1));
  assert.deepEqual(store.editorIntents(), []);
  assert.deepEqual(store.applyEditor(validateChange(local), () => marker), expectedReceipt(local, 2));
  assert.deepEqual(store.applyReplica(validateChange(note), allow), expectedReceipt(note, 3));
  assert.deepEqual(store.editorIntents(), intents);
  assert.deepEqual(applyChange(app, edit).receipt, expectedReceipt(edit, 4));

  const before = store.snapshot();
  assert.equal(before.records.length, 3);
  for (const [change, slot] of [[task, 1], [note, 3], [edit, 4]]) {
    const { base, ...record } = change;
    const { digest, revision } = expectedReceipt(change, slot);
    assert.deepEqual(before.records.find(row => row.id === change.id), { ...record, slot, digest, revision });
  }
  checkReplay(app, before);
  assert.equal(store.compact().checkpoint, 3);
  const compacted = store.snapshot();
  assert.deepEqual(compacted, { ...before, checkpoint: 3, bytes: compacted.bytes });
  checkReplay(openDataStore(app.root), compacted);

  // Nothing has been written since `compacted` was taken: it is the pinned state.
  const { slots, bytes: storedBytes } = compacted;
  const saved = backup(store, archive,
    { window: WINDOW, sourceState: { slots, bytes: storedBytes } });
  assert.equal(saved.verified, true);
  assert.equal(saved.slots, 4);
  assert.equal(saved.bytes, compacted.bytes);
  assert.deepEqual(readdirSync(archive).sort(), ['change-4', 'checkpoint-3', 'manifest']);
  for (const name of ['checkpoint-3', 'change-4']) {
    assert.deepEqual(readdirSync(join(archive, name)), ['entry']);
    const bytes = readFileSync(join(archive, name, 'entry'));
    assert.deepEqual(bytes, readFileSync(join(store.dir, name, 'entry')));
    assert.equal(bytes.includes(canary), false);
  }
  const manifest = readFileSync(join(archive, 'manifest'), 'utf8');
  assert.equal(manifest.includes(canary), false);
  assert.deepEqual(Object.keys(JSON.parse(manifest)).sort(),
    ['bytes', 'checkpoint', 'digest', 'digests', 'schemaVersion', 'slots']);

  const dest = join(target, 'store');
  const restored = restore(archive, dest, { window: WINDOW });
  // A receipt names its two sides and never says where they are. The binding is
  // what ties this answer to the archive's manifest and to the folder at `dest`.
  const { dev, ino } = lstatSync(dest, { bigint: true });
  assert.deepEqual(restored, {
    ...saved,
    source: 'restore source',
    dest: 'restore destination',
    examined: {
      source: 'source_against_its_own_manifest',
      destination: 'destination_against_the_manifest_written_with_it',
    },
    binding: createHash('sha256')
      .update(JSON.stringify([JSON.parse(manifest).digest, String(dev), String(ino)])).digest('hex'),
    confirmation: 'G06',
  });
  assert.equal(JSON.stringify([saved, restored]).includes(root), false, 'a receipt carries a path');
  const reopened = openDataStore(target);
  assert.notEqual(reopened.storeId, app.storeId);
  assert.deepEqual(readdirSync(target), ['store']);
  assert.equal(reopened.editor, undefined);
  assert.equal(prepareReplicaImport(reopened, {}), undefined);
  assert.equal(await editorService(reopened, undefined), undefined);
  checkReplay(reopened, compacted);
  assert.deepEqual(openDataStore(target).store.snapshot(), compacted);
});
