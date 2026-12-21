// B05-N / B05-B / B05-R — the Logger's synchronous query contract, the empty
// sample, and receiver restart, on the staged cached candidate archive.
//
// Same boundaries as `exports.test.mjs`: cached archive at `in/sdk`, not a
// published or installed package; pure imports of modules whose top level was
// read and found side-effect free; no install, script, network, credential,
// host call or user state.
//
// One extra precaution matters here. `paths.telemetryDir(base)` defaults to
// `join(homedir(), '.aigentry', 'telemetry')`, so a call with no `baseDir`
// would write into the real user's telemetry directory. **Every** emit, receive
// and query below passes an explicit `baseDir` under this test's own 0700
// scratch, and the dummy-only payloads never leave it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';

const FIXTURE = process.env.AIGENTRY_SDK_FIXTURE;
assert.ok(FIXTURE, 'AIGENTRY_SDK_FIXTURE must name the staged fixture root');

const SCRATCH = process.env.AIGENTRY_SAFE_SCRATCH ?? process.env.TMPDIR;
assert.ok(SCRATCH, 'a private scratch directory is required: nothing writes to $HOME');

const LOGGER = '@dmsdc-ai/aigentry-logger';

async function importFrom(project, spec) {
  const anchor = pathToFileURL(join(FIXTURE, 'projects', project, 'anchor.mjs')).href;
  const { load } = await import(anchor);
  return load(spec);
}

/// A fresh private telemetry base. Never `$HOME`, never reused, never removed.
function base(label) {
  const dir = mkdtempSync(join(SCRATCH, `sdk-${label}-`));
  mkdirSync(dir, { recursive: true });
  return dir;
}

/// A minimal valid event. Dummy values only — no real session, task, host or
/// identity, and nothing derived from this machine.
///
/// The shape is taken from the package's own
/// `dist/contracts/telemetry-event.schema.json`, read after my first attempt was
/// refused: `schema_version` is the *string* `"1"`, `kind` is one of a fixed
/// enum, `session_id` and `payload` are required, `emitter` is a write *option*
/// and not a field of the event, and `additionalProperties` is false. Tests
/// therefore mark events with `correlation_id`, which the schema does allow.
function dummyEvent(over = {}) {
  return {
    schema_version: '1',
    kind: 'evidence',
    session_id: 'sid-dummy-1',
    role: 'tester',
    emitted_at: '2026-01-01T00:00:00.000Z',
    payload: { note: 'dummy' },
    ...over,
  };
}

// ── B05-N: query is synchronous, in two independent projects ────────────────

test('B05-N query returns rows, matched and scanned with no await, in both projects', async () => {
  for (const project of ['p1', 'p2']) {
    const { emit } = await importFrom(project, `${LOGGER}/emit`);
    const { query } = await importFrom(project, `${LOGGER}/query`);
    const baseDir = base(`n-${project}`);

    emit(dummyEvent({ correlation_id: 'dummy-a' }), { baseDir, emitter: 'dummy-emitter' });
    emit(dummyEvent({ correlation_id: 'dummy-b' }), { baseDir, emitter: 'dummy-emitter' });

    // The contract under test: the *returned value itself* carries the three
    // fields. No await, no `.then`, no thenable — a Promise-returning
    // replacement would fail here even if awaiting it gave the same data.
    const result = query({ baseDir });
    assert.equal(typeof result.then, 'undefined', `${project}: query must not return a thenable`);
    assert.ok(Array.isArray(result.rows), `${project}: rows`);
    assert.equal(result.matched, 2, `${project}: matched`);
    assert.equal(result.scanned, 2, `${project}: scanned`);
    assert.deepEqual(result.rows.map((r) => r.correlation_id).sort(), ['dummy-a', 'dummy-b']);
    assert.equal(result.matched, result.rows.length, `${project}: matched counts the rows`);
  }
});

test('B05-N parallel callers do not mix their options or their roots', async () => {
  // 상태와 복구: options and work roots must not be shared between concurrent
  // calls. Two bases are filled with different events and queried in the same
  // tick; each answer must be about its own base only.
  const { emit } = await importFrom('p1', `${LOGGER}/emit`);
  const { query } = await importFrom('p1', `${LOGGER}/query`);
  const left = base('n-left');
  const right = base('n-right');

  emit(dummyEvent({ kind: 'evidence' }), { baseDir: left, emitter: 'dummy-left' });
  for (let i = 0; i < 3; i += 1) {
    emit(dummyEvent({ kind: 'error' }), { baseDir: right, emitter: 'dummy-right' });
  }

  const a = query({ baseDir: left });
  const b = query({ baseDir: right });
  assert.deepEqual([a.matched, b.matched], [1, 3]);
  assert.deepEqual(a.rows.map((r) => r.kind), ['evidence']);
  assert.equal(b.rows.every((r) => r.kind === 'error'), true);
  // Filtering is per call, not sticky state on the module.
  assert.equal(query({ baseDir: right, kind: 'evidence' }).matched, 0);
  assert.equal(query({ baseDir: right }).matched, 3, 'the filtered call left nothing behind');
});

// ── B05-B: the empty sample ─────────────────────────────────────────────────

test('B05-B an empty directory answers with the same synchronous shape', async () => {
  const { query } = await importFrom('p1', `${LOGGER}/query`);
  const baseDir = base('b-empty');
  assert.deepEqual(readdirSync(baseDir), [], 'precondition: the sample is empty');

  const result = query({ baseDir });
  assert.equal(typeof result.then, 'undefined', 'still synchronous when there is nothing');
  assert.deepEqual(result, { rows: [], matched: 0, scanned: 0 });
});

