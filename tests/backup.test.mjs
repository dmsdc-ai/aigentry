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
 *
 * The cases for the backup and restore commands start `../bin/aigentry.js` as a child
 * process, so they need the whole service tree.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { backup, restore } from '../modules/recovery/backup.mjs';

const { openStore } = await import(
  process.env.AIGENTRY_STORE_URL ?? new URL('../modules/tasks/store.mjs', import.meta.url).href);

// Each case builds its own store in a private folder and is its only writer, so
// it holds the offline window. It takes the pinned state itself, from a snapshot
// made when writing stopped.
const WINDOW = 'test:backup';
const pinned = ({ slots, bytes }) => ({ window: WINDOW, sourceState: { slots, bytes } });

// A copy can return without being verified, so one that must succeed says so.
function verified(receipt) {
  assert.equal(receipt.verified, true, receipt.reason ?? '');
  return receipt;
}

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

  const receipt = backup(store, at('backup'), pinned(before));
  assert.equal(receipt.slots, 3);
  assert.equal(receipt.verified, true);
  assert.match(receipt.digest, /^[a-f0-9]{64}$/);

  const restored = verified(restore(at('backup'), at('restored'), { window: WINDOW }));
  assert.equal(restored.slots, 3);
  assert.deepEqual(openStore(at('restored')).snapshot(), before);
});

test('backup accepts a directory path and locks permissions down', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));

  verified(backup(at('store'), at('backup'), pinned(store.snapshot())));
  assert.equal(modeOf(at('backup')), 0o700);
  assert.equal(modeOf(at('backup/change-1')), 0o700);
  assert.equal(modeOf(at('backup/change-1/entry')), 0o600);
  assert.equal(modeOf(at('backup/manifest')), 0o600);

  verified(restore(at('backup'), at('restored'), { window: WINDOW }));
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

  verified(backup(store, at('backup'), pinned(store.snapshot())));
  verified(restore(at('backup'), at('restored'), { window: WINDOW }));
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
  const held = pinned(store.snapshot());
  fs.mkdirSync(at('store/.stage-abandoned'), { mode: 0o700 });
  fs.writeFileSync(at('store/.stage-abandoned/entry'), 'partial', { mode: 0o600 });

  const receipt = verified(backup(store, at('backup'), held));
  assert.equal(receipt.slots, 3);
  assert.deepEqual(fs.readdirSync(at('backup')).sort(),
    ['change-1', 'change-2', 'change-3', 'manifest']);
});

test('restore refuses a corrupted entry', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  verified(backup(store, at('backup'), pinned(store.snapshot())));

  const path = at('backup/change-2/entry');
  const bytes = fs.readFileSync(path, 'utf8');
  fs.writeFileSync(path, bytes.slice(0, 64) + bytes.slice(64).replace('done', 'gone'), { mode: 0o600 });

  assert.throws(() => restore(at('backup'), at('restored'), { window: WINDOW }), /failed its digest check/);
  assert.equal(fs.existsSync(at('restored')), false);
});

test('restore refuses a truncated backup', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  verified(backup(store, at('backup'), pinned(store.snapshot())));
  fs.rmSync(at('backup/change-3'), { recursive: true });

  assert.throws(() => restore(at('backup'), at('restored'), { window: WINDOW }), /manifest slot count does not match/);
  assert.equal(fs.existsSync(at('restored')), false);
});

test('restore refuses a backup whose manifest was rewritten', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  verified(backup(store, at('backup'), pinned(store.snapshot())));

  const manifest = JSON.parse(fs.readFileSync(at('backup/manifest'), 'utf8'));
  manifest.digests[0] = 'f'.repeat(64);
  fs.writeFileSync(at('backup/manifest'), JSON.stringify(manifest), { mode: 0o600 });

  assert.throws(() => restore(at('backup'), at('restored'), { window: WINDOW }), /manifest digests do not match/);
});

test('backup refuses a non-dense slot sequence', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  const held = pinned(store.snapshot());
  fs.rmSync(at('store/change-2'), { recursive: true });

  assert.throws(() => backup(store, at('backup'), held), /missing or non-dense change slot/);
  assert.equal(fs.existsSync(at('backup')), false);
});

test('backup refuses a nonempty destination and never overwrites it', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  fs.mkdirSync(at('dest'), { mode: 0o700 });
  fs.writeFileSync(at('dest/keep.txt'), 'existing data', { mode: 0o600 });

  assert.throws(() => backup(store, at('dest'), pinned(store.snapshot())), /is not empty, refusing to overwrite/);
  assert.equal(fs.readFileSync(at('dest/keep.txt'), 'utf8'), 'existing data');
  assert.deepEqual(fs.readdirSync(at('dest')), ['keep.txt']);
});

