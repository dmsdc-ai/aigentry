// Acceptance — `readVerifiedStore` (task 1384, G01 read + G09 integrity + C02).
//
// Every case runs against a *real* owner-only WORK store built here by the
// unchanged `openStore`, and against the supplied locally built engine named by
// `AIGENTRY_RUNTIME_BIN`. Nothing is stubbed: no injected runner, no fake
// settlement, no synthetic snapshot literal. A case that cannot observe its
// subject fails; it is never skipped into a pass.
//
// What is asserted is the contract the adapter claims and nothing wider: a
// verified snapshot is an observation of *this* directory at read time, not a
// certificate about the store's origin or about files it never contained.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { readVerifiedStore, StoreReadError, ENGINE_LIMITS, effectiveLimits } =
  await import(path.join(HERE, '..', 'adapter', 'store.mjs'));
const { openStore } = await import(path.join(HERE, '..', '..', 'modules', 'tasks', 'store.mjs'));
const { digestFile } = await import(path.join(HERE, '..', 'adapter', 'runtime.mjs'));

// The locally built engine, by absolute path, supplied the same way the
// entrypoint requires it. There is deliberately no fallback: a baked-in
// default would point at one machine's private tree and would silently
// verify the wrong binary anywhere else.
const BIN = process.env.AIGENTRY_RUNTIME_BIN;
assert.ok(BIN, 'AIGENTRY_RUNTIME_BIN must be set to the engine binary');
assert.ok(path.isAbsolute(BIN), 'AIGENTRY_RUNTIME_BIN must be an absolute path');
const ARTIFACT = Object.freeze({
  path: BIN, platform: process.platform, arch: process.arch, sha256: await digestFile(BIN)
});

/** A real temp root whose own path contains no symlink — `openStore` refuses one. */
const scratch = () => fs.mkdtempSync(path.join(fs.realpathSync.native(process.env.TMPDIR ?? '/tmp'), 'store-acc-'));

const change = (over = {}) => ({
  changeId: 'c1', source: 'current', kind: 'task', id: 't1', base: 0, body: { title: 'one' }, ...over
});

/** Every file under `dir`, as path → bytes, so a read can be proven write-free. */
function census(dir) {
  const seen = new Map();
  const walk = (at) => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) walk(full);
      else seen.set(path.relative(dir, full), fs.readFileSync(full).toString('base64'));
    }
  };
  walk(dir);
  return seen;
}

/** A single bounded wait, used only to look *past* a known horizon (the
 *  engine's own self-exit) when checking that a sentinel never appears. */
const settleAfter = (ms) => new Promise((resolve) => {
  // Referenced: with the engine gone, nothing else keeps the event loop alive.
  setTimeout(resolve, ms);
});

/** Poll a real condition until it holds or `ms` elapses. Never unbounded, and
 *  never a stand-in for a result we could have waited on directly. */
async function until(fn, ms) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (fn()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
}

/** The error a call rejected with, or `null` when it resolved. */
async function rejection(promise) {
  try { await promise; return null; } catch (error) { return error; }
}

/** No private filesystem path may appear in anything an error exposes. */
function leaks(error, ...secrets) {
  const text = [error?.message, JSON.stringify(error?.details ?? null), error?.stack?.split('\n')[0]].join(' | ');
  return secrets.filter((secret) => text.includes(secret));
}

/** A store holding a record, a legacy sibling, a replay and a conflict. */
function populated(directory) {
  const store = openStore(directory);
  store.apply(change({ changeId: 'c1', body: { title: 'one', big: Number.MAX_SAFE_INTEGER } }));
  store.apply(change({ changeId: 'c2', source: 'legacy', kind: 'note', body: { note: 'sibling ☃' } }));
  const replay = store.apply(change({ changeId: 'c1', body: { title: 'one', big: Number.MAX_SAFE_INTEGER } }));
  const conflict = store.apply(change({ changeId: 'c3', body: { stale: true } }));
  return { store, replay, conflict };
}

// ---------------------------------------------------------------- G01-N / CH

test('a nonempty store is read and verified as the v1 snapshot openStore reports', async () => {
  const root = scratch();
  const directory = path.join(root, 'store');
  const { store } = populated(directory);
  const expected = store.snapshot();

  const result = await readVerifiedStore({ directory, artifact: ARTIFACT });

  assert.equal(result.snapshot.schemaVersion, 1);
  assert.deepStrictEqual(result.snapshot, expected,
    'the verified snapshot must be the one the existing reader produces, unchanged');
});

