// Acceptance — G02 backup / G03 restore and the operation-state contract.
//
// Real stores, real module functions, private owner-only roots created by this
// file under its own scratch. No real store, no user home, no active store, no
// network, no activation, no automatic resume or retry. All data is synthetic.
//
// Order, as dispatched: (1) CH characterizes what the existing
// `modules/recovery/backup.mjs` does today — those cases are never Red; (2) the
// Red cases below them are written against that same existing module and fail
// on their own behaviour, not on a missing import; (3) the Green cases exercise
// the new adapter.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { digestFile } from '../adapter/runtime.mjs';
import { backupStore, restoreStore } from '../adapter/backup.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODULES = path.join(HERE, '..', '..', 'modules');
const { backup, restore } = await import(path.join(MODULES, 'recovery', 'backup.mjs'));
const { openStore } = await import(path.join(MODULES, 'tasks', 'store.mjs'));

const BIN = process.env.AIGENTRY_RUNTIME_BIN;
assert.ok(BIN, 'AIGENTRY_RUNTIME_BIN must be set to the privately built engine');
assert.ok(path.isAbsolute(BIN), 'AIGENTRY_RUNTIME_BIN must be an absolute path');
const ARTIFACT = Object.freeze({
  path: BIN, platform: process.platform, arch: process.arch, sha256: await digestFile(BIN)
});

/** This file's own scratch: owner-only, real path, never a shared temp name. */
const SCRATCH = fs.mkdtempSync(
  path.join(fs.realpathSync.native(process.env.TMPDIR ?? '/tmp'), 'g23-')
);

let counter = 0;
/** A fresh private directory name under the scratch. Not created. */
const spot = (label) => path.join(SCRATCH, `${label}-${counter++}`);

const change = (over = {}) => ({
  changeId: 'c1', source: 'current', kind: 'task', id: 't1', base: 0,
  body: { title: 'one' }, ...over
});

/** A dense v1 store: `count` applied changes, no checkpoint. */
function denseStore(count = 3) {
  const directory = spot('dense');
  const store = openStore(directory);
  for (let n = 1; n <= count; n++) {
    store.apply(change({ changeId: `c${n}`, id: `t${n}`, base: 0 }));
  }
  return directory;
}

/** A checkpoint v2 store: compacted, so a checkpoint plus a trailing slot. */
function checkpointStore(count = 4) {
  const directory = denseStore(count);
  const store = openStore(directory, { openMode: 'existing' });
  store.compact();
  store.recover();
  return directory;
}

/** An empty store: created, never written to. */
function emptyStore() {
  const directory = spot('empty');
  openStore(directory);
  return directory;
}

/** Every file under a directory, by relative name, with its bytes. */
function tree(root) {
  const out = [];
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort(
      (a, b) => (a.name < b.name ? -1 : 1)
    )) {
      const full = path.join(dir, entry.name);
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, name);
      else out.push([name, fs.readFileSync(full, 'utf8')]);
    }
  };
  if (fs.existsSync(root)) walk(root, '');
  return out;
}

const refusal = async (run) => {
  try {
    return { ok: await run() };
  } catch (error) {
    return { error };
  }
};

// ── CH — what the existing module does today (characterization) ──────────

test('CH1 a dense v1 store backs up to a v1 manifest over ordered digests', () => {
  const source = denseStore(3);
  const dest = spot('ch1');
  const result = backup(source, dest);

  assert.equal(result.verified, true);
  assert.equal(result.slots, 3);
  const manifest = JSON.parse(fs.readFileSync(path.join(dest, 'manifest'), 'utf8'));
  assert.deepEqual(Object.keys(manifest).sort(),
    ['bytes', 'digest', 'digests', 'schemaVersion', 'slots']);
  assert.equal(manifest.schemaVersion, 1, 'no checkpoint means version 1');
  assert.equal(manifest.slots, 3);
  assert.equal(manifest.digests.length, 3, 'one digest per copied slot, in order');
  assert.equal(manifest.bytes, result.bytes);
  // v1 composition: [1, slots, digests] — bytes is recorded but not digested.
  assert.equal(manifest.digest,
    createHash('sha256').update(JSON.stringify([1, manifest.slots, manifest.digests]))
      .digest('hex'));
  // The copy is byte-identical slot for slot.
  const strip = (entries) => entries.filter(([name]) => name !== 'manifest');
  assert.deepEqual(strip(tree(dest)), tree(source));
});