test('backup and restore refuse a symlinked destination', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  const held = pinned(store.snapshot());
  fs.mkdirSync(at('elsewhere'), { mode: 0o700 });
  fs.symlinkSync(at('elsewhere'), at('link'));

  assert.throws(() => backup(store, at('link'), held), /must not be a symlink/);
  assert.deepEqual(fs.readdirSync(at('elsewhere')), []);

  verified(backup(store, at('backup'), held));
  assert.throws(() => restore(at('backup'), at('link'), { window: WINDOW }), /must not be a symlink/);
  assert.deepEqual(fs.readdirSync(at('elsewhere')), []);
});

test('backup refuses a symlinked source root', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  const held = pinned(store.snapshot());
  fs.symlinkSync(at('store'), at('store-link'));

  assert.throws(() => backup(at('store-link'), at('backup'), held), /must not be a symlink/);
  assert.equal(fs.existsSync(at('backup')), false);
});

test('backup refuses a destination that overlaps the source', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  const held = pinned(store.snapshot());

  assert.throws(() => backup(store, at('store'), held), /must not overlap the source/);
  assert.throws(() => backup(store, at('store/inner'), held), /must not overlap the source/);
  assert.deepEqual(fs.readdirSync(at('store')).sort(), ['change-1', 'change-2', 'change-3']);
});

test('backup refuses a world-readable source directory', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  const held = pinned(store.snapshot());
  fs.chmodSync(at('store'), 0o755);

  assert.throws(() => backup(at('store'), at('backup'), held), /unsafe permissions/);
  fs.chmodSync(at('store'), 0o700);
});

test('restore refuses a backup with no manifest', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  verified(backup(store, at('backup'), pinned(store.snapshot())));
  fs.rmSync(at('backup/manifest'));

  assert.throws(() => restore(at('backup'), at('restored'), { window: WINDOW }), { code: 'ENOENT' });
  assert.equal(fs.existsSync(at('restored')), false);
});

test('an empty store backs up and restores as an empty store', t => {
  const at = scratch(t);
  const store = openStore(at('store'));

  const receipt = verified(backup(store, at('backup'), pinned(store.snapshot())));
  assert.equal(receipt.slots, 0);
  verified(restore(at('backup'), at('restored'), { window: WINDOW }));
  assert.deepEqual(openStore(at('restored')).snapshot(), store.snapshot());
});

const CLI = fileURLToPath(new URL('../bin/aigentry.js', import.meta.url));

/** The slots and bytes of a store that was never compacted, counted from its files alone. */
function countsOf(root) {
  const sizes = fs.readdirSync(root).filter(name => name.startsWith('change-'))
    .map(name => fs.statSync(join(root, name, 'entry')).size);
  return { slots: sizes.length, bytes: sizes.reduce((sum, size) => sum + size, 0) };
}

/** `aigentry backup` as an operator runs it, with home, temp and cwd inside the scratch root. */
function backupCommand(at, ...args) {
  fs.mkdirSync(at('operator'), { recursive: true, mode: 0o700 });
  const before = fs.readdirSync(at('.'), { recursive: true }).sort();
  const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, 'backup', ...args], {
    cwd: at('operator'), encoding: 'utf8', timeout: 60_000,
    env: { HOME: at('operator'), TMPDIR: at('operator'), PATH: '' },
  });
  return { status, stdout, stderr, before, after: fs.readdirSync(at('.'), { recursive: true }).sort() };
}

const stated = ({ slots, bytes }) =>
  ['--window', WINDOW, '--source-slots', String(slots), '--source-bytes', String(bytes)];

test('restore command refuses a copy of a store that had already lost a change', t => {
  const at = scratch(t);
  seedStore(at('store'));
  const original = countsOf(at('store'));
  fs.rmSync(at('store/change-3'), { recursive: true });
  backup(at('store'), at('backup'), { window: WINDOW });
  // The short copy agrees with its own manifest, so only the original counts can tell.
  assert.equal(verified(restore(at('backup'), at('control'), { window: WINDOW })).slots, 2);

  const result = backupCommand(at, '--restore', at('backup'), at('restored'), ...stated(original));
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /manifest in SOURCE does not state the --source-slots and --source-bytes given — nothing was copied\n$/);
  assert.deepEqual(result.after, result.before);
});

test('restore command refuses a copy that lost a change after it was taken', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  const original = countsOf(at('store'));
  verified(backup(store, at('backup'), pinned(original)));
  fs.rmSync(at('backup/change-3'), { recursive: true });

  const result = backupCommand(at, '--restore', at('backup'), at('restored'), ...stated(original));
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^  aigentry restore: .* — nothing was published\n$/);
  assert.deepEqual(result.after, result.before);
});

test('restore command publishes an intact copy given the original counts', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  const original = countsOf(at('store'));
  verified(backup(store, at('backup'), pinned(original)));

  const result = backupCommand(at, '--restore', at('backup'), at('restored'), ...stated(original));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '  aigentry restore: modules/recovery/backup.mjs reported restore complete\n');
  const slots = ['change-1', 'change-2', 'change-3'];
  assert.deepEqual(fs.readdirSync(at('restored')).sort(), slots);
  for (const slot of slots) {
    assert.deepEqual(fs.readFileSync(at(`restored/${slot}/entry`)), fs.readFileSync(at(`store/${slot}/entry`)));
  }
  assert.deepEqual(result.after.filter(name => !/^restored(?:\/|$)/.test(name)), result.before);
});