test('the engine report names the scopes it actually verified', async () => {
  const root = scratch();
  const directory = path.join(root, 'store');
  const { store } = populated(directory);
  const expected = store.snapshot();

  const { checks } = await readVerifiedStore({ directory, artifact: ARTIFACT });

  assert.equal(checks.op, 'snapshot');
  assert.equal(checks.schemaVersion, 1);
  assert.equal(checks.records, expected.records.length);
  assert.equal(checks.conflicts, expected.conflicts.length);
  assert.equal(checks.history, expected.history.length);
  assert.equal(checks.receipts, expected.history.length);
  assert.equal(checks.bodyDigests.verified, expected.records.length + expected.conflicts.length,
    'every reproducible body digest must be re-derived, not assumed');
});

test('bodies survive the Rust boundary byte-for-byte', async () => {
  const root = scratch();
  const directory = path.join(root, 'store');
  populated(directory);

  const { snapshot } = await readVerifiedStore({ directory, artifact: ARTIFACT });

  const current = snapshot.records.find((r) => r.source === 'current');
  const legacy = snapshot.records.find((r) => r.source === 'legacy');
  assert.equal(current.body.big, Number.MAX_SAFE_INTEGER, 'a safe integer must not be rounded');
  assert.equal(legacy.body.note, 'sibling ☃', 'non-ASCII text must not be re-encoded');
});

test('a read writes nothing: every store byte is identical afterwards', async () => {
  const root = scratch();
  const directory = path.join(root, 'store');
  populated(directory);
  const before = census(directory);

  await readVerifiedStore({ directory, artifact: ARTIFACT });

  assert.deepStrictEqual([...census(directory).entries()].sort(), [...before.entries()].sort());
});

// -------------------------------------------------------- G01 compaction

test('a compacted store reports the same logical state as the dense one', async () => {
  const root = scratch();
  const directory = path.join(root, 'store');
  const { store } = populated(directory);
  const dense = await readVerifiedStore({ directory, artifact: ARTIFACT });

  store.compact();
  const compacted = await readVerifiedStore({ directory, artifact: ARTIFACT });

  assert.deepStrictEqual(compacted.snapshot.records, dense.snapshot.records);
  assert.deepStrictEqual(compacted.snapshot.conflicts, dense.snapshot.conflicts);
  assert.deepStrictEqual(compacted.snapshot.history, dense.snapshot.history);
  assert.notEqual(compacted.snapshot.checkpoint, null, 'a compacted store names its checkpoint');
});

// ------------------------------------------------------------------- C02

test('a rejected change survives as a verified conflict beside the committed record', async () => {
  const root = scratch();
  const directory = path.join(root, 'store');
  const { conflict } = populated(directory);
  assert.equal(conflict.status, 'conflict', 'the fixture must really have produced a conflict');

  const { snapshot, checks } = await readVerifiedStore({ directory, artifact: ARTIFACT });

  assert.equal(checks.conflicts, 1);
  const kept = snapshot.conflicts[0];
  assert.deepStrictEqual(kept.body, { stale: true }, 'the rejected body is preserved, not dropped');
  assert.equal(kept.changeId, 'c3');
  assert.deepStrictEqual(snapshot.records.find((r) => r.source === 'current').body,
    { title: 'one', big: Number.MAX_SAFE_INTEGER }, 'the committed record is untouched by the rejection');
});

test('a replayed change adds no slot and the existing receipt still resolves', async () => {
  const root = scratch();
  const directory = path.join(root, 'store');
  const { replay } = populated(directory);
  assert.equal(replay.duplicate, true, 'the fixture must really have replayed a change');

  const { snapshot, checks } = await readVerifiedStore({ directory, artifact: ARTIFACT });

  assert.equal(snapshot.history.filter((row) => row.changeId === 'c1').length, 1,
    'a replay must not appear as a second slot');
  assert.equal(checks.receipts, snapshot.history.length,
    'every retained change must resolve to exactly one receipt');
});

// ------------------------------------------------------------------ G01-B

test('an existing empty store reads as an empty v1 snapshot', async () => {
  const root = scratch();
  const directory = path.join(root, 'store');
  fs.mkdirSync(directory, { mode: 0o700 });

  const { snapshot, checks } = await readVerifiedStore({ directory, artifact: ARTIFACT });

  assert.deepStrictEqual(snapshot.records, []);
  assert.deepStrictEqual(snapshot.conflicts, []);
  assert.deepStrictEqual(snapshot.history, []);
  assert.equal(snapshot.slots, 0);
  assert.equal(checks.receipts, 0);
});

test('a missing directory is an error and no directory is created', async () => {
  const root = scratch();
  const directory = path.join(root, 'absent');

  const error = await rejection(readVerifiedStore({ directory, artifact: ARTIFACT }));

  assert.ok(error instanceof StoreReadError, `expected a StoreReadError, got ${error}`);
  assert.equal(error.code, 'store_unreadable');
  assert.equal(fs.existsSync(directory), false, 'a read must never create the store it was asked to read');
});

// ------------------------------------------------------------- G09 safety