test('CH2 a compacted store backs up to v2 over the checkpoint and its tail', () => {
  const source = checkpointStore(4);
  const names = fs.readdirSync(source).sort();
  assert.ok(names.some((n) => n.startsWith('checkpoint-')), 'the fixture is compacted');

  const dest = spot('ch2');
  const result = backup(source, dest);
  const manifest = JSON.parse(fs.readFileSync(path.join(dest, 'manifest'), 'utf8'));

  assert.equal(manifest.schemaVersion, 2, 'a checkpoint means version 2');
  assert.deepEqual(Object.keys(manifest).sort(),
    ['bytes', 'checkpoint', 'digest', 'digests', 'schemaVersion', 'slots']);
  assert.ok(manifest.checkpoint > 0 && manifest.slots > manifest.checkpoint,
    'compaction always leaves the newest change outside the checkpoint');
  // v2 composition differs from v1: bytes and checkpoint are digested too.
  assert.equal(manifest.digest, createHash('sha256').update(JSON.stringify(
    [2, manifest.slots, manifest.bytes, manifest.checkpoint, manifest.digests]
  )).digest('hex'));
  assert.equal(manifest.digests.length, manifest.slots - manifest.checkpoint + 1,
    'the checkpoint plus every trailing slot, and nothing reclaimed');
  assert.equal(result.digest, manifest.digest);

  // Reclaim leftovers: the retired slots are gone from the source and are
  // never copied, so the backup holds only the live prefix.
  const copied = tree(dest).filter(([name]) => name !== 'manifest').map(([name]) => name);
  assert.deepEqual(copied, tree(source).map(([name]) => name));
});

test('CH3 an empty store and what a restore target carries', async () => {
  const empty = emptyStore();
  const outcome = await refusal(() => backup(empty, spot('ch3')));
  // Pinned as observed, whichever way it goes — this is characterization.
  if (outcome.error) {
    assert.match(String(outcome.error.message), /\S/);
  } else {
    const manifest = JSON.parse(fs.readFileSync(path.join(outcome.ok.dest, 'manifest'), 'utf8'));
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.slots, 0);
    assert.deepEqual(manifest.digests, []);
    assert.equal(manifest.bytes, 0);
  }

  // A restore target carries no manifest: the manifest belongs to the backup.
  const source = denseStore(2);
  const kept = backup(source, spot('ch3-backup')).dest;
  const target = spot('ch3-restored');
  const result = restore(kept, target);
  assert.equal(result.verified, true);
  assert.ok(fs.existsSync(path.join(kept, 'manifest')), 'the backup keeps its manifest');
  assert.ok(!fs.existsSync(path.join(target, 'manifest')),
    'a restored store must not carry the backup manifest');
  assert.deepEqual(tree(target), tree(source), 'the restored store is the original, byte for byte');
});

// ── Red — the operation-state contract the base does not have ────────────
//
// Each of these runs against the same existing module the CH cases pinned, so
// none of them fails on a missing import. What they ask for is an *answer*:
// a typed outcome that says verified, refused, cancelled-before-publish or
// confirmation-needed, instead of a thrown string or a silent completion.

