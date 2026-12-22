// E2E03 — a unique request to one prepared provider, plus a variant where the
// connection drops.
//
// Spec: the work and its result are tied to **that attempt only**, and a start
// signal alone is never success (C05-N, C06-B, D03-R).
//
// Highest surface that exists: the `provider-result` and `session-check` ops.
// A real provider is not reachable offline; what is reachable is the rule that
// decides whether a result belongs to this attempt, which is the part the
// journey is actually about.

import test from 'node:test';
import assert from 'node:assert/strict';
import { op } from './_harness.mjs';

const TASK = 'task-dummy';
const MINE = 'attempt-dummy-1';
const THEIRS = 'attempt-dummy-2';
const RECEIPT = 'receipt-dummy';

/**
 * The evidence `provider-result` is given: who asked, and the frames that came
 * back. `terminal` is the only frame that carries a completed run, and it
 * names the attempt it is about — which is the rule this journey tests.
 */
function evidence(events, attempt = MINE) {
  return { task: TASK, attempt, provider: 'provider-dummy', events };
}

const ack = () => ({ kind: 'ack', receipt: RECEIPT });
const terminal = (task = TASK, attempt = MINE) => ({
  kind: 'terminal',
  receipt: RECEIPT,
  task,
  attempt,
});

test('E2E03 step 2 — a start signal alone is not success', () => {
  const startedOnly = op('provider-result', evidence([ack()]));
  const settled = op('provider-result', evidence([ack(), terminal()]));
  assert.ok(startedOnly.result, `the premise: an ack is read: ${JSON.stringify(startedOnly)}`);
  assert.ok(settled.result, JSON.stringify(settled));
  assert.notDeepEqual(
    startedOnly.result,
    settled.result,
    'an acknowledged start answered as a completed run',
  );
  const text = JSON.stringify(startedOnly.result);
  assert.equal(
    /"(ok|success|completed|complete)"\s*:\s*true/.test(text),
    false,
    `a started-only run reported success: ${text}`,
  );
});

test('E2E03 step 1 — a result is tied to the attempt that asked for it', () => {
  const own = op('provider-result', evidence([ack(), terminal(TASK, MINE)], MINE));
  // The same frames, but the terminal names another attempt: it is not this
  // attempt's result, whatever it claims.
  const foreign = op('provider-result', evidence([ack(), terminal(TASK, THEIRS)], MINE));
  assert.ok(own.result, JSON.stringify(own));
  assert.notDeepEqual(
    own.result,
    foreign.result ?? foreign,
    `a result for another attempt was accepted as this one's: ${JSON.stringify(foreign)}`,
  );
});

test('E2E03 step 3 — a dropped connection is undetermined, never a success', () => {
  // The variant the spec asks for: nothing came back at all.
  const dropped = op('provider-result', evidence([]));
  assert.ok(dropped.result, JSON.stringify(dropped));
  const text = JSON.stringify(dropped.result);
  assert.equal(
    /"(ok|success|completed|complete)"\s*:\s*true/.test(text),
    false,
    `a dropped connection reported success: ${text}`,
  );
  // And it is a different answer from a run that did come back.
  const settled = op('provider-result', evidence([ack(), terminal()]));
  assert.notDeepEqual(dropped.result, settled.result, 'silence answered as a result');
});

// Not reachable offline, not simulated:
//   * preparing a real provider and sending it a unique request — missing: a
//     real external provider (and credentials), which this scope forbids;
//   * the D03 keystroke half against a live session — missing: a real Telepty
//     daemon. The same rule is covered against the engine in the crate suite
//     (`tests/j6_host12.rs`), which is a unit surface, not this journey's.