test('a store reached through a symlink is refused', async () => {
  const root = scratch();
  const directory = path.join(root, 'store');
  populated(directory);
  const link = path.join(root, 'link');
  fs.symlinkSync(directory, link);

  const error = await rejection(readVerifiedStore({ directory: link, artifact: ARTIFACT }));

  assert.ok(error instanceof StoreReadError, `expected a StoreReadError, got ${error}`);
  assert.equal(error.code, 'store_unreadable');
});

test('corrupt slot bytes reject the whole read, with no partial snapshot', async () => {
  const root = scratch();
  const directory = path.join(root, 'store');
  fs.mkdirSync(path.join(directory, 'change-1'), { mode: 0o700, recursive: true });
  fs.writeFileSync(path.join(directory, 'change-1', 'entry'), '{"truncated":', { mode: 0o600 });

  const error = await rejection(readVerifiedStore({ directory, artifact: ARTIFACT }));

  assert.ok(error instanceof StoreReadError, `expected a StoreReadError, got ${error}`);
  assert.equal(error.code, 'store_unreadable');
  assert.equal(error.snapshot, undefined, 'a refused read must not hand back a value');
});

// ------------------------------------------------------------------ G01-X

test('a non-dense slot sequence is a whole-store error, not a reduced success', async () => {
  const root = scratch();
  const donor = path.join(root, 'donor');
  const { store } = populated(donor);
  const retained = store.snapshot().history.length;
  assert.ok(retained >= 2, 'the donor must hold more than one slot');

  // Slot 1 is absent; slot 2 is a byte-identical copy of a real committed slot.
  const directory = path.join(root, 'store');
  fs.mkdirSync(path.join(directory, 'change-2'), { mode: 0o700, recursive: true });
  fs.writeFileSync(path.join(directory, 'change-2', 'entry'),
    fs.readFileSync(path.join(donor, 'change-2', 'entry')), { mode: 0o600 });

  const error = await rejection(readVerifiedStore({ directory, artifact: ARTIFACT }));

  assert.ok(error instanceof StoreReadError, `expected a StoreReadError, got ${error}`);
  assert.equal(error.code, 'store_unreadable');
});

test('no error exposes the store path or the artifact path', async () => {
  const root = scratch();
  const directory = path.join(root, 'absent');

  const error = await rejection(readVerifiedStore({ directory, artifact: ARTIFACT }));
  const bad = leaks(error, root, directory, BIN);

  assert.deepStrictEqual(bad, [], `an error exposed private paths: ${bad.join(', ')}`);
});

// ------------------------------------------------------------------ G01-R

test('a read cancelled before it starts delivers no result and starts no engine', async () => {
  const root = scratch();
  const directory = path.join(root, 'store');
  populated(directory);
  const before = census(directory);
  const control = new AbortController();
  control.abort();

  const error = await rejection(readVerifiedStore({ directory, artifact: ARTIFACT, signal: control.signal }));

  assert.ok(error, 'a cancelled read must not report success');
  assert.equal(error.name, 'AbortError', `expected the abort reason, got ${error?.name}: ${error?.message}`);
  assert.deepStrictEqual([...census(directory).entries()].sort(), [...before.entries()].sort());
});

test('a re-request after a cancellation reads the same logical state from the original', async () => {
  const root = scratch();
  const directory = path.join(root, 'store');
  const { store } = populated(directory);
  const expected = store.snapshot();
  const control = new AbortController();
  control.abort();
  await rejection(readVerifiedStore({ directory, artifact: ARTIFACT, signal: control.signal }));

  const again = await readVerifiedStore({ directory, artifact: ARTIFACT });

  assert.deepStrictEqual(again.snapshot, expected,
    'a retry must replay the original store, never reuse a cancelled partial result');
});

// -------------------------------------------------------- argument refusal

test('unsafe or malformed arguments are refused before anything is opened', async () => {
  const cases = [
    ['a relative directory', { directory: 'relative/store', artifact: ARTIFACT }],
    ['an empty directory', { directory: '', artifact: ARTIFACT }],
    ['a non-string directory', { directory: 42, artifact: ARTIFACT }],
    ['a NUL in the directory', { directory: '/tmp/sto\u0000re', artifact: ARTIFACT }],
    ['a missing artifact', { directory: '/tmp/store' }],
    ['a non-object artifact', { directory: '/tmp/store', artifact: 'bin' }],
    ['no options at all', undefined]
  ];
  for (const [label, options] of cases) {
    const error = await rejection(readVerifiedStore(options));
    assert.ok(error instanceof StoreReadError, `${label}: expected a StoreReadError, got ${error}`);
    assert.equal(error.code, 'invalid_argument', label);
  }
});

test('an artifact the host cannot run is reported without a verified claim', async () => {
  const root = scratch();
  const directory = path.join(root, 'store');
  populated(directory);
  const absent = path.join(root, 'no-such-engine');

  const error = await rejection(readVerifiedStore({
    directory, artifact: { ...ARTIFACT, path: absent }
  }));

  assert.ok(error instanceof StoreReadError, `expected a StoreReadError, got ${error}`);
  assert.equal(error.code, 'engine_unavailable');
  assert.deepStrictEqual(leaks(error, absent, directory), [],
    'an engine failure must not echo the paths it was given');
});

