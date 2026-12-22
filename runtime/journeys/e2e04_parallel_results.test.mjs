// E2E04 — A and B write different results, C needs both, plus a shared-file
// conflict.
//
// Spec: the independent tasks run at the same time, C starts only after
// verification, a conflicting target has a single writer, and a missing result
// is never treated as complete (C03-N, C04-B, H06-X).
//
// **What this journey ran into.** The scheduler this journey is about is
// `ownership.rs` (h6e), and it has **no route in the engine's op table** — no
// op, so no adapter and no product command. `handoff-next`, the nearest op, is
// only a *status transition* query (`transport::allowed_targets`) and holds no
// reservations, no targets and no results. `src/lib.rs` says so itself for the
// neighbouring modules: "route() above offers no op for either module".
//
// So the single-writer rule, the "C after both" rule and the missing-result
// rule are **not reachable at any surface** today. They are covered as unit
// facts in the crate suite (`tests/j5_ownership.rs`, `tests/role_delivery.rs`)
// — a library surface, not this journey's. Nothing below simulates them.
//
// What *is* reachable is the transition legality the handoff half rests on.

import test from 'node:test';
import assert from 'node:assert/strict';
import { op } from './_harness.mjs';

const STATUSES = ['pending', 'claimed', 'executing', 'completed', 'failed'];

test('E2E04 step 2a — every modelled status answers with its own successors', () => {
  const seen = new Map();
  for (const status of STATUSES) {
    const answer = op('handoff-next', { status });
    assert.ok(answer.result, `${status}: ${JSON.stringify(answer)}`);
    assert.ok(Array.isArray(answer.result.next), JSON.stringify(answer.result));
    for (const target of answer.result.next) {
      assert.ok(STATUSES.includes(target), `${status} → unknown ${target}`);
    }
    seen.set(status, answer.result.next.join(','));
  }
  // A terminal status is terminal: nothing follows a completed handoff.
  assert.equal(seen.get('completed'), '', `completed must be terminal: ${seen.get('completed')}`);
});

test('E2E04 step 2b — a status the transport does not model is refused', () => {
  for (const status of ['done', 'Completed', 'COMPLETED', 'in-progress', '']) {
    const answer = op('handoff-next', { status });
    assert.equal(answer.error, 'unknown_status', `${status}: ${JSON.stringify(answer)}`);
  }
  // And a missing status is its own shape error, not an invented default.
  assert.equal(op('handoff-next', {}).error, 'status_must_be_string');
});

test('E2E04 step 2c — asking never writes and never advances anything', () => {
  // Pure query: the same question twice gives the same answer, and no state
  // follows from having asked.
  const first = op('handoff-next', { status: 'claimed' });
  const second = op('handoff-next', { status: 'claimed' });
  assert.deepEqual(first, second, 'asking advanced the handoff');
});

// Not reachable today, not simulated (see the note above):
//   * A and B holding two different targets at once, and C starting only after
//     both are verified — missing: an engine op for the ownership scheduler,
//     then an adapter, then a product command;
//   * one conflicting target having a single writer — same missing piece;
//   * a missing result not counting as complete — same missing piece;
//   * genuine concurrency — missing: a second process or machine.
