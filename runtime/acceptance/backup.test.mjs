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
const { backup, restore, inspectBackup, inspectStore, readPin } =
  await import(path.join(MODULES, 'recovery', 'backup.mjs'));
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

/** The offline window these cases hold: nothing else writes to a fixture. */
const WINDOW = 'case:backup';

/** What each fixture held when its last write ended, by directory. */
const PINNED = new Map();
function pin(directory) {
  const { slots, bytes } = openStore(directory, { openMode: 'existing' }).snapshot();
  PINNED.set(directory, { slots, bytes });
  return directory;
}

/**
 * The window, and the state pinned while it was held. The state comes from the
 * time the fixture was built, never from the source as it is when copied, so a
 * case that damages a source afterwards is still checked against the original.
 */
const held = (source) => ({
  window: WINDOW,
  ...(PINNED.has(source) ? { sourceState: PINNED.get(source) } : {})
});

/** A dense v1 store: `count` applied changes, no checkpoint. */
function denseStore(count = 3) {
  const directory = spot('dense');
  const store = openStore(directory);
  for (let n = 1; n <= count; n++) {
    store.apply(change({ changeId: `c${n}`, id: `t${n}`, base: 0 }));
  }
  return pin(directory);
}

/** A checkpoint v2 store: compacted, so a checkpoint plus a trailing slot. */
function checkpointStore(count = 4) {
  const directory = denseStore(count);
  const store = openStore(directory, { openMode: 'existing' });
  store.compact();
  store.recover();
  return pin(directory);
}

/** An empty store: created, never written to. */
function emptyStore() {
  const directory = spot('empty');
  openStore(directory);
  return pin(directory);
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

/**
 * Back a store up through the module, and answer where the copy is. The
 * module's receipt names its two sides and never says where they are.
 */
function keepCopy(source, label) {
  const dest = spot(label);
  const receipt = backup(source, dest, held(source));
  assert.equal(receipt.verified, true, receipt.reason ?? '');
  return dest;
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
  const result = backup(source, dest, held(source));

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
  const result = backup(source, dest, held(source));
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
  const dest = spot('ch3');
  const outcome = await refusal(() => backup(empty, dest, held(empty)));
  // Pinned as observed, whichever way it goes — this is characterization.
  if (outcome.error) {
    assert.match(String(outcome.error.message), /\S/);
  } else {
    const manifest = JSON.parse(fs.readFileSync(path.join(dest, 'manifest'), 'utf8'));
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.slots, 0);
    assert.deepEqual(manifest.digests, []);
    assert.equal(manifest.bytes, 0);
  }

  // A restore target carries no manifest: the manifest belongs to the backup.
  const source = denseStore(2);
  const kept = keepCopy(source, 'ch3-backup');
  const target = spot('ch3-restored');
  const result = restore(kept, target, { window: WINDOW });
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
  backupStore({
    source, destination, artifact: ARTIFACT, intent: 'fresh', ...held(source), ...over
  });
const asRestore = (source, destination, over = {}) =>
  restoreStore({
    source, destination, artifact: ARTIFACT, intent: 'fresh', window: WINDOW, ...over
  });
// Asking about a finished backup states what the source was pinned at, exactly
// like making one: two equal sides alone do not show that the source was whole.
const confirmBackup = (source, destination, over = {}) =>
  backupStore({
    source, destination, artifact: ARTIFACT, intent: 'recovery-confirmation',
    ...held(source), ...over
  });
const confirmRestore = (source, destination, over = {}) =>
  restoreStore({
    source, destination, artifact: ARTIFACT, intent: 'recovery-confirmation', ...over
  });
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
  const kept = keepCopy(source, 'g3x-backup');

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
  assert.equal(outcome.ok.reason, 'source_unverifiable', 'the damaged backup is at fault');
});