// ------------------------------------------------- liveness (Review MUST-2)
//
// Exercised with *real* synthetic engines, not an injected runner: the adapter
// has no runner seam, so a child really is spawned, really misbehaves, and
// really has to be killed and reaped. `artifact` is the caller's own input, so
// standing up a safe synthetic engine needs no new API.

/**
 * Write an executable engine whose shebang names *this* Node directly, and
 * return its artifact descriptor.
 *
 * No shell is involved at any point, so there is no quoting surface at all:
 * every path the engine needs is embedded as a `JSON.stringify`d literal in
 * JavaScript source. This route passes the child no argv and no env, so an
 * engine cannot be parameterised any other way.
 */
async function synthEngine(root, name, body) {
  const file = path.join(root, name);
  fs.writeFileSync(file, `#!${process.execPath}\n${body}\n`, { mode: 0o700 });
  return Object.freeze({
    path: file, platform: process.platform, arch: process.arch, sha256: await digestFile(file)
  });
}

/**
 * A unique private directory for one case's engine and its sentinels, created
 * with `mkdtemp` under this run's own scratch.
 *
 * `mkdtemp` means no name is ever predicted, reused, or shared with another
 * run. Nothing here is removed: a derived directory is never deleted
 * recursively, so a mistake in a path can never take a tree with it. The
 * leftovers are small, named, and are themselves the evidence.
 */
function engineRoot(name) {
  const base = process.env.AIGENTRY_SAFE_SCRATCH
    ?? path.join(HERE, '..', '..', 'scratch');
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  return fs.mkdtempSync(path.join(base, `${name}-`));
}

/**
 * Every synthetic engine ends itself, unprompted, within this long.
 *
 * The safety net is the engine's own `process.exit`, not the caller's deadline
 * and not a signal: even if every bound in the adapter failed, nothing from
 * these tests can outlive a few seconds. No engine here sleeps indefinitely,
 * and none writes without end.
 */
const SELF_EXIT_MS = 4_000;

/** The bounded amount a flooding engine writes — finite, then it exits. */
const FLOOD_BYTES = 1024 * 1024;

/**
 * How long the detached grandchild holds the inherited stdout open.
 *
 * Long enough to outlast the runner's own bounded drain window — so the runner
 * really does detach rather than see a clean close — and short enough that the
 * holder is gone within the test either way. It waits on nothing and writes
 * nothing.
 */
const HOLD_MS = 1_500;

/**
 * An engine that announces itself, never answers, and then exits on its own.
 *
 * It is a single Node process that execs nothing, so terminating it terminates
 * the whole thing. (A shell wrapper that leaves a grandchild holding the
 * inherited stdout pipe would hang the parent's wait-for-close regardless of
 * any deadline — measured previously; avoided here by construction.)
 */
const stallEngine = (root, marks) => synthEngine(root, 'stall-engine',
  `const fs = require('fs');\n`
  + `fs.writeFileSync(${JSON.stringify(marks.spawned)}, '1');\n`
  // Answer nothing. The timer is the self-exit safety net, and it is the only
  // thing keeping the process alive.
  + `setTimeout(() => {\n`
  + `  fs.writeFileSync(${JSON.stringify(marks.ranToCompletion)}, '1');\n`
  + `  process.exit(0);\n`
  + `}, ${SELF_EXIT_MS});`);

/** Single-quote one path for `/bin/sh`, closing the quote around every quote. */
const shQuote = (value) => `'${String(value).split("'").join(`'\\''`)}'`;

/**
 * How long the stalling shell engine's `sleep` lasts, and the deadline given to
 * the calls that must cut it off first.
 *
 * The gap between them is the whole point. The deadline has to be comfortably
 * longer than a cold start — an independent full-suite run measured a spawn
 * handshake arriving just past one second under concurrent load, where a
 * one-second deadline killed the child before it could report itself — and
 * comfortably shorter than the engine's own exit, so that the deadline, not the
 * engine, is demonstrably what ends the call. Both are small, finite, and
 * nothing here waits on either unbounded.
 */
const STALL_SLEEP_S = 10;
const STALL_DEADLINE_MS = 3_000;

/**
 * A stalling engine that leaves a *direct*, finite, self-exiting child.
 *
 * `/bin/sh` writes its own pid with a built-in redirect — no `cat`, no external
 * command, nothing that could be missing — and then `exec`s `/bin/sleep`.
 * Because of the `exec` the sleeper **is** that same process: it keeps the pid
 * the marker already recorded, and it is a direct child of the runner, not a
 * grandchild that would hold the inherited stdout open and hang the parent's
 * wait-for-close regardless of any deadline (measured previously).
 *
 * So the marker is a positive handshake *and* a handle: the pid in it can be
 * probed afterwards to show the very process that was started is gone.
 *
 * The only interpolated values are absolute paths created by `mkdtemp` here,
 * each passed through `shQuote`; the script takes no argv and reads no env.
 */
const stallingShellEngine = (root, marks) => synthEngine2(root, 'stall-sh-engine',
  `#!/bin/sh\n`
  + `echo $$ > ${shQuote(marks.spawned)}\n`
  + `exec /bin/sleep ${STALL_SLEEP_S}\n`);