// The seam the Red cases were measured through. For the Red run it resolved
// to the existing `backup`/`restore`; it now resolves to the adapter, which is
// what supplies the state contract. The Red log records the old behaviour.
// A fresh request unless a case says otherwise: the intent is explicit in the
// API and these helpers make the default visible rather than silent.
const asBackup = (source, destination, over = {}) =>
  backupStore({ source, destination, artifact: ARTIFACT, intent: 'fresh', ...over });
const asRestore = (source, destination, over = {}) =>
  restoreStore({ source, destination, artifact: ARTIFACT, intent: 'fresh', ...over });
const confirmBackup = (source, destination) =>
  backupStore({ source, destination, artifact: ARTIFACT, intent: 'recovery-confirmation' });
const confirmRestore = (source, destination) =>
  restoreStore({ source, destination, artifact: ARTIFACT, intent: 'recovery-confirmation' });
const operation = () => asBackup;

test('G02-X a refused backup answers, and leaves both sides byte-identical', async () => {
  // A destination that already holds data, and separately a source whose
  // bytes do not match their digest. Neither may produce a verified result.
  const source = denseStore(2);
  const occupied = spot('x-occupied');
  fs.mkdirSync(occupied, { mode: 0o700 });
  fs.writeFileSync(path.join(occupied, 'keep.txt'), 'pre-existing data\n', { mode: 0o600 });

  const before = { source: tree(source), dest: tree(occupied) };
  const outcome = await refusal(() => operation()(source, occupied));

  assert.deepEqual(tree(source), before.source, 'the source was modified');
  assert.deepEqual(tree(occupied), before.dest, 'the data-bearing destination was touched');
  assert.ok(outcome.ok, `a refusal must be an answer, not a throw: ${outcome.error?.message}`);
  assert.equal(outcome.ok.state, 'refused');
  assert.equal(outcome.ok.verified, false, 'a refusal is never a verified result');
  assert.ok(outcome.ok.reason, 'a refusal names why');

  // An unverifiable source: one slot's bytes no longer match its digest.
  const damaged = denseStore(2);
  const slot = path.join(damaged, 'change-2', 'entry');
  const raw = fs.readFileSync(slot, 'utf8');
  fs.writeFileSync(slot, `${raw.slice(0, 64)}${raw.slice(64).replace('one', 'two')}`);
  const snapshot = tree(damaged);
  const second = await refusal(() => operation()(damaged, spot('x-dest')));
  assert.deepEqual(tree(damaged), snapshot, 'an unverifiable source was modified');
  assert.ok(second.ok, `an unverifiable source must answer: ${second.error?.message}`);
  assert.equal(second.ok.verified, false);
});

test('G02-R a stop before publish is not a backup, and a stop after it is verified', async () => {
  const source = denseStore(2);
  const dest = spot('r-cancelled');
  const control = new AbortController();
  control.abort(new Error('caller stopped'));

  const stopped = await refusal(() => operation()(source, dest, { signal: control.signal }));
  assert.ok(!fs.existsSync(dest), 'a cancelled backup published a destination');
  assert.ok(stopped.ok, `a stop must answer: ${stopped.error?.message}`);
  assert.equal(stopped.ok.state, 'cancelled', 'a stop before publish is not a complete backup');
  assert.equal(stopped.ok.verified, false);

  // A stop *after* publish, before the answer was recorded: the published
  // target is the only evidence, and the question is decided by verifying it
  // — never by copying over it again. CHANGED in G23b: this is an explicit
  // recovery-confirmation request. Asking it as a *fresh* one is now refused
  // on the occupied destination alone, which is asserted here too.
  const published = spot('r-published');
  await asBackup(source, published);
  const after = tree(published);

  const asFresh = await refusal(() => asBackup(source, published));
  assert.equal(asFresh.ok.state, 'refused', 'a fresh request is never a confirmation');
  assert.equal(asFresh.ok.reason, 'destination_not_empty');

  const again = await refusal(() => confirmBackup(source, published));
  assert.ok(again.ok, `an interrupted answer must be decidable: ${again.error?.message}`);
  assert.equal(again.ok.state, 'completed',
    'a target verified equal to the source now answers completed');
  assert.deepEqual(tree(published), after, 'deciding the answer re-copied the backup');
});