test('B05-B a base directory that does not exist is still not an exception', async () => {
  const { query } = await importFrom('p1', `${LOGGER}/query`);
  const baseDir = join(base('b-missing'), 'never-created');
  assert.equal(existsSync(baseDir), false, 'precondition');
  // Characterization: absence reads as emptiness here, and nothing is created
  // by asking. Pinned because "query creates its own directory" would be a
  // behaviour change a caller could not see any other way.
  assert.deepEqual(query({ baseDir }), { rows: [], matched: 0, scanned: 0 });
  assert.equal(existsSync(baseDir), false, 'a read must not create the directory');
});

test('B05-B emit returns undefined and writes exactly one line', async () => {
  const { emit } = await importFrom('p1', `${LOGGER}/emit`);
  const { query } = await importFrom('p1', `${LOGGER}/query`);
  const baseDir = base('b-emit');

  const returned = emit(dummyEvent(), { baseDir, emitter: 'dummy-emitter' });
  assert.equal(returned, undefined, 'emit reports nothing back');

  const files = readdirSync(baseDir);
  assert.equal(files.length, 1, 'one emitter, one day, one file');
  const lines = readFileSync(join(baseDir, files[0]), 'utf8').split('\n').filter(Boolean);
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).kind, 'evidence');
  assert.equal(query({ baseDir }).matched, 1);
});

test('B05-B emit rejects an invalid event synchronously and writes nothing', async () => {
  const { emit, EmitValidationError } = await importFrom('p1', `${LOGGER}/emit`);
  const baseDir = base('b-invalid');

  assert.throws(
    () => emit({ not: 'an event' }, { baseDir, emitter: 'dummy-emitter' }),
    (e) => {
      assert.ok(e instanceof EmitValidationError, `expected EmitValidationError, got ${e}`);
      return true;
    },
  );
  assert.deepEqual(readdirSync(baseDir), [], 'a refused event leaves no file behind');
});

// ── B05-R: receiver restart ─────────────────────────────────────────────────

/// A receiver run over an in-memory stream. No socket, no pipe to any other
/// process, no host: the "receiver" is a stream this test owns.
function streamOf(lines) {
  return Readable.from(lines.map((l) => `${l}\n`));
}

test('B05-R a failed line is not retried, and a new receiver re-delivers nothing', async () => {
  const { receive } = await importFrom('p1', `${LOGGER}/receive`);
  const baseDir = base('r-restart');
  const rejected = [];
  const stderr = (line) => rejected.push(line);

  // First receiver: one good line, one that fails the schema.
  const first = await receive({
    input: streamOf([JSON.stringify(dummyEvent({ correlation_id: 'dummy-first' })), '{"not":"an event"}']),
    emitter: 'dummy-emitter',
    baseDir,
    stderr,
  });
  assert.deepEqual(
    { accepted: first.acceptedCount, rejected: first.rejectedCount },
    { accepted: 1, rejected: 1 },
  );
  assert.equal(rejected.length, 1, 'the failure was reported exactly once');

  // Explicitly opening a NEW receiver must not replay the earlier call: the
  // failed line is gone unless the caller sends it again, and the accepted one
  // is not delivered twice.
  const second = await receive({
    input: streamOf([]),
    emitter: 'dummy-emitter',
    baseDir,
    stderr,
  });
  assert.deepEqual(
    { accepted: second.acceptedCount, rejected: second.rejectedCount },
    { accepted: 0, rejected: 0 },
    'a new receiver starts empty: nothing is auto-redelivered',
  );
  assert.equal(rejected.length, 1, 'and the old failure is not re-reported');

  const { query } = await importFrom('p1', `${LOGGER}/query`);
  const after = query({ baseDir });
  assert.equal(after.matched, 1, 'exactly one event was ever stored');
  assert.deepEqual(after.rows.map((r) => r.correlation_id), ['dummy-first']);
});

test('B05-R two receivers over the same base do not duplicate a subscriber', async () => {
  const { receive } = await importFrom('p1', `${LOGGER}/receive`);
  const { query } = await importFrom('p1', `${LOGGER}/query`);
  const baseDir = base('r-dup');
  const drop = () => {};

  // Each receiver consumes its own stream. Running a second one is not
  // "subscribing twice" to the first one's input: one line in, one row stored.
  await receive({
    input: streamOf([JSON.stringify(dummyEvent({ correlation_id: 'dummy-one' }))]),
    emitter: 'dummy-emitter',
    baseDir,
    stderr: drop,
  });
  await receive({ input: streamOf([]), emitter: 'dummy-emitter', baseDir, stderr: drop });
  await receive({ input: streamOf([]), emitter: 'dummy-emitter', baseDir, stderr: drop });

  const result = query({ baseDir });
  assert.equal(result.matched, 1, 'no duplicate subscriber, no duplicate row');
  assert.equal(result.scanned, 1);
});

test('B05-R receive is the only asynchronous one, and it resolves to counts', async () => {
  const { receive } = await importFrom('p2', `${LOGGER}/receive`);
  const baseDir = base('r-shape');
  const pending = receive({
    input: streamOf([JSON.stringify(dummyEvent())]),
    emitter: 'dummy-emitter',
    baseDir,
    stderr: () => {},
  });
  // It really is a Promise — the spec forbids replacing a synchronous API with
  // async IPC, and equally forbids pretending this one is synchronous.
  assert.equal(typeof pending.then, 'function');
  const counts = await pending;
  assert.deepEqual(Object.keys(counts).sort(), ['acceptedCount', 'rejectedCount']);
});