/** As `synthEngine`, but the body carries its own shebang. */
async function synthEngine2(root, name, body) {
  const file = path.join(root, name);
  fs.writeFileSync(file, body, { mode: 0o700 });
  return Object.freeze({
    path: file, platform: process.platform, arch: process.arch, sha256: await digestFile(file)
  });
}

/**
 * Whether a pid is still a live process.
 *
 * `ESRCH` is the positive evidence of a reaped child. `EPERM` means the pid
 * exists but belongs to someone else — that is an *unreadable* answer, never a
 * gone one, so it is reported as alive and the caller's assertion fails loudly
 * rather than passing on an observation that was blocked.
 */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

/** The direct child's pid, as the engine itself recorded it. */
function spawnedPid(marks) {
  const raw = fs.readFileSync(marks.spawned, 'utf8').trim();
  const pid = Number(raw);
  assert.ok(Number.isInteger(pid) && pid > 1, `the engine must record its own pid, got ${raw}`);
  return pid;
}

/** An engine that writes a bounded 1 MiB and exits — never an endless stream. */
const floodEngine = (root, marks) => synthEngine(root, 'flood-engine',
  `const fs = require('fs');\n`
  + `fs.writeFileSync(${JSON.stringify(marks.spawned)}, '1');\n`
  + `const chunk = 'x'.repeat(64 * 1024);\n`
  + `for (let written = 0; written < ${FLOOD_BYTES}; written += chunk.length) {\n`
  + `  try { fs.writeSync(1, chunk); } catch { break; }\n`
  + `}\n`
  + `process.exit(0);`);

/**
 * `spawned` is a positive handshake: the engine really started.
 * `ranToCompletion` is the **negative sentinel**: it appears only if the engine
 * was left alive to the very end of its own life, so its absence after a
 * deadline or an abort is the evidence that the child was really cut off.
 */
const marksIn = (root) => ({
  spawned: path.join(root, 'spawned'),
  ranToCompletion: path.join(root, 'ran-to-completion')
});

test('a stuck engine is cut off by a finite deadline instead of hanging', async () => {
  const root = scratch();
  const directory = path.join(root, 'store');
  populated(directory);
  const engines = engineRoot('deadline');
  const marks = marksIn(engines);
  const artifact = await stallingShellEngine(engines, marks);

  // The deadline sits between a cold start and the engine's own exit, so the
  // engine is certain to have reported itself before the deadline fires, and
  // the deadline is certain to be what ends the call.
  const began = process.hrtime.bigint(); // ns; unlike the date, it never goes back
  const error = await rejection(readVerifiedStore({
    directory, artifact, limits: { timeoutMs: STALL_DEADLINE_MS }
  }));
  const elapsed = Number(process.hrtime.bigint() - began) / 1e6; // ms, not rounded

  assert.ok(error instanceof StoreReadError, `expected a StoreReadError, got ${error}`);
  assert.equal(error.code, 'verification_unknown',
    'a deadline tells us nothing about the snapshot, so nothing is claimed');
  assert.equal(error.details.reason, 'timeout');
  assert.ok(fs.existsSync(marks.spawned), 'the engine must really have spawned');
  assert.ok(elapsed >= STALL_DEADLINE_MS,
    `the deadline must be honoured, not pre-empted: ${elapsed}ms`);
  assert.ok(elapsed < STALL_SLEEP_S * 1_000,
    `the call must end on its own deadline, before the engine's self-exit: ${elapsed}ms`);
});

test('a stuck engine is killed and reaped, not left behind', async () => {
  const root = scratch();
  const directory = path.join(root, 'store');
  populated(directory);
  const engines = engineRoot('reaped');
  const marks = marksIn(engines);
  const artifact = await stallingShellEngine(engines, marks);

  const began = Date.now();
  const error = await rejection(readVerifiedStore({
    directory, artifact, limits: { timeoutMs: STALL_DEADLINE_MS }
  }));
  const elapsed = Date.now() - began;

  assert.equal(error.details.reason, 'timeout');
  // Started: the engine recorded its own pid before anything was cut off.
  assert.ok(fs.existsSync(marks.spawned), 'the engine really ran');
  const pid = spawnedPid(marks);

  // Reaped: that exact process is already gone at the moment the rejection
  // arrives. `runRuntime` reaps before it reports, so a child that had merely
  // been abandoned would still be sitting in its `sleep` right now — seven
  // seconds of it left — and would answer signal 0. It does not.
  assert.equal(alive(pid), false,
    `the child ${pid} was cut off and collected, not left running to its own end`);
  assert.ok(elapsed < STALL_SLEEP_S * 1_000, `settlement must be bounded: ${elapsed}ms`);

  // And it stays gone: nothing was left to finish quietly afterwards.
  await settleAfter(250);
  assert.equal(alive(pid), false, 'no abandoned child outlived the call');
  assert.equal(fs.existsSync(marks.ranToCompletion), false,
    'the stalling engine answers nothing and completes nothing');
});