test('G03-X a backup missing its last slot is refused although it replays', async () => {
  const source = denseStore(3);
  const kept = backup(source, spot('g3x-backup')).dest;

  // Remove only the newest slot. The manifest is left exactly as it was, so
  // the copy still replays as a store — it is simply not the backup the
  // manifest describes.
  const last = path.join(kept, 'change-3');
  fs.rmSync(last, { recursive: true });
  assert.ok(fs.existsSync(path.join(kept, 'manifest')), 'the manifest is intact');
  assert.doesNotThrow(() => openStore(kept, { openMode: 'existing' }).snapshot(),
    'the damaged backup still replays, which is exactly why it must be refused');

  const target = spot('g3x-target');
  const outcome = await refusal(() => asRestore(kept, target));
  assert.ok(!fs.existsSync(target), 'a refused restore published a target');
  assert.ok(outcome.ok, `a refusal must be an answer: ${outcome.error?.message}`);
  assert.equal(outcome.ok.state, 'refused');
  assert.equal(outcome.ok.verified, false);
  assert.ok(outcome.ok.reason, 'a refusal names why');
});

test('G03-R a restore published without an answer is decided by comparison', async () => {
  const source = denseStore(2);
  const kept = backup(source, spot('g3r-backup')).dest;
  const target = spot('g3r-target');
  restore(kept, target);
  const published = tree(target);

  // The answer never arrived. Asking again must compare the source and the
  // target and decide — not copy again, and not activate anything.
  // CHANGED in G23b: deciding an interrupted restore is an explicit
  // recovery-confirmation request; the same call as a fresh one is refused.
  const again = await refusal(() => confirmRestore(kept, target));
  assert.ok(again.ok, `an interrupted restore must be decidable: ${again.error?.message}`);
  assert.ok(['completed', 'confirmation-needed'].includes(again.ok.state),
    `expected a decision, got ${again.ok.state}`);
  assert.deepEqual(tree(target), published, 'deciding the answer re-copied the restore');
  assert.equal(again.ok.activated, undefined, 'a restore never activates anything');

  // And when the target does not match, the answer is a question, never a
  // silent overwrite.
  fs.writeFileSync(path.join(target, 'change-1', 'entry'), 'tampered\n');
  const divergent = tree(target);
  const asked = await refusal(() => confirmRestore(kept, target));
  assert.ok(asked.ok, `a divergent target must answer: ${asked.error?.message}`);
  assert.equal(asked.ok.state, 'confirmation-needed');
  assert.deepEqual(tree(target), divergent, 'a divergent target was overwritten');
});

// ── N and B ──────────────────────────────────────────────────────────────

test('G02-N a backup of a dense and of a compacted store is verified', async () => {
  for (const make of [denseStore, checkpointStore]) {
    const source = make(3);
    const before = tree(source);
    const result = await asBackup(source, spot('n-backup'));

    assert.equal(result.state, 'verified');
    assert.equal(result.verified, true);
    assert.match(result.digest, /^[0-9a-f]{64}$/, 'the verified digest comes back');
    assert.deepEqual(tree(source), before, 'a backup never changes its source');
    // No path, in any field, ever.
    const text = JSON.stringify(result);
    for (const leak of [source, 'Users', '/']) {
      assert.ok(!text.includes(leak), `the result leaked ${leak}: ${text}`);
    }
  }
});

test('G03-N a restore of a verified backup is verified and matches the original', async () => {
  const source = denseStore(3);
  const kept = backup(source, spot('n-kept')).dest;
  const target = spot('n-restored');
  const result = await asRestore(kept, target);

  assert.equal(result.state, 'verified');
  assert.deepEqual(tree(target), tree(source), 'the restored store is the original');
  assert.ok(!JSON.stringify(result).includes('/'), 'no path in a restore result');
});