test('restore command asks for the counts of the original store, not of the backup', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  verified(backup(store, at('backup'), pinned(countsOf(at('store')))));

  const asked = backupCommand(at, '--restore', at('backup'), at('restored'), '--window', WINDOW);
  assert.equal(asked.status, 1, asked.stderr);
  assert.match(asked.stderr, /--source-slots, --source-bytes required — nothing was copied/);
  assert.match(asked.stderr, /counts you recorded for the original store\s+when you opened the offline window/);
  assert.match(asked.stderr, /Never copy them from the backup,\s+its manifest or a receipt/);
  assert.doesNotMatch(asked.stderr, /recorded for SOURCE/);
  assert.deepEqual(asked.after, asked.before);

  // For a backup SOURCE is the original store, so its wording stays.
  const other = backupCommand(at, at('store'), at('second'), '--window', WINDOW);
  assert.equal(other.status, 1, other.stderr);
  assert.match(other.stderr, /counts you recorded for SOURCE when it\s+opened/);
  assert.deepEqual(other.after, other.before);
});

const COUNTS_ONLY =
  '  Only slot and byte counts were compared with your record, so a same-size change could go undetected.\n';

/** A command that succeeded: exit 0 and one exact line on each stream. */
function finished({ status, stdout, stderr }, verb) {
  assert.equal(status, 0, stderr);
  assert.equal(stdout, `  aigentry ${verb}: modules/recovery/backup.mjs reported ${verb} complete\n`);
  assert.equal(stderr, COUNTS_ONLY);
}

/** Replace the last change of a seeded store by another one of the same size, through the store itself. */
function swapLastChange(path) {
  const counts = countsOf(path);
  fs.rmSync(join(path, 'change-3'), { recursive: true });
  openStore(path).apply({ ...change('c3', 'item-three', 0, { note: 'edited' }), kind: 'note' });
  assert.deepEqual(countsOf(path), counts);
}

test('backup and restore commands say on success that only counts were compared', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  const recorded = stated(countsOf(at('store')));

  finished(backupCommand(at, at('store'), at('backup'), ...recorded), 'backup');
  finished(backupCommand(at, '--restore', at('backup'), at('restored'), ...recorded), 'restore');
  assert.deepEqual(openStore(at('restored')).snapshot(), store.snapshot());
});

test('known limit: a same-size change after the counts were recorded passes both commands', t => {
  const at = scratch(t);
  seedStore(at('store'));
  const recorded = stated(countsOf(at('store')));
  const counted = fs.readFileSync(at('store/change-3/entry'));
  swapLastChange(at('store'));

  finished(backupCommand(at, at('store'), at('backup'), ...recorded), 'backup');
  finished(backupCommand(at, '--restore', at('backup'), at('restored'), ...recorded), 'restore');
  // Two clean exits, and still not the store that was counted.
  assert.notDeepEqual(fs.readFileSync(at('restored/change-3/entry')), counted);
});

test('restore command refuses a backup entry swapped for a sound one of the same size', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  const original = countsOf(at('store'));
  verified(backup(store, at('backup'), pinned(original)));
  // The entry is valid and the counts still fit, so only the digests in the manifest can tell.
  swapLastChange(at('store'));
  fs.writeFileSync(at('backup/change-3/entry'), fs.readFileSync(at('store/change-3/entry')), { mode: 0o600 });
  assert.deepEqual(countsOf(at('backup')), original);

  const result = backupCommand(at, '--restore', at('backup'), at('restored'), ...stated(original));
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^  aigentry restore: .* — nothing was published\n$/);
  assert.deepEqual(result.after, result.before);
});

test('commands that do not succeed keep their text and exit code', t => {
  const at = scratch(t);
  seedStore(at('store'));
  const { slots, bytes } = countsOf(at('store'));
  fs.mkdirSync(at('taken'), { mode: 0o700 });

  for (const [args, status, text] of [
    [[at('store'), at('copy'), ...stated({ slots, bytes }), '--digest', 'f'.repeat(64)], 2,
      /^  aigentry backup: unknown option --digest\n  Usage: aigentry backup .* --source-bytes N\n$/],
    [[at('store'), at('taken'), ...stated({ slots, bytes })], 1,
      /^  aigentry backup: NEW_DIRECTORY already exists \(it must be a new directory\)\n$/],
    [[at('store'), at('copy'), ...stated({ slots, bytes: bytes + 1 })], 1,
      /^  aigentry backup: .* — nothing was published\n$/],
  ]) {
    const result = backupCommand(at, ...args);
    assert.equal(result.status, status, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, text);
    assert.ok(!result.stderr.includes(COUNTS_ONLY), result.stderr);
    assert.deepEqual(result.after, result.before);
  }
});