test('an engine over-writing its budget is stopped before the parent grows', async () => {
  const root = scratch();
  const directory = path.join(root, 'store');
  populated(directory);
  const engines = engineRoot('budget');
  const marks = marksIn(engines);
  const artifact = await floodEngine(engines, marks);

  // The engine writes a bounded 1 MiB; the caller's budget is deliberately
  // much smaller, so the cut-off is what ends the call — and even if it did
  // not, the total the engine can ever produce is 1 MiB.
  const error = await rejection(readVerifiedStore({
    directory, artifact, limits: { maxOutputBytes: 64 * 1024, timeoutMs: 30_000 }
  }));

  assert.ok(error instanceof StoreReadError, `expected a StoreReadError, got ${error}`);
  assert.equal(error.code, 'verification_unknown');
  assert.equal(error.details.reason, 'output_limit_exceeded',
    'the parent must stop collecting rather than grow with the child');
  assert.ok(FLOOD_BYTES > 64 * 1024, 'the fixture must really exceed the budget it is given');
  assert.ok(fs.existsSync(marks.spawned), 'the synthetic engine must really have run');
});

test('the default route carries a finite deadline and a finite budget', async () => {
  // The defaults are the contract: this route handles real store data, so it
  // must not inherit `runRuntime`'s "0 means no limit" default.
  assert.ok(Number.isInteger(ENGINE_LIMITS.timeoutMs) && ENGINE_LIMITS.timeoutMs > 0,
    'a default deadline must exist and be finite');
  assert.ok(Number.isInteger(ENGINE_LIMITS.maxOutputBytes) && ENGINE_LIMITS.maxOutputBytes > 0,
    'a default output budget must exist and be finite');
  assert.ok(ENGINE_LIMITS.maxOutputBytes > 64 * 1024 * 1024,
    'the budget must admit the largest store the reader itself permits');
});

test('a caller cannot disable the deadline or the budget', async () => {
  const root = scratch();
  const directory = path.join(root, 'store');
  populated(directory);
  const engines = engineRoot('nodisable');
  const marks = marksIn(engines);
  const artifact = await stallEngine(engines, marks);

  // 0 means "no limit" to `runRuntime`. Here it must not: a caller may tighten
  // or loosen a bound, never remove it.
  for (const limits of [{ timeoutMs: 0 }, { maxOutputBytes: 0 }, {}]) {
    const error = await rejection(readVerifiedStore({
      directory, artifact: { ...artifact, path: path.join(root, 'absent-engine') }, limits
    }));
    assert.ok(error instanceof StoreReadError, `${JSON.stringify(limits)}: got ${error}`);
  }
  const effective = effectiveLimits({ timeoutMs: 0, maxOutputBytes: 0 });
  assert.equal(effective.timeoutMs, ENGINE_LIMITS.timeoutMs, 'a zeroed deadline falls back');
  assert.equal(effective.maxOutputBytes, ENGINE_LIMITS.maxOutputBytes, 'a zeroed budget falls back');
});

test('a malformed limit is refused before the store is opened', async () => {
  const root = scratch();
  const directory = path.join(root, 'store');
  populated(directory);
  const before = census(directory);

  for (const limits of [{ timeoutMs: -1 }, { timeoutMs: 1.5 }, { nope: 1 }, 'tight']) {
    const error = await rejection(readVerifiedStore({ directory, artifact: ARTIFACT, limits }));
    assert.ok(error instanceof StoreReadError, `${JSON.stringify(limits)}: got ${error}`);
    assert.equal(error.code, 'invalid_argument', JSON.stringify(limits));
  }
  assert.deepStrictEqual([...census(directory).entries()].sort(), [...before.entries()].sort());
});

// ----------------------------------------- cancellation (Review MUST-3)