test('B a missing source and a malformed call are refused without touching anything', async () => {
  const absent = spot('b-absent');
  const outcome = await asBackup(absent, spot('b-dest'));
  assert.equal(outcome.state, 'refused');
  assert.equal(outcome.reason, 'source_unverifiable');
  assert.ok(!fs.existsSync(absent), 'a refused backup created its source');

  // The option set is closed, and the required arguments are required.
  for (const bad of [
    { source: 1 }, { destination: '' }, { artifact: undefined }, { transport: () => ({}) },
    { state: 'verified' }, { verified: true }
  ]) {
    const source = denseStore(1);
    const failed = await refusal(() => asBackup(source, spot('b-opt'), bad));
    assert.ok(failed.error, `${Object.keys(bad)[0]} was accepted`);
    assert.equal(failed.error.code, 'invalid_argument');
  }
});

test('B neither route ever activates, resumes or retries on its own', async () => {
  const source = denseStore(2);
  const kept = backup(source, spot('b-kept')).dest;
  const target = spot('b-target');
  const first = await asRestore(kept, target);
  assert.equal(first.state, 'verified');

  // Ask three times. The answer is stable and nothing moves.
  const settled = tree(target);
  for (let n = 0; n < 3; n++) {
    const again = await confirmRestore(kept, target);
    assert.equal(again.state, 'completed', 'a settled restore stays settled');
    assert.equal(again.verified, true);
    assert.deepEqual(tree(target), settled, 'asking again moved bytes');
  }
});

// ── G23b Red — the blocker and two fixes, on the unchanged g23 surface ────

