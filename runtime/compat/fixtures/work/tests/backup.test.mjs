/**
 * Synthetic offline tests for modules/recovery/backup.mjs. Node >=18 test
 * runner, core modules only, no network and no real queue data: every store in
 * this file is built from literal changes inside a fresh mkdtemp directory.
 *
 *   node --test tests/backup.test.mjs
 *
 * The store under test is resolved relative to this file (`../modules/tasks/
 * store.mjs`). When the pair is run from a staging directory rather than from
 * the service tree, point AIGENTRY_STORE_URL at the store module, e.g.
 *   AIGENTRY_STORE_URL=file:///.../service/modules/tasks/store.mjs node --test tests/backup.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { backup, restore } from '../modules/recovery/backup.mjs';

const { openStore } = await import(
  process.env.AIGENTRY_STORE_URL ?? new URL('../modules/tasks/store.mjs', import.meta.url).href);

/** A fresh owner-only scratch root; each test gets its own and cleans it up. */
function scratch(t) {
  const base = fs.mkdtempSync(join(fs.realpathSync.native(tmpdir()), 'backup-test-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return path => join(base, path);
}

const change = (changeId, id, base, body) =>
  ({ changeId, source: 'current', kind: 'task', id, base, body });

/** A store with three applied slots across two records and one note. */
function seedStore(path) {
  const store = openStore(path);
  store.apply(change('c1', '1369', 0, { title: 'backup', state: 'open' }));
  store.apply(change('c2', '1369', 1, { title: 'backup', state: 'done' }));
  store.apply({ ...change('c3', 'syc-05-poc', 0, { note: 'seeded' }), kind: 'note' });
  return store;
}

const modeOf = path => fs.lstatSync(path).mode & 0o7777;

test('backup then restore reproduces the snapshot exactly', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  const before = store.snapshot();

  const receipt = backup(store, at('backup'));
  assert.equal(receipt.slots, 3);
  assert.equal(receipt.verified, true);
  assert.match(receipt.digest, /^[a-f0-9]{64}$/);

  const restored = restore(at('backup'), at('restored'));
  assert.equal(restored.slots, 3);
  assert.deepEqual(openStore(at('restored')).snapshot(), before);
});

test('backup accepts a directory path and locks permissions down', t => {
  const at = scratch(t);
  seedStore(at('store'));

  backup(at('store'), at('backup'));
  assert.equal(modeOf(at('backup')), 0o700);
  assert.equal(modeOf(at('backup/change-1')), 0o700);
  assert.equal(modeOf(at('backup/change-1/entry')), 0o600);
  assert.equal(modeOf(at('backup/manifest')), 0o600);

  restore(at('backup'), at('restored'));
  assert.equal(modeOf(at('restored')), 0o700);
  assert.equal(modeOf(at('restored/change-3/entry')), 0o600);
  // A restored store is a plain store: the manifest is backup-only metadata.
  assert.equal(fs.existsSync(at('restored/manifest')), false);
});

test('conflict slots survive the round trip', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  const conflict = store.apply(change('c4', '1369', 0, { title: 'stale', state: 'open' }));
  assert.equal(conflict.status, 'conflict');

  backup(store, at('backup'));
  restore(at('backup'), at('restored'));
  const snapshot = openStore(at('restored')).snapshot();
  assert.equal(snapshot.slots, 4);
  assert.equal(snapshot.conflicts.length, 1);
  assert.equal(snapshot.conflicts[0].changeId, 'c4');
  assert.deepEqual(snapshot, store.snapshot());

  // The restored store is writable and continues the same history.
  const next = openStore(at('restored')).apply(change('c5', '1369', 2, { title: 'next', state: 'open' }));
  assert.equal(next.status, 'applied');
  assert.equal(next.slot, 5);
});

test('transient staging directories are never copied', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  fs.mkdirSync(at('store/.stage-abandoned'), { mode: 0o700 });
  fs.writeFileSync(at('store/.stage-abandoned/entry'), 'partial', { mode: 0o600 });

  const receipt = backup(store, at('backup'));
  assert.equal(receipt.slots, 3);
  assert.deepEqual(fs.readdirSync(at('backup')).sort(),
    ['change-1', 'change-2', 'change-3', 'manifest']);
});