test('an abort landing after the spawn wins over the unsettled verification', async () => {
  const root = scratch();
  const directory = path.join(root, 'store');
  populated(directory);
  const engines = engineRoot('abort-reason');
  const marks = marksIn(engines);
  const artifact = await stallEngine(engines, marks);
  const control = new AbortController();
  const reason = new Error('cancelled while verifying');

  // A genuine in-flight abort, proven by a handshake rather than by a delay:
  // the abort is sent only once the engine itself has recorded that it is
  // running. A Node-based child writes this file reliably (measured —
  // `logs/ch-handshake.log`), so no sleep is standing in for readiness.
  const inFlight = readVerifiedStore({
    directory, artifact, signal: control.signal, limits: { timeoutMs: 30_000 }
  });
  const spawned = await until(() => fs.existsSync(marks.spawned), SELF_EXIT_MS);
  assert.ok(spawned, 'the engine must have reported itself running before the abort');
  control.abort(reason);

  const error = await rejection(inFlight);

  assert.strictEqual(error, reason,
    "the signal's own reason must be rethrown, not replaced by a verification verdict");
  assert.equal(error instanceof StoreReadError, false,
    "a cancellation is the caller's outcome, never a StoreReadError");
});

test('an in-flight abort reaps the child and claims no verification', async () => {
  const root = scratch();
  const directory = path.join(root, 'store');
  populated(directory);
  const engines = engineRoot('abort-reap');
  const marks = marksIn(engines);
  const artifact = await stallEngine(engines, marks);
  const control = new AbortController();

  const began = Date.now();
  const inFlight = readVerifiedStore({
    directory, artifact, signal: control.signal, limits: { timeoutMs: 30_000 }
  });
  assert.ok(await until(() => fs.existsSync(marks.spawned), SELF_EXIT_MS),
    'the engine must have reported itself running before the abort');
  control.abort();

  const error = await rejection(inFlight);
  const elapsed = Date.now() - began;

  assert.equal(error.name, 'AbortError', `a bare abort yields the default reason, got ${error?.name}`);
  assert.equal(error instanceof StoreReadError, false, 'not a verification verdict');
  assert.equal(fs.existsSync(marks.ranToCompletion), false,
    'the cancelled child was cut off, not left to finish');
  assert.ok(elapsed < SELF_EXIT_MS, `settlement must be bounded: ${elapsed}ms`);

  // Past the horizon at which an abandoned child would have completed.
  await settleAfter(SELF_EXIT_MS);
  assert.equal(fs.existsSync(marks.ranToCompletion), false,
    'no cancelled child survived to its own end');
});


// ------------------------------- unsettled stdio, from the real client (M9)
//
// These shapes used to be driven by a caller-supplied transport. That option is
// gone: `checkReport` pins `data` to the local snapshot, but `checks` comes
// from the reply, so a caller-supplied transport could hand back a fabricated
// "verified" report for a store no engine ever examined. A verification surface
// must not take its own verdict as an argument.
//
// So each shape is now produced by a real, bounded synthetic engine and travels
// the real `requestBatch` — the same path production uses.

/** A valid version-1 settlement frame for the one request this route sends. */
const frameFor = (snapshot) => JSON.stringify({
  version: 1,
  id: 'store-snapshot',
  result: { data: snapshot, checks: { op: 'snapshot', schemaVersion: 1 } }
});

/**
 * An engine that answers correctly, then leaves a short-lived grandchild
 * holding the inherited stdout open and exits.
 *
 * The runner sees `exit` without `close`, waits its own bounded moment,
 * detaches and reports `stdioDetached` — on which the real client throws
 * `RuntimeError('stdio_unsettled')`. That is the production path; no transport
 * is faked.
 *
 * The grandchild exits on its own well inside the test, so nothing is left
 * running and nothing writes without end.
 */
const detachingEngine = (root, marks, snapshot) => synthEngine(root, 'detaching-engine',
  `const fs = require('fs');\n`
  + `fs.writeFileSync(${JSON.stringify(marks.spawned)}, '1');\n`
  + `process.stdout.write(${JSON.stringify(frameFor(snapshot) + '\n')});\n`
  // A detached grandchild that inherits stdout and holds it briefly.
  + `const { spawn } = require('child_process');\n`
  + `const holder = spawn(process.execPath,\n`
  + `  ['-e', 'setTimeout(() => process.exit(0), ${HOLD_MS})'],\n`
  + `  { stdio: ['ignore', 1, 'ignore'], detached: true });\n`
  + `holder.unref();\n`
  + `process.exit(0);`);

/** Answers correctly, then exits non-zero: a dirty exit, fully drained. */
const dirtyExitEngine = (root, marks, snapshot) => synthEngine(root, 'dirty-exit-engine',
  `const fs = require('fs');\n`
  + `fs.writeFileSync(${JSON.stringify(marks.spawned)}, '1');\n`
  + `process.stdout.write(${JSON.stringify(frameFor(snapshot) + '\n')});\n`
  + `process.exit(9);`);

/**
 * Answers correctly, then leaves an unterminated tail behind and exits cleanly.
 *
 * The complete frame comes first, so the request really is settled; the partial
 * bytes after it are what make the read short. A lone *unterminated* frame
 * would be a different case — it is discarded undecoded, so no terminal
 * arrives at all and the reason is `no_terminal`, which the silent engine
 * already covers. Measured, not assumed (`logs/green-01.log`).
 */