test('G03-R a restore published without an answer is decided by comparison', async () => {
  const source = denseStore(2);
  const kept = keepCopy(source, 'g3r-backup');
  const target = spot('g3r-target');
  restore(kept, target, { window: WINDOW });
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
  const kept = keepCopy(source, 'n-kept');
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
  const kept = keepCopy(source, 'b-kept');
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
  await fs.promises.cp(elsewhere, dest, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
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

// ------- the offline window and the state it pinned ------------------------

/** An answer carries a category: no path, no window, none of the module's text. */
const saysNothingElse = (answer) => {
  const text = JSON.stringify(answer);
  for (const leak of ['/', WINDOW]) {
    assert.ok(!text.includes(leak), `the answer leaked ${leak}: ${text}`);
  }
};

test('window: a request that states none is refused by that name, and copies nothing', async () => {
  const source = denseStore(2);
  const kept = keepCopy(source, 'w-none-kept');
  const before = { source: tree(source), kept: tree(kept) };

  for (const [run, from] of [[asBackup, source], [asRestore, kept]]) {
    const dest = spot('w-none');
    const answer = await run(from, dest, { window: undefined });
    assert.deepEqual({ ...answer },
      { state: 'refused', verified: false, reason: 'offline_window_absent' });
    assert.ok(!fs.existsSync(dest), 'a copy was made outside a window');
  }
  assert.deepEqual(tree(source), before.source);
  assert.deepEqual(tree(kept), before.kept);
});

test('window: a copy nothing was pinned for is never called verified', async () => {
  // The module publishes this copy and says it could not verify the source.
  // The two sides are equal, so an answer reached by comparing them would be
  // `completed`: the module's own answer is the one that has to come back.
  const source = denseStore(2);
  const dest = spot('w-unpinned');
  const answer = await asBackup(source, dest, { sourceState: undefined });

  assert.deepEqual({ ...answer },
    { state: 'confirmation-needed', verified: false, reason: 'copy_unverified' });
  assert.deepEqual(tree(dest).filter(([name]) => name !== 'manifest'), tree(source),
    'the copy is there for a person to decide about');
});

test('window: a source short of its pinned state is refused before any copy', async () => {
  // The last change disappears after the state was pinned. What is left is a
  // sound, shorter store, which only the pinned state can tell from a whole one.
  const source = denseStore(3);
  fs.rmSync(path.join(source, 'change-3'), { recursive: true });
  const before = tree(source);
  const dest = spot('w-short');
  const answer = await asBackup(source, dest);

  assert.equal(answer.state, 'refused');
  assert.equal(answer.verified, false);
  assert.equal(answer.reason, 'source_unverifiable', 'the destination is not at fault');
  assert.ok(!fs.existsSync(dest), 'an incomplete source was copied');
  assert.deepEqual(tree(source), before, 'the source was modified');
  saysNothingElse(answer);
});

/** A digest that is stated and is not one, beside counts that are right. */
const badDigests = (counts) => {
  const digest = 'a'.repeat(64);
  return [digest.slice(1), `${digest}a`, digest.toUpperCase(), `${digest}\n`, '', [digest], 7,
    true, null, undefined].map((value) => ({ ...counts, digest: value }));
};

test('window: a malformed window or state is refused before anything is copied', async () => {
  const source = denseStore(1);
  const kept = keepCopy(source, 'w-bad-kept');
  const state = PINNED.get(source);
  const wrong = [
    ...['', 1, null, {}].map((window) => ({ window })),
    ...[null, 'all', [], {}, { slots: 1 }, { ...state, slots: -1 }, { ...state, slots: -0 },
      { ...state, bytes: 1.5 }, { ...state, bytes: String(state.bytes) },
      ...badDigests(state), { digest: 'a'.repeat(64) }, { ...state, manifest: 1 }]
      .map((sourceState) => ({ sourceState }))
  ];
  for (const over of wrong) {
    const dest = spot('w-bad');
    const failed = await refusal(() => asBackup(source, dest, over));
    assert.equal(failed.error?.code, 'invalid_argument', `accepted ${JSON.stringify(over)}`);
    assert.ok(!fs.existsSync(dest), 'a refused call published something');
    // A confirmation refuses the same malformed statements.
    const asking = await refusal(() => confirmBackup(source, kept, over));
    assert.equal(asking.error?.code, 'invalid_argument', `confirmed ${JSON.stringify(over)}`);
  }

  // A restore is checked against the backup's own manifest and reads no pinned
  // state, so it may not take one and leave the caller believing it was
  // checked. A backup confirmation does check it: see the proof cases below.
  const dest = spot('w-ignored');
  for (const run of [
    () => asRestore(kept, dest, { sourceState: state }),
    () => confirmRestore(kept, dest, { sourceState: state })
  ]) {
    const failed = await refusal(run);
    assert.equal(failed.error?.code, 'invalid_argument');
  }
  assert.ok(!fs.existsSync(dest));
});

test('window: the pinned state is the one stated when the request was made', async () => {
  const source = denseStore(2);
  const sourceState = { ...PINNED.get(source) };
  const pending = asBackup(source, spot('w-moved'), { sourceState });
  sourceState.slots = 99;
  assert.equal((await pending).state, 'verified');
});

test('window: back up, repeat, lose the last change of one copy, restore the other', async () => {
  const source = denseStore(3);
  const before = tree(source);
  const [first, second] = [spot('w-first'), spot('w-second')];

  const one = await asBackup(source, first);
  assert.equal(one.state, 'verified');
  const firstBytes = tree(first);
  const two = await asBackup(source, second);
  assert.equal(two.state, 'verified');
  assert.equal(two.digest, one.digest, 'two copies of one state must agree');
  assert.deepEqual(tree(first), firstBytes, 'the second run changed the first copy');

  // The first copy loses its last change and keeps its manifest.
  fs.rmSync(path.join(first, 'change-3'), { recursive: true });
  const refused = spot('w-refused');
  const incomplete = await asRestore(first, refused);
  assert.equal(incomplete.state, 'refused');
  assert.equal(incomplete.verified, false);
  assert.equal(incomplete.reason, 'source_unverifiable');
  assert.ok(!fs.existsSync(refused), 'an incomplete copy was restored');
  saysNothingElse(incomplete);

  // The same call on the whole copy succeeds, so the refusal above was about
  // the missing change and not about how the restore was asked for.
  const restored = spot('w-restored');
  const whole = await asRestore(second, restored);
  assert.equal(whole.state, 'verified');
  assert.equal(whole.digest, one.digest);
  assert.deepEqual(tree(restored), before, 'the restored store is the original');
  assert.deepEqual(tree(source), before, 'the source changed');
  saysNothingElse(whole);
});

// ------- what an answer about a finished copy has to rest on ---------------

const UNVERIFIED = { state: 'confirmation-needed', verified: false, reason: 'copy_unverified' };
const NO_TARGET = { state: 'confirmation-needed', verified: false, reason: 'target_incomplete' };
const DIFFERENT =
  { state: 'confirmation-needed', verified: false, reason: 'target_differs_from_source' };
const NO_SOURCE = { state: 'refused', verified: false, reason: 'source_unverifiable' };

/** Ask, and check that asking changed neither directory and leaked nothing. */
async function asked(run, source, destination, over) {
  const before = [tree(source), tree(destination)];
  const answer = await run(source, destination, over);
  assert.deepEqual([tree(source), tree(destination)], before, 'asking changed a directory');
  saysNothingElse(answer);
  return { ...answer };
}

const changesIn = (directory) => fs.readdirSync(directory)
  .filter((name) => name.startsWith('change-'))
  .map((name) => Number(name.slice('change-'.length))).sort((a, b) => a - b);

/** What is left is a sound, shorter store. */
const loseLast = (directory) =>
  fs.rmSync(path.join(directory, `change-${changesIn(directory).at(-1)}`), { recursive: true });

/** The canonical digest, calculated here from the files alone. */
function impliedDigest(directory) {
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  const through = Math.max(0, ...fs.readdirSync(directory)
    .filter((name) => name.startsWith('checkpoint-'))
    .map((name) => Number(name.slice('checkpoint-'.length))));
  const tail = changesIn(directory).filter((n) => n > through);
  const entries = [...(through ? [`checkpoint-${through}`] : []), ...tail.map((n) => `change-${n}`)]
    .map((name) => fs.readFileSync(path.join(directory, name, 'entry'), 'utf8'));
  const digests = entries.map((raw) => sha(raw.slice(64)));
  const slots = tail.at(-1);
  const bytes = entries.reduce((sum, raw) => sum + Buffer.byteLength(raw), 0);
  return sha(JSON.stringify(
    through ? [2, slots, bytes, through, digests] : [1, slots, digests]));
}

/** Four slots: an older revision, the latest one, a conflict copy, a second record. */
function richStore({ older = 'early', latest = 'later', rival = 'rival', id = 't2' } = {}) {
  const directory = spot('rich');
  const store = openStore(directory);
  store.apply(change({ changeId: 'c1', body: { title: older } }));
  store.apply(change({ changeId: 'c2', base: 1, body: { title: latest } }));
  store.apply(change({ changeId: 'c3', body: { title: rival } }));
  store.apply(change({ changeId: 'c4', id }));
  const { records, conflicts } = store.snapshot();
  assert.deepEqual([records.length, conflicts.length], [2, 1], 'the fixture has every kind of slot');
  return pin(directory);
}

test('proof: reading a store or a copy says what it holds and changes nothing', () => {
  for (const make of [denseStore, checkpointStore]) {
    const source = make(3);
    const kept = keepCopy(source, 'p-read');
    const before = [tree(source), tree(kept)];
    const manifest = JSON.parse(fs.readFileSync(path.join(kept, 'manifest'), 'utf8'));

    const facts = inspectStore(source);
    assert.deepEqual({ ...facts }, {
      checkpoint: manifest.checkpoint ?? null, slots: manifest.slots, bytes: manifest.bytes,
      digests: manifest.digests, digest: impliedDigest(source)
    });
    assert.deepEqual(inspectBackup(kept), facts);

    // A store is not a backup, and says which part is missing.
    assert.throws(() => inspectBackup(source),
      { code: 'ENOENT', message: /^Backup manifest cannot be read: / });
    assert.deepEqual([tree(source), tree(kept)], before, 'reading changed a directory');
  }
  const short = keepCopy(denseStore(3), 'p-read-short');
  loseLast(short);
  assert.throws(() => inspectBackup(short), /Backup manifest slot count does not match/);
});

test('proof: a copy nothing was pinned for is not verified by asking about it', async () => {
  // A whole source, and one that had already lost its last change.
  for (const damage of [() => {}, loseLast]) {
    const source = denseStore(3);
    damage(source);
    const dest = spot('p-unpinned');
    assert.deepEqual({ ...await asBackup(source, dest, { sourceState: undefined }) }, UNVERIFIED);
    // Asking twice, with the window and without it, adds no proof.
    for (const over of [{}, { window: undefined }]) {
      assert.deepEqual(
        await asked(confirmBackup, source, dest, { sourceState: undefined, ...over }), UNVERIFIED);
    }
  }

  // The module takes a malformed pinned state as none at all.
  for (const sourceState of [null, 'all', {}, { slots: 3 }, { slots: '3', bytes: 1 }]) {
    const source = denseStore(3);
    const dest = spot('p-module');
    assert.equal(backup(source, dest, { window: WINDOW, sourceState }).verified, false);
    assert.deepEqual(
      await asked(confirmBackup, source, dest, { sourceState: undefined }), UNVERIFIED);
  }

  // Nor does a verified copy vouch for itself. The same question with the
  // pinned state is answered, so what was missing above was the proof.
  const source = denseStore(3);
  const dest = spot('p-pinned');
  assert.equal((await asBackup(source, dest)).state, 'verified');
  assert.deepEqual(
    await asked(confirmBackup, source, dest, { sourceState: undefined }), UNVERIFIED);
  const proven = await asked(confirmBackup, source, dest);
  assert.equal(proven.state, 'completed');
  assert.equal(proven.verified, true);
});

test('proof: a confirmation checks the pinned state it is given', async () => {
  const source = denseStore(3);
  const kept = keepCopy(source, 'p-pin');
  const { slots, bytes } = PINNED.get(source);
  for (const sourceState of [
    { slots: slots + 1, bytes }, { slots: slots - 1, bytes }, { slots, bytes: bytes + 1 }
  ]) {
    assert.deepEqual(await asked(confirmBackup, source, kept, { sourceState }), NO_SOURCE);
  }
  assert.equal((await asked(confirmBackup, source, kept)).state, 'completed');

  // The store and its verified copy both lose the last change: still equal,
  // and no longer what was pinned.
  const lost = denseStore(3);
  const alsoLost = keepCopy(lost, 'p-both');
  loseLast(lost);
  loseLast(alsoLost);
  assert.deepEqual(await asked(confirmBackup, lost, alsoLost), NO_SOURCE);

  // Only the copy loses it.
  const short = keepCopy(source, 'p-short');
  loseLast(short);
  assert.deepEqual(await asked(confirmBackup, source, short), NO_TARGET);

  // The store has moved on. It is not the pinned one any more, and without a
  // pinned state the comparison still finds the two sides apart.
  const moved = denseStore(3);
  const older = keepCopy(moved, 'p-moved');
  openStore(moved, { openMode: 'existing' }).apply(change({ changeId: 'c4', id: 't4' }));
  assert.deepEqual(await asked(confirmBackup, moved, older), NO_SOURCE);
  assert.deepEqual(
    await asked(confirmBackup, moved, older, { sourceState: undefined }), NO_TARGET);
});

test('proof: equal counts and sizes with other bytes are never confirmed as equal', async () => {
  for (const [fact, over] of Object.entries({
    'the latest record': { latest: 'LATER' },
    'an older revision': { older: 'EARLY' },
    'a conflict copy': { rival: 'RIVAL' },
    'the id of a record': { id: 't9' }
  })) {
    const source = richStore();
    const other = richStore(over);
    assert.deepEqual(PINNED.get(other), PINNED.get(source), 'the fixture has equal sizes');

    const copyOfOther = keepCopy(other, 'p-eq-copy');
    assert.deepEqual(await asked(confirmBackup, source, copyOfOther), DIFFERENT, fact);

    const target = spot('p-eq-target');
    restore(copyOfOther, target, { window: WINDOW });
    assert.deepEqual(
      await asked(confirmRestore, keepCopy(source, 'p-eq-kept'), target), DIFFERENT, fact);
  }

  // The control: with no difference the same questions are answered.
  const source = richStore();
  const copyOfTwin = keepCopy(richStore(), 'p-eq-twin');
  assert.equal((await asked(confirmBackup, source, copyOfTwin)).state, 'completed');
  const target = spot('p-eq-same');
  restore(copyOfTwin, target, { window: WINDOW });
  assert.equal(
    (await asked(confirmRestore, keepCopy(source, 'p-eq-own'), target)).state, 'completed');
});

test('proof: a fault in the copy is never confirmed, and never blamed on the target', async () => {
  const file = (copy) => path.join(copy, 'manifest');
  const entry = (copy) => path.join(copy, 'change-1', 'entry');
  const text = (copy) => fs.readFileSync(file(copy), 'utf8');
  const write = (value) => (copy) => fs.writeFileSync(file(copy), value);
  const amend = (over) => (copy) =>
    fs.writeFileSync(file(copy), JSON.stringify({ ...JSON.parse(text(copy)), ...over }));
  const faults = {
    'no manifest': (copy) => fs.rmSync(file(copy)),
    'manifest is plain text': write('not a manifest'),
    'manifest is cut in half': (copy) =>
      fs.writeFileSync(file(copy), text(copy).slice(0, text(copy).length >> 1)),
    'manifest is empty': write(''),
    'manifest is not UTF-8': write(Buffer.from([0xff, 0xfe, 0x00])),
    'manifest is readable by others': (copy) => fs.chmodSync(file(copy), 0o644),
    'manifest is a symlink': (copy) => {
      const elsewhere = spot('p-manifest');
      fs.renameSync(file(copy), elsewhere);
      fs.symlinkSync(elsewhere, file(copy));
    },
    'manifest is null': write('null'),
    'manifest has another slot count': amend({ slots: 9 }),
    'manifest has another byte count': amend({ bytes: 9 }),
    'manifest has another digest': amend({ digest: 'f'.repeat(64) }),
    'the last change is lost': loseLast,
    'an entry is damaged': (copy) => fs.appendFileSync(entry(copy), ' '),
    'an entry is readable by others': (copy) => fs.chmodSync(entry(copy), 0o644)
  };
  for (const [fault, damage] of Object.entries(faults)) {
    const source = denseStore(3);
    const copy = keepCopy(source, 'p-fault');
    // The control: until the fault is there, this copy restores.
    const restored = spot('p-restored');
    assert.equal((await asRestore(copy, restored)).state, 'verified', fault);
    damage(copy);

    const target = spot('p-refused');
    assert.deepEqual(await asked(asRestore, copy, target), NO_SOURCE, fault);
    assert.ok(!fs.existsSync(target), `a refused restore published a target: ${fault}`);
    assert.deepEqual(await asked(confirmRestore, copy, restored), NO_SOURCE, fault);
    assert.deepEqual(await asked(confirmBackup, source, copy), NO_TARGET, fault);
  }

  // A fault at the target of a restore is still the target's.
  const kept = keepCopy(denseStore(2), 'p-sound');
  const locked = spot('p-locked');
  fs.mkdirSync(locked, { mode: 0o500 });
  try {
    assert.equal((await asRestore(kept, path.join(locked, 'dest'))).reason, 'destination_unusable');
  } finally {
    fs.chmodSync(locked, 0o700);
  }
  assert.equal((await asRestore(kept, denseStore(1))).reason, 'destination_not_empty');
});

test('proof: every answer about one copy carries the digest its files imply', async () => {
  for (const make of [denseStore, checkpointStore, () => richStore()]) {
    const source = make(3);
    const digest = impliedDigest(source);
    const copy = spot('p-digest');
    const target = spot('p-digest-back');

    assert.deepEqual({ ...await asBackup(source, copy) },
      { state: 'verified', verified: true, digest, completeness: 'counts_pinned' });
    assert.equal(JSON.parse(fs.readFileSync(path.join(copy, 'manifest'), 'utf8')).digest, digest);
    assert.deepEqual(await asked(confirmBackup, source, copy),
      { state: 'completed', verified: true, digest, completeness: 'counts_pinned' });
    assert.deepEqual({ ...await asRestore(copy, target) },
      { state: 'verified', verified: true, digest, completeness: 'not_examined' });
    assert.deepEqual(await asked(confirmRestore, copy, target),
      { state: 'completed', verified: true, digest, completeness: 'not_examined' });
  }
});

test('proof: a directory is no evidence about itself', async () => {
  const source = denseStore(2);
  const kept = keepCopy(source, 'p-self');
  const sourceState = PINNED.get(source);
  for (const same of [kept, `${kept}/`]) {
    assert.deepEqual(await asked(confirmBackup, kept, same, { sourceState }), NO_TARGET);
    assert.deepEqual(await asked(confirmRestore, kept, same), NO_TARGET);
  }
});

// ------- what an answer says about the original store ----------------------

const entryOf = (directory, name = 'change-1') => path.join(directory, name, 'entry');

/** The pinned counts with the digest, calculated here from the files. */
const pinnedWhole = (directory) =>
  ({ ...PINNED.get(directory), digest: impliedDigest(directory) });

/** Replace the oldest revision of a rich store by another of the same size. */
function changeAtEqualSize(directory) {
  const other = richStore({ older: 'EARLY' });
  fs.writeFileSync(entryOf(directory), fs.readFileSync(entryOf(other)));
  const { slots, bytes } = openStore(directory, { openMode: 'existing' }).snapshot();
  assert.deepEqual({ slots, bytes }, PINNED.get(directory), 'the counts do not show the change');
}

test('completeness: a pinned digest refuses a store that changed at equal size', async () => {
  const source = richStore();
  const whole = pinnedWhole(source);
  const kept = spot('c-kept');
  const { digest } = whole;
  assert.deepEqual({ ...await asBackup(source, kept, { sourceState: whole }) },
    { state: 'verified', verified: true, digest, completeness: 'digest_pinned' });
  assert.deepEqual(await asked(confirmBackup, source, kept, { sourceState: whole }),
    { state: 'completed', verified: true, digest, completeness: 'digest_pinned' });

  // A well-formed digest of something else, on the unchanged store.
  const other = { ...whole, digest: 'a'.repeat(64) };
  const wrong = spot('c-wrong');
  assert.deepEqual(await asked(asBackup, source, wrong, { sourceState: other }), NO_SOURCE);
  assert.deepEqual(await asked(confirmBackup, source, kept, { sourceState: other }), NO_SOURCE);

  changeAtEqualSize(source);
  const refused = spot('c-refused');
  assert.deepEqual(await asked(asBackup, source, refused, { sourceState: whole }), NO_SOURCE);
  assert.deepEqual(await asked(confirmBackup, source, kept, { sourceState: whole }), NO_SOURCE);
  assert.ok(!fs.existsSync(wrong) && !fs.existsSync(refused), 'a refused backup was published');

  // Counts cannot see this change, and the answer says that they are all it had.
  const byCounts = spot('c-counts');
  const answer = await asBackup(source, byCounts);
  assert.deepEqual([answer.state, answer.completeness], ['verified', 'counts_pinned']);
  const again = await asked(confirmBackup, source, byCounts);
  assert.deepEqual([again.state, again.completeness], ['completed', 'counts_pinned']);
  assert.deepEqual(await asked(confirmBackup, source, byCounts, { sourceState: whole }), NO_SOURCE);
});

test('completeness: the module and this route judge a pinned state alike', async () => {
  const source = denseStore(3);
  const counts = PINNED.get(source);
  const whole = pinnedWhole(source);
  const module = (sourceState) => {
    const dest = spot('c-module');
    try {
      return backup(source, dest, { window: WINDOW, sourceState }).verified ? 'verified' : 'unverified';
    } catch (error) {
      assert.match(error.message, /^backup\/source_incomplete:/);
      assert.ok(!fs.existsSync(dest), 'a refused backup was published');
      return 'refused';
    }
  };
  const route = async (sourceState) => {
    const { ok, error } = await refusal(() => asBackup(source, spot('c-route'), { sourceState }));
    return ok?.state ?? error.code;
  };
  for (const [sourceState, byModule, byRoute] of [
    [counts, 'verified', 'verified'],
    [whole, 'verified', 'verified'],
    [undefined, 'unverified', 'confirmation-needed'],
    [{ ...counts, slots: 2 }, 'refused', 'refused'],
    [{ ...whole, bytes: 1 }, 'refused', 'refused'],
    [{ ...whole, digest: 'a'.repeat(64) }, 'refused', 'refused'],
    // Malformed: the route names it, and the module does not fall back to the
    // counts, which are right in every one of these.
    ...[...badDigests(counts), { ...whole, checkpoint: null }]
      .map((bad) => [bad, 'unverified', 'invalid_argument'])
  ]) {
    const stated = JSON.stringify(sourceState);
    assert.equal(module(sourceState), byModule, stated);
    assert.equal(await route(sourceState), byRoute, stated);
  }
  assert.deepEqual({ ...readPin(inspectedPin(source)) }, whole, 'the store states the same digest');
});

/** What a caller reads from the store when its window opens. */
function inspectedPin(directory) {
  const { slots, bytes, digest } = inspectStore(directory);
  return { slots, bytes, digest };
}

test('completeness: a restore never says that the original store was whole', async () => {
  // Not even when the backup was made with everything pinned.
  const source = denseStore(3);
  const pinned = spot('c-pinned');
  const made = await asBackup(source, pinned, { sourceState: pinnedWhole(source) });
  assert.equal(made.completeness, 'digest_pinned');

  // A store that lost its last change before anything was pinned or copied. The
  // copy is sound, so it restores, and its bytes are what the answer is about.
  const short = denseStore(3);
  loseLast(short);
  const unpinned = spot('c-short');
  assert.deepEqual({ ...await asBackup(short, unpinned, { sourceState: undefined }) }, UNVERIFIED);

  for (const [from, copy] of [[source, pinned], [short, unpinned]]) {
    const target = spot('c-restored');
    const { digest } = JSON.parse(fs.readFileSync(path.join(copy, 'manifest'), 'utf8'));
    assert.deepEqual({ ...await asRestore(copy, target) },
      { state: 'verified', verified: true, digest, completeness: 'not_examined' });
    assert.deepEqual(await asked(confirmRestore, copy, target),
      { state: 'completed', verified: true, digest, completeness: 'not_examined' });
    assert.deepEqual(tree(target), tree(from));
  }
});

test('completeness: backups made without a pinned state restore as before', async () => {
  for (const [make, version] of [[denseStore, 1], [checkpointStore, 2], [emptyStore, 1]]) {
    const source = make();
    const kept = spot('c-old');
    backup(source, kept, { window: WINDOW });
    const manifest = JSON.parse(fs.readFileSync(path.join(kept, 'manifest'), 'utf8'));
    assert.equal(manifest.schemaVersion, version);
    assert.deepEqual(Object.keys(manifest).sort(),
      ['bytes', ...(version === 2 ? ['checkpoint'] : []), 'digest', 'digests', 'schemaVersion', 'slots']);

    const target = spot('c-old-back');
    assert.deepEqual({ ...await asRestore(kept, target) }, {
      state: 'verified', verified: true, digest: manifest.digest, completeness: 'not_examined'
    });
    assert.deepEqual(tree(target), tree(source));
  }
});

test('completeness: a store compacted after its digest was pinned is not the pinned one', async () => {
  const source = denseStore(4);
  const before = pinnedWhole(source);
  const first = fs.readFileSync(entryOf(source));
  openStore(source, { openMode: 'existing' }).compact();
  const refused = spot('c-compacted');
  assert.deepEqual(await asked(asBackup, source, refused, { sourceState: before }), NO_SOURCE);
  assert.ok(!fs.existsSync(refused));

  // Pinned after compaction it is, also with an old slot an interrupted
  // reclamation left behind: that slot is no part of the state.
  assert.ok(!fs.existsSync(entryOf(source)), 'the fixture reclaimed its old slots');
  fs.mkdirSync(path.join(source, 'change-1'), { mode: 0o700 });
  fs.writeFileSync(entryOf(source), first, { mode: 0o600 });
  pin(source);
  const copy = spot('c-leftover');
  const answer = await asBackup(source, copy, { sourceState: pinnedWhole(source) });
  assert.deepEqual([answer.state, answer.completeness], ['verified', 'digest_pinned']);
  assert.deepEqual(fs.readdirSync(copy).sort(), ['change-4', 'checkpoint-3', 'manifest']);
});

test('known limit: a state pinned after a loss cannot show the loss', async () => {
  // This answer is not a safe one. It records that a pinned state is worth as
  // much as the moment it was read, which no code can check afterwards.
  const source = denseStore(3);
  loseLast(source);
  pin(source);
  const answer = await asBackup(source, spot('c-late'), { sourceState: pinnedWhole(source) });
  assert.deepEqual([answer.state, answer.completeness], ['verified', 'digest_pinned']);
});