test('restore refuses a corrupted entry', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  backup(store, at('backup'));

  const path = at('backup/change-2/entry');
  const bytes = fs.readFileSync(path, 'utf8');
  fs.writeFileSync(path, bytes.slice(0, 64) + bytes.slice(64).replace('done', 'gone'), { mode: 0o600 });

  assert.throws(() => restore(at('backup'), at('restored')), /failed its digest check/);
  assert.equal(fs.existsSync(at('restored')), false);
});

test('restore refuses a truncated backup', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  backup(store, at('backup'));
  fs.rmSync(at('backup/change-3'), { recursive: true });

  assert.throws(() => restore(at('backup'), at('restored')), /manifest slot count does not match/);
  assert.equal(fs.existsSync(at('restored')), false);
});

test('restore refuses a backup whose manifest was rewritten', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  backup(store, at('backup'));

  const manifest = JSON.parse(fs.readFileSync(at('backup/manifest'), 'utf8'));
  manifest.digests[0] = 'f'.repeat(64);
  fs.writeFileSync(at('backup/manifest'), JSON.stringify(manifest), { mode: 0o600 });

  assert.throws(() => restore(at('backup'), at('restored')), /manifest digests do not match/);
});

test('backup refuses a non-dense slot sequence', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  fs.rmSync(at('store/change-2'), { recursive: true });

  assert.throws(() => backup(store, at('backup')), /missing or non-dense change slot/);
  assert.equal(fs.existsSync(at('backup')), false);
});

test('backup refuses a nonempty destination and never overwrites it', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  fs.mkdirSync(at('dest'), { mode: 0o700 });
  fs.writeFileSync(at('dest/keep.txt'), 'existing data', { mode: 0o600 });

  assert.throws(() => backup(store, at('dest')), /is not empty, refusing to overwrite/);
  assert.equal(fs.readFileSync(at('dest/keep.txt'), 'utf8'), 'existing data');
  assert.deepEqual(fs.readdirSync(at('dest')), ['keep.txt']);
});

test('backup and restore refuse a symlinked destination', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  fs.mkdirSync(at('elsewhere'), { mode: 0o700 });
  fs.symlinkSync(at('elsewhere'), at('link'));

  assert.throws(() => backup(store, at('link')), /must not be a symlink/);
  assert.deepEqual(fs.readdirSync(at('elsewhere')), []);

  backup(store, at('backup'));
  assert.throws(() => restore(at('backup'), at('link')), /must not be a symlink/);
  assert.deepEqual(fs.readdirSync(at('elsewhere')), []);
});

test('backup refuses a symlinked source root', t => {
  const at = scratch(t);
  seedStore(at('store'));
  fs.symlinkSync(at('store'), at('store-link'));

  assert.throws(() => backup(at('store-link'), at('backup')), /must not be a symlink/);
  assert.equal(fs.existsSync(at('backup')), false);
});

test('backup refuses a destination that overlaps the source', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));

  assert.throws(() => backup(store, at('store')), /must not overlap the source/);
  assert.throws(() => backup(store, at('store/inner')), /must not overlap the source/);
  assert.deepEqual(fs.readdirSync(at('store')).sort(), ['change-1', 'change-2', 'change-3']);
});

test('backup refuses a world-readable source directory', t => {
  const at = scratch(t);
  seedStore(at('store'));
  fs.chmodSync(at('store'), 0o755);

  assert.throws(() => backup(at('store'), at('backup')), /unsafe permissions/);
  fs.chmodSync(at('store'), 0o700);
});

test('restore refuses a backup with no manifest', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  backup(store, at('backup'));
  fs.rmSync(at('backup/manifest'));

  assert.throws(() => restore(at('backup'), at('restored')), { code: 'ENOENT' });
  assert.equal(fs.existsSync(at('restored')), false);
});

test('an empty store backs up and restores as an empty store', t => {
  const at = scratch(t);
  const store = openStore(at('store'));

  const receipt = backup(store, at('backup'));
  assert.equal(receipt.slots, 0);
  restore(at('backup'), at('restored'));
  assert.deepEqual(openStore(at('restored')).snapshot(), store.snapshot());
});