const truncatingEngine = (root, marks, snapshot) => synthEngine(root, 'truncating-engine',
  `const fs = require('fs');\n`
  + `fs.writeFileSync(${JSON.stringify(marks.spawned)}, '1');\n`
  + `process.stdout.write(${JSON.stringify(frameFor(snapshot) + '\n')});\n`
  + `process.stdout.write('{"version":1,"id":"store-snapshot"');\n`
  + `process.exit(0);`);

/** Exits cleanly having said nothing at all: no terminal for the request. */
const silentEngine = (root, marks) => synthEngine(root, 'silent-engine',
  `const fs = require('fs');\n`
  + `fs.writeFileSync(${JSON.stringify(marks.spawned)}, '1');\n`
  + `process.exit(0);`);

test('a detached child from the real client is unknown, not an unavailable engine', async () => {
  const root = scratch();
  const directory = path.join(root, 'store');
  const { store } = populated(directory);
  const engines = engineRoot('stdio-unsettled');
  const marks = marksIn(engines);
  const artifact = await detachingEngine(engines, marks, store.snapshot());

  const error = await rejection(readVerifiedStore({
    directory, artifact, limits: { timeoutMs: 20_000 }
  }));

  assert.ok(fs.existsSync(marks.spawned), 'the engine must really have run');
  assert.ok(error instanceof StoreReadError, `expected a StoreReadError, got ${error}`);
  // The engine ran and may well have verified; we stopped listening. Telling a
  // caller "could not be run" invites the retry on another engine that B06-R
  // forbids.
  assert.equal(error.code, 'verification_unknown',
    'a short read is an unknown outcome, not an engine that could not be run');
  assert.equal(error.details.reason, 'stdio_unsettled');
});

test('the real client keeps the unsettled reasons apart', async () => {
  const root = scratch();
  const directory = path.join(root, 'store');
  const { store } = populated(directory);
  const snapshot = store.snapshot();
  const cases = [
    ['stdio_unsettled', detachingEngine],
    ['dirty_exit', dirtyExitEngine],
    ['truncated_output', truncatingEngine],
    ['no_terminal', silentEngine]
  ];

  for (const [reason, build] of cases) {
    const engines = engineRoot(`reason-${reason}`);
    const marks = marksIn(engines);
    const artifact = await build(engines, marks, snapshot);
    const error = await rejection(readVerifiedStore({
      directory, artifact, limits: { timeoutMs: 20_000 }
    }));
    assert.ok(fs.existsSync(marks.spawned), `${reason}: the engine must really have run`);
    assert.equal(error.code, 'verification_unknown', `${reason}: code`);
    assert.equal(error.details.reason, reason, `${reason}: reason`);
  }
});

test('a correct engine still verifies through the same real path', async () => {
  // The control. Every case above refuses, so without this they could all pass
  // merely because a synthetic engine is never believed. This one is believed.
  const root = scratch();
  const directory = path.join(root, 'store');
  const { store } = populated(directory);
  const snapshot = store.snapshot();
  const engines = engineRoot('answering');
  const marks = marksIn(engines);
  const artifact = await synthEngine(engines, 'answering-engine',
    `const fs = require('fs');\n`
    + `fs.writeFileSync(${JSON.stringify(marks.spawned)}, '1');\n`
    + `process.stdout.write(${JSON.stringify(frameFor(snapshot) + '\n')});\n`
    + `process.exit(0);`);

  const { snapshot: got, checks } = await readVerifiedStore({
    directory, artifact, limits: { timeoutMs: 20_000 }
  });

  assert.deepStrictEqual(got, snapshot);
  assert.equal(checks.op, 'snapshot');
});

test('readVerifiedStore accepts no transport from a caller', async () => {
  // The forgery that option allowed: `checks` is the engine's word for which
  // scopes were verified, so a caller-supplied transport could mint one for a
  // store nothing examined. An unknown option must be refused outright, not
  // silently ignored.
  const root = scratch();
  const directory = path.join(root, 'store');
  const { store } = populated(directory);
  const forged = {
    settlements: [{ id: 'store-snapshot', status: 'ok', resultText: JSON.stringify({
      data: store.snapshot(), checks: { op: 'snapshot', schemaVersion: 1, forged: true }
    }) }],
    truncated: false,
    exit: { code: 0, signal: null }
  };

  const error = await rejection(readVerifiedStore({
    directory, artifact: ARTIFACT, transport: async () => forged
  }));

  assert.ok(error instanceof StoreReadError, `expected a refusal, got ${error}`);
  assert.equal(error.code, 'invalid_argument',
    'an unknown option is refused, so a forged verdict cannot be smuggled in');
});
