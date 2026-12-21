// adapter/client.test.mjs — B06 upper private consumer.
//
// Fake-runner cases are pure (no child, no disk); exactly one case runs the
// real locally built Rust engine named by AIGENTRY_RUNTIME_BIN (absolute).

import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

import { digestFile, RuntimeError } from './runtime.mjs';
import { requestBatch } from './client.mjs';

/** A runner that returns canned child bytes; never spawns anything. */
const fakeRunner = (stdout, { code = 0, signal = null } = {}) => async () => ({
  code,
  signal,
  stdout: Buffer.from(stdout, 'utf8'),
  stderr: Buffer.alloc(0),
  canceled: false
});

const req = (id, payload) => ({ version: 1, id, op: 'echo', payload });
const frame = (o) => JSON.stringify(o) + '\n';
const secret = 'p4ssw0rd-do-not-echo';

const callFake = (requests, stdout, exit) =>
  requestBatch({ cwd: os.tmpdir(), requests, run: fakeRunner(stdout, exit) });

/** Await a call that must fail, and hand back the RuntimeError it threw. */
async function rejected(fn) {
  try {
    await fn();
  } catch (e) {
    assert.ok(e instanceof RuntimeError, `expected RuntimeError, got ${e}`);
    return e;
  }
  assert.fail('expected the call to reject');
}

test('a result is kept as its original bytes, so a big integer is not rounded', async () => {
  const big = '12345678901234567890123';
  const out = await callFake([req('a', 1)], `{"version":1,"id":"a","result":{"n":${big}}}\n`);
  assert.equal(out.settlements[0].resultText, `{"n":${big}}`);
  assert.notEqual(JSON.stringify(JSON.parse(`{"n":${big}}`)), `{"n":${big}}`);
});

test('a second terminal for the same id is a contract error, not a settlement', async () => {
  const stdout = frame({ version: 1, id: 'a', result: 1 }) + frame({ version: 1, id: 'a', result: 2 });
  const e = await rejected(() => callFake([req('a', secret)], stdout));
  assert.equal(e.code, 'duplicate_settlement');
  assert.ok(!JSON.stringify(e.details ?? {}).includes(secret), 'no private input in errors');
  assert.ok(!e.message.includes(secret));
});

test('a terminal for an id that was not requested is rejected', async () => {
  const stdout = frame({ version: 1, id: 'ghost', result: 1 });
  const e = await rejected(() => callFake([req('a', 1)], stdout));
  assert.equal(e.code, 'unknown_id');
});

test('an unterminated final line is never a settlement: that request is unknown', async () => {
  const stdout = frame({ version: 1, id: 'a', result: 1 }) + '{"version":1,"id":"b","result":2}';
  const out = await callFake([req('a', 1), req('b', 2)], stdout);
  assert.equal(out.truncated, true);
  assert.deepEqual(out.settlements.map((s) => [s.id, s.status]), [['a', 'ok'], ['b', 'unknown']]);
});

test('an unexpected exit leaves the missing request unknown and is never retried', async () => {
  let calls = 0;
  const out = await requestBatch({
    cwd: os.tmpdir(),
    requests: [req('a', 1), req('b', 2)],
    run: async (...args) => { calls += 1; return fakeRunner(frame({ version: 1, id: 'a', result: 1 }), { code: 1 })(...args); }
  });
  assert.equal(calls, 1);
  assert.equal(out.exit.code, 1);
  assert.deepEqual(out.settlements.map((s) => [s.id, s.status]), [['a', 'ok'], ['b', 'unknown']]);
  assert.equal(out.settlements[1].resultText, undefined);
});

test('result XOR error, and an error frame carries only the stable category', async () => {
  const both = frame({ version: 1, id: 'a', result: 1, error: 'x' });
  const e = await rejected(() => callFake([req('a', 1)], both));
  assert.equal(e.code, 'invalid_terminal');

  const out = await callFake([req('a', 1)], frame({ version: 1, id: 'a', error: 'unknown_op' }));
  assert.equal(out.settlements[0].status, 'error');
  assert.equal(out.settlements[0].error, 'unknown_op');
});

test('terminals out of requested order are rejected', async () => {
  const stdout = frame({ version: 1, id: 'b', result: 2 }) + frame({ version: 1, id: 'a', result: 1 });
  const e = await rejected(() => callFake([req('a', 1), req('b', 2)], stdout));
  assert.equal(e.code, 'out_of_order');
});

test('a version other than 1 in a terminal is rejected before use', async () => {
  const e = await rejected(
    () => callFake([req('a', 1)], frame({ version: 2, id: 'a', result: 1 })));
  assert.equal(e.code, 'unsupported_version');
});

test('real engine: two requests settle in order, once each, over one child', async () => {
  const bin = process.env.AIGENTRY_RUNTIME_BIN;
  assert.ok(bin && path.isAbsolute(bin), 'AIGENTRY_RUNTIME_BIN must be an absolute path');
  const artifact = {
    path: bin,
    platform: process.platform,
    arch: process.arch,
    sha256: await digestFile(bin)
  };
  const out = await requestBatch({
    artifact,
    cwd: os.tmpdir(),
    requests: [req('one', { s: '한글' }), req('two', null), { version: 1, id: 'three', op: 'nope', payload: 1 }]
  });
  assert.equal(out.truncated, false);
  assert.deepEqual(out.exit, { code: 0, signal: null });
  assert.deepEqual(out.settlements.map((s) => [s.id, s.status]),
    [['one', 'ok'], ['two', 'ok'], ['three', 'error']]);
  assert.equal(out.settlements[0].resultText, '{"s":"한글"}');
  assert.equal(out.settlements[1].resultText, 'null');
  assert.equal(out.settlements[2].error, 'unknown_op');
});

