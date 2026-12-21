// Integration tests: adapter/runtime.mjs driving the REAL locally built Rust
// engine (engine/src/wire.rs). node --test, node built-ins only, no network,
// no shell, no download. The caller must name the artifact explicitly:
//
//   AIGENTRY_RUNTIME_BIN=<absolute path to the built aigentry-runtime>
//
// The digest is computed here with digestFile: these tests verify the wrapper
// against bytes the caller already built, they are not a supply-chain check.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

import { runRuntime, encodeFrame, digestFile, RuntimeError } from './runtime.mjs';

const BIN = process.env.AIGENTRY_RUNTIME_BIN;
assert.ok(
  typeof BIN === 'string' && path.isAbsolute(BIN),
  'set AIGENTRY_RUNTIME_BIN to the absolute path of the built engine binary'
);

const artifact = {
  path: BIN,
  platform: process.platform,
  arch: process.arch,
  sha256: await digestFile(BIN)
};

/** Parse the engine's JSON-lines stdout into one object per settled request. */
const frames = (res) =>
  res.stdout.toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

// ------------------------------------------------------------------- B06
test('B06: four requests on one stdin settle in order, one terminated frame each', async () => {
  let spawnCount = 0;
  const { spawn } = await import('node:child_process');
  const input = [
    { version: 1, id: 'r1', op: 'echo', payload: { k: [1, 'two', null] } },
    { version: 1, id: 'r2', op: 'ready', payload: { tasks: [{ id: 't1', status: 'open', dependsOn: [] }] } },
    { version: 1, id: 'r3', op: 'no-such-op', payload: null },
    { version: 1, id: 'r4', op: 'diagnose', payload: { components: [] } }
  ].map(encodeFrame).join('');

  const res = await runRuntime({
    artifact, argv: [], cwd: os.tmpdir(), input,
    spawn: (...a) => { spawnCount += 1; return spawn(...a); }
  });

  assert.equal(spawnCount, 1, 'exactly one child, no retry and no second engine');
  assert.equal(res.code, 0);
  assert.equal(res.signal, null);
  assert.equal(res.canceled, false);
  assert.equal(res.stderr.toString('utf8'), '');
  // Every settlement is a whole line: the last byte of stdout is a newline.
  assert.equal(res.stdout.at(-1), 0x0a);

  const out = frames(res);
  assert.equal(out.length, 4, 'one terminal frame per request, never two');
  assert.deepEqual(out.map((f) => f.id), ['r1', 'r2', 'r3', 'r4']);
  assert.deepEqual(out.map((f) => f.version), [1, 1, 1, 1]);
  // Terminal shape: exactly one of result / error on each frame.
  for (const f of out) {
    assert.equal(('result' in f) !== ('error' in f), true, JSON.stringify(f));
  }
  assert.deepEqual(out[0].result, { k: [1, 'two', null] });
  assert.deepEqual(out[1].result, { kind: 'ready', ready: ['t1'] });
  assert.equal(out[2].error, 'unknown_op');
  assert.equal(out[3].result.doctorExit, 0);
});

test('B06: a repeated id settles once as duplicate_id and runs no handler twice', async () => {
  const frame = encodeFrame({ version: 1, id: 'same', op: 'echo', payload: 'first' });
  const again = encodeFrame({ version: 1, id: 'same', op: 'echo', payload: 'second' });
  const res = await runRuntime({ artifact, argv: [], cwd: os.tmpdir(), input: frame + again });
  const out = frames(res);
  assert.equal(res.code, 0);
  assert.deepEqual(out, [
    { version: 1, id: 'same', result: 'first' },
    { version: 1, id: 'same', error: 'duplicate_id' }
  ]);
});

// -------------------------------------------------------------- defect D1
// encodeFrame is documented as "one JSON-lines frame". JSON.stringify answers
// `undefined` for an unencodable value and silently drops an unencodable
// member, so the wrapper could hand the engine a line that is not a frame at
// all. Observed against the real engine before the fix:
//   encodeFrame(undefined)                      -> "undefined\n"
//     → {"version":1,"id":null,"error":"invalid_json"}   (unsettleable: id null)
//   encodeFrame({...,payload:undefined})        -> '{"version":1,"id":"x","op":"echo"}\n'
//     → the engine's omitted-payload shape error, from a caller that wrote one.
// A frame that cannot be encoded must be refused by the wrapper, before spawn.

test('D1: encodeFrame refuses a value JSON cannot encode instead of writing "undefined"', () => {
  for (const bad of [undefined, () => {}, Symbol('s')]) {
    assert.throws(() => encodeFrame(bad),
      (e) => e instanceof RuntimeError && e.code === 'invalid_argument');
  }
});

test('D1: encodeFrame refuses a frame whose member would silently vanish', () => {
  assert.throws(
    () => encodeFrame({ version: 1, id: 'x', op: 'echo', payload: undefined }),
    (e) => e instanceof RuntimeError && e.code === 'invalid_argument'
  );
});

test('D1: no unencodable line ever reaches the engine, and valid frames are unchanged', async () => {
  let spawnCount = 0;
  assert.throws(() => runRuntime({
    artifact, argv: [], cwd: os.tmpdir(), input: encodeFrame(undefined),
    spawn: () => { spawnCount += 1; }
  }));
  assert.equal(spawnCount, 0, 'the bad frame is refused before any child exists');

  const good = encodeFrame({ version: 1, id: 'ok', op: 'echo', payload: null });
  assert.equal(good, '{"version":1,"id":"ok","op":"echo","payload":null}\n');
  const res = await runRuntime({ artifact, argv: [], cwd: os.tmpdir(), input: good });
  assert.deepEqual(frames(res), [{ version: 1, id: 'ok', result: null }]);
});