test('B1 a request that did nothing never answers completed', async () => {
  // A destination independently populated with a byte-identical store, built
  // elsewhere: nothing this request could have copied is missing, and nothing
  // this request did put it there.
  const source = denseStore(2);
  const elsewhere = denseStore(2);
  const dest = spot('b1-dest');
  fs.cpSync(elsewhere, dest, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
  const before = tree(dest);
  assert.deepEqual(before, tree(source), 'the fixture is byte-identical by construction');

  const outcome = await asBackup(source, dest);

  assert.equal(outcome.state, 'refused', 'a fresh backup destination must be fresh');
  assert.equal(outcome.reason, 'destination_not_empty');
  assert.equal(outcome.verified, false);
  assert.equal(outcome.digest, undefined, 'nothing was copied, so nothing is attested');
  assert.deepEqual(tree(dest), before, 'the destination was touched');
});

test('Fix 1 a destination that cannot be written is not blamed on the source', async () => {
  const source = denseStore(2);
  const before = tree(source);
  // A parent directory the process may read but not write: the module can
  // neither stage nor publish, and the source is blameless.
  const locked = spot('fix1-locked');
  fs.mkdirSync(locked, { mode: 0o500 });
  try {
    const outcome = await asBackup(source, path.join(locked, 'dest'));
    assert.notEqual(outcome.reason, 'source_unverifiable',
      'a destination failure was reported as a source problem');
    assert.equal(outcome.state, 'refused');
    assert.equal(outcome.reason, 'destination_unusable');
    assert.deepEqual(tree(source), before, 'the source was modified');
    assert.ok(!fs.existsSync(path.join(locked, 'dest')), 'nothing was published');
  } finally {
    fs.chmodSync(locked, 0o700);
  }
});

test('Fix 2 a stop after the request was admitted is not a normal finish', async () => {
  const source = denseStore(2);
  const dest = spot('fix2-dest');
  const control = new AbortController();
  // The copy is synchronous, so this abort lands *after* the publish and
  // before the answer — exactly the window the old code could not express.
  const pending = asBackup(source, dest, { signal: control.signal });
  control.abort(new Error('caller stopped'));
  const outcome = await refusal(() => pending);

  assert.ok(outcome.ok, `a stop must answer: ${outcome.error?.message}`);
  assert.notEqual(outcome.ok.state, 'verified',
    'a stop after publish was reported as a normal finish');
  assert.notEqual(outcome.ok.state, 'cancelled',
    'something was published, so this is not a cancellation');
  assert.equal(outcome.ok.state, 'confirmation-needed');
  assert.equal(outcome.ok.verified, false);
});

// ------- Sweep1 backup.rs:434 — all four adverse facts, every call ---------

/**
 * An engine that records every payload it is asked about and answers
 * `verified` to all of them. It exists to read what this adapter *sends*, not
 * to decide anything: the deciding is checked against the real engine by every
 * other case in this file.
 */
async function recordingEngine() {
  const root = spot('recorder');
  fs.mkdirSync(root, { mode: 0o700 });
  const log = path.join(root, 'payloads.jsonl');
  const script = path.join(root, 'recorder.mjs');
  fs.writeFileSync(script, [
    // The absolute interpreter, not `/usr/bin/env node`: the child is spawned
    // with a scrubbed environment, so `env` cannot resolve `node` on PATH and
    // the engine would never answer at all.
    `#!${process.execPath}`,
    "import fs from 'node:fs';",
    "let buffer = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => {",
    '  buffer += chunk;',
    "  let index = buffer.indexOf('\\n');",
    '  while (index >= 0) {',
    '    const line = buffer.slice(0, index);',
    '    buffer = buffer.slice(index + 1);',
    '    if (line.trim()) {',
    '      const request = JSON.parse(line);',
    `      fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(request.payload) + '\\n');`,
    "      process.stdout.write(JSON.stringify({ version: 1, id: request.id,",
    "        result: { state: 'verified', verified: true, digest: 'f'.repeat(64) } }) + '\\n');",
    '    }',
    "    index = buffer.indexOf('\\n');",
    '  }',
    '});',
    "process.stdin.on('end', () => process.exit(0));",
  ].join('\n'), { mode: 0o700 });
  return {
    artifact: Object.freeze({
      path: script, platform: process.platform, arch: process.arch,
      sha256: await digestFile(script),
    }),
    where: () => log,
    payloads: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '')
      .split('\n').filter(Boolean).map((line) => JSON.parse(line)),
  };
}

test('Sweep1 every payload this adapter sends states all four adverse facts', async () => {
  const recorder = await recordingEngine();
  const source = denseStore(2);

  // Several different paths through the adapter: a plain backup, one whose
  // destination is occupied, one whose destination cannot be written, a
  // recovery confirmation, and a restore. Each reaches `ask` by its own route.
  const occupied = spot('occupied');
  fs.mkdirSync(occupied, { mode: 0o700 });
  fs.writeFileSync(path.join(occupied, 'in-the-way'), 'x', { mode: 0o600 });
  const unwritable = path.join(spot('no-such-parent'), 'dest');
  const copy = spot('copy');

  for (const destination of [copy, occupied, unwritable]) {
    await asBackup(source, destination, { artifact: recorder.artifact })
      .catch(() => undefined);
  }
  await backupStore({
    source, destination: copy, artifact: recorder.artifact,
    intent: 'recovery-confirmation',
  }).catch(() => undefined);
  await asRestore(copy, spot('back'), { artifact: recorder.artifact })
    .catch(() => undefined);

  const payloads = recorder.payloads();
  assert.ok(payloads.length >= 4,
    `expected several calls, saw ${payloads.length} (log at ${recorder.where()})`);
  for (const [index, payload] of payloads.entries()) {
    for (const key of ['stoppedBeforePublish', 'stoppedAfterPublish',
      'destinationUnusable', 'destinationOccupied']) {
      assert.equal(typeof payload[key], 'boolean',
        `payload ${index} left ${key} unstated: ${JSON.stringify(payload)}`);
    }
  }
});