// ── second round: option smuggling, response encoding, escaped keys ──────────

/** A runner that returns canned child *bytes*, and records how it was called. */
const recordingRunner = (stdout, log = {}) => {
  const fn = async (opts) => {
    log.opts = opts;
    log.calls = (log.calls ?? 0) + 1;
    return { code: 0, signal: null, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0), canceled: false };
  };
  return [fn, log];
};

test('request bytes cannot be overridden, and no spawn knobs are smuggled through', async () => {
  const [run, log] = recordingRunner(frame({ version: 1, id: 'a', result: 1 }));
  const signal = AbortSignal.abort === undefined ? undefined : new AbortController().signal;
  const out = await requestBatch({
    cwd: os.tmpdir(),
    requests: [req('a', 1)],
    run,
    signal,
    input: 'OVERRIDE',
    argv: ['--not-mine'],
    env: { SECRET: secret },
    spawn: () => assert.fail('a caller-supplied spawn must never be used')
  });
  assert.equal(out.settlements[0].status, 'ok');
  assert.equal(log.opts.input, frame(req('a', 1)), 'the child reads the encoded requests, nothing else');
  assert.deepEqual(Object.keys(log.opts).sort(), ['artifact', 'cwd', 'input', 'signal']);
  assert.equal(log.opts.signal, signal, 'only an explicit AbortSignal is forwarded');
});

test('an invalid UTF-8 response byte is never a successful settlement', async () => {
  const bad = Buffer.concat([
    Buffer.from('{"version":1,"id":"a","result":"x'), Buffer.from([0xff]), Buffer.from('"}\n')
  ]);
  const [run] = recordingRunner(bad);
  const e = await rejected(() => requestBatch({ cwd: os.tmpdir(), requests: [req('a', 1)], run }));
  assert.equal(e.code, 'invalid_encoding');
  assert.ok(!e.message.includes(secret));
});

test('a result written under an escaped key still yields its original bytes', async () => {
  const [run] = recordingRunner('{"version":1,"id":"a","\\u0072esult":{"n":5}}\n');
  const out = await requestBatch({ cwd: os.tmpdir(), requests: [req('a', 1)], run });
  assert.deepEqual(out.settlements, [{ id: 'a', status: 'ok', resultText: '{"n":5}' }]);
});

test('real engine: a bad-version and a payload-less request settle as errors, never ok', async () => {
  const bin = process.env.AIGENTRY_RUNTIME_BIN;
  assert.ok(bin && path.isAbsolute(bin), 'AIGENTRY_RUNTIME_BIN must be an absolute path');
  const artifact = {
    path: bin, platform: process.platform, arch: process.arch, sha256: await digestFile(bin)
  };
  const out = await requestBatch({
    artifact,
    cwd: os.tmpdir(),
    requests: [
      { version: 2, id: 'ver', op: 'echo', payload: 1 },
      { version: 1, id: 'nopay', op: 'echo' },
      req('fine', 1)
    ]
  });
  assert.deepEqual(out.settlements.map((s) => [s.id, s.status, s.error]), [
    ['ver', 'error', 'unsupported_version'],
    ['nopay', 'error', 'invalid_request'],
    ['fine', 'ok', undefined]
  ]);
});

// ---------------------------------------------- opt-in limits pass-through
// The private consumer may hand per-call limits down, and nothing else: the
// default route and the shape it sends are unchanged when none are given.

/** A runner that records the one options object it was handed. */
const optionsRecorder = (seen) => async (options) => {
  seen.push(options);
  return { code: 0, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0),
    canceled: false };
};

test('limits: the default route is unchanged when no limits are given', async () => {
  const seen = [];
  await requestBatch({ cwd: os.tmpdir(), requests: [req('one', null)], run: optionsRecorder(seen) });
  assert.equal(seen.length, 1);
  assert.equal(Object.hasOwn(seen[0], 'limits'), false, 'no limits key on the default route');
  assert.deepEqual(Object.keys(seen[0]).sort(), ['artifact', 'cwd', 'input', 'signal']);
});

test('limits: given limits reach the runner unchanged, and nothing else does', async () => {
  const seen = [];
  const limits = { maxOutputBytes: 64, timeoutMs: 500 };
  await requestBatch({
    cwd: os.tmpdir(), requests: [req('one', null)], limits, run: optionsRecorder(seen),
    input: 'smuggled', argv: ['x'], env: { A: 'b' }, spawn: () => { throw new Error('no'); }
  });
  assert.deepEqual(seen[0].limits, limits);
  assert.deepEqual(Object.keys(seen[0]).sort(), ['artifact', 'cwd', 'input', 'limits', 'signal']);
  assert.equal(seen[0].input, frame(req('one', null)), 'request bytes still cannot be replaced');
});

test('limits: a malformed limit is refused on the real route before any spawn', async () => {
  const seen = [];
  const e = await rejected(() => requestBatch({
    cwd: os.tmpdir(), requests: [req('one', null)], limits: { timeoutMs: -1 },
    run: async (options) => { seen.push(options); throw new Error('must not run'); }
  }));
  assert.equal(e.code, 'invalid_argument');
  assert.equal(seen.length, 0, 'the child runner is never reached');
  assert.equal(e.message.includes('-1'), false);
});
