// E2E05 — disconnect and recover before the start, after receipt, and just
// after the result is stored.
//
// Spec: a completed task's external execution happens **once**, and when the
// outcome cannot be judged there are **zero** extra executions (C09-X, C02-R,
// G06-R).
//
// Highest surface that exists: the `records` adapter (`putRecord`), which is a
// real end-to-end path — it opens the store, asks the engine to verify the
// snapshot, and publishes. All three injection points are reachable through it
// with a synthetic store in a temporary directory.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { load, artifact, store, tmp, listing, ENGINE } from './_harness.mjs';

const { putRecord } = await load('runtime/adapter/records.mjs');
const ART = await artifact();

const change = (changeId, base, body = { title: 'dummy' }) => ({
  id: 'dummy-record',
  kind: 'task',
  source: 'current',
  changeId,
  base,
  body,
});

const put = (dir, options) =>
  putRecord({ directory: dir, artifact: ART, intent: 'fresh', ...options });

test('E2E05 step 1 — a disconnect before the start publishes nothing', async () => {
  const dir = tmp('e2e05-before');
  const target = path.join(dir, 'store');
  await store(target, 1);
  const before = listing(target);

  // The caller is gone before the call is made: an already-aborted signal.
  const signal = AbortSignal.abort();
  await assert.rejects(
    () => put(target, { change: change('change-dummy-2', 1), signal }),
    'an aborted request must not be carried out',
  );
  assert.deepEqual(listing(target), before, 'something was published anyway');
});

test('E2E05 step 2 — after the receipt, a repeat is duplicate, never a second write', async () => {
  const dir = tmp('e2e05-after');
  const target = path.join(dir, 'store');
  await store(target, 1);

  const first = await put(target, { change: change('change-dummy-2', 1) });
  assert.equal(first.verdict, 'applied', JSON.stringify(first));
  const afterFirst = listing(target);

  // The client never saw the receipt and asks again with the same change id.
  const again = await put(target, { change: change('change-dummy-2', 1), intent: 'resume-after-lost-response' });
  assert.equal(again.verdict, 'duplicate', JSON.stringify(again));
  assert.equal(again.receipt.digest, first.receipt.digest, 'a different receipt came back');
  assert.deepEqual(listing(target), afterFirst, 'the retry wrote a second time');
});

test('E2E05 step 3 — an unjudgeable outcome adds zero executions', async () => {
  const dir = tmp('e2e05-unjudgeable');
  const target = path.join(dir, 'store');
  await store(target, 1);
  const first = await put(target, { change: change('change-dummy-2', 1) });
  assert.equal(first.verdict, 'applied', JSON.stringify(first));
  const afterFirst = listing(target);

  // The store can no longer report a snapshot, so nothing can be judged.
  const entry = path.join(target, 'change-1', 'entry');
  assert.ok(fs.existsSync(entry), 'the store has an entry to damage');
  fs.writeFileSync(entry, 'not json at all', { mode: 0o600 });

  let answer = null;
  let caught = null;
  try {
    answer = await put(target, { change: change('change-dummy-3', 2) });
  } catch (error) {
    caught = error;
  }
  const outcome = JSON.stringify(answer ?? { error: String(caught) });
  assert.equal(
    /"verdict"\s*:\s*"applied"/.test(outcome),
    false,
    `an unjudgeable store must not apply: ${outcome}`,
  );
  assert.deepEqual(listing(target), afterFirst, 'a new slot appeared anyway');
});

test('E2E05 step 4 — the same change id with different content is refused, never merged', async () => {
  const dir = tmp('e2e05-conflict');
  const target = path.join(dir, 'store');
  await store(target, 1);
  const first = await put(target, { change: change('change-dummy-2', 1, { title: 'first' }) });
  assert.equal(first.verdict, 'applied', JSON.stringify(first));
  const afterFirst = listing(target);

  let caught = null;
  try {
    await put(target, { change: change('change-dummy-2', 1, { title: 'second' }), intent: 'resume-after-lost-response' });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, 'two bodies under one change id must not both land');
  assert.deepEqual(listing(target), afterFirst, 'the conflicting body was written');
});

// Not reachable offline, not simulated:
//   * the *external execution* half (a real tool run behind the task) —
//     missing: a real provider or Telepty daemon. What is reachable here is
//     the durable-write half, which is where "exactly once" is decided.

// ── J8 · a step c2d makes measurable ───────────────────────────────────────
//
// Spec (E2E05): "when the verdict cannot be reached, zero further executions".
// Until c2d a request whose shape was unusable still started the engine before
// being refused, so the disconnect window included a child that never needed
// to exist. Now the refusal happens first and nothing is started at all.
test('E2E05 step 6 — an unusable request starts nothing before it is refused', async () => {
  const dir = tmp('e2e05-nochild');
  const records = path.join(dir, 'records');
  fs.mkdirSync(records, { mode: 0o700 });
  const marker = path.join(dir, 'child-ran');
  const wrapper = path.join(dir, 'recording-engine');
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh\necho started >> ${JSON.stringify(marker)}\nexec ${JSON.stringify(ENGINE)} "$@"\n`,
  );
  fs.chmodSync(wrapper, 0o700);
  const { digestFile } = await load('runtime/adapter/runtime.mjs');
  const recording = Object.freeze({
    path: wrapper,
    platform: process.platform,
    arch: process.arch,
    sha256: await digestFile(wrapper),
  });

  const holed = [1, 2, 3];
  delete holed[1];
  const { putRecord } = await load('runtime/adapter/records.mjs');
  await assert.rejects(
    putRecord({
      directory: records,
      artifact: recording,
      intent: 'fresh',
      change: {
        id: 'dummy-record',
        kind: 'task',
        source: 'current',
        changeId: 'change-dummy-holed',
        base: 0,
        body: { title: 'dummy', items: holed },
      },
    }),
  );
  assert.equal(fs.existsSync(marker), false, 'a child ran before the shape was refused');
  assert.deepEqual(listing(records), [], 'the refused request left something behind');
});
