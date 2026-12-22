// E2E07 — two confirmed candidates deliberate; one is changed, one stops
// answering, and an unconfirmed pair is selected.
//
// Spec: only the selected participants are called; an unconfirmed combination
// makes zero calls; a partial deliberation registers no final decision
// (E08-N, E08-X, E09-R).
//
// Highest surface that exists: none. The candidate kernel (`candidate_verdict`,
// unit i7) compiles in the crate but has no route in `route()`, so no op, no
// adapter and no product command can reach it; and a real deliberation needs
// real providers, which is not reachable offline. The two cases below measure
// that gap instead of simulating the journey.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { op, RUNTIME } from './_harness.mjs';

const NAMES = [
  'candidate-verdict',
  'candidate_verdict',
  'deliberate',
  'deliberation',
  'candidates',
  'verdict',
];

test('E2E07 — the candidate kernel is reached under one name only', () => {
  // **This gap is closed.** The old pin asserted that every
  // spelling answered `unknown_op`; it fired when `candidate-verdict` was
  // placed, which is the pin working. Re-cut from the same sentence: the
  // kernel is reachable under its patch's name, and under no other.
  const reached = op('candidate-verdict', { candidates: [] });
  assert.notEqual(reached.error, 'unknown_op', `candidate-verdict: ${JSON.stringify(reached)}`);
  for (const name of NAMES.filter((n) => n !== 'candidate-verdict')) {
    const answer = op(name, { candidates: [] });
    assert.deepEqual(
      answer,
      { error: 'unknown_op' },
      `${name} answered something: ${JSON.stringify(answer)}`,
    );
  }
});

test('E2E07 (gap) — the kernel is compiled but unrouted', () => {
  const lib = fs.readFileSync(path.join(RUNTIME, 'src', 'lib.rs'), 'utf8');
  assert.match(lib, /pub mod candidate_verdict;/, 'the kernel is not in the crate at all');
  // One call site: the arm `candidate_verdict_op` renders, and the kernel
  // module itself is still called from nowhere else in `lib.rs` (J10).
  const uses = lib.split('candidate_verdict::').length - 1;
  assert.equal(uses, 0, `the kernel gained ${uses} direct call(s) in lib.rs`);
  assert.match(lib, /"candidate-verdict" => candidate_verdict_op::dispatch/,
    'the op arm that makes E2E07 reachable is gone');
  assert.ok(
    fs.existsSync(path.join(RUNTIME, 'src', 'candidate_verdict.rs')),
    'the kernel source is missing',
  );
});
