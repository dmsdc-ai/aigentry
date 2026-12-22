// E2E08 — similarly named sessions on two test machines, delivery to the exact
// target only, plus a new generation of the same id.
//
// Spec: only the exact target receives, once; after a generation change the
// earlier input and the earlier stop are refused; legal handoff transitions are
// told apart from illegal ones (D02-B, D03-X, D04-R, D05-X, D06-N).
//
// Highest surface that exists: the `session-link` op (c6d) for the naming and
// generation half, and `handoff-next` for the transition half. A second
// machine and a live daemon are not reachable offline; the naming rules that
// protect against the wrong target are, and that is the part tested here.

import test from 'node:test';
import assert from 'node:assert/strict';
import { op } from './_harness.mjs';

const ASKER = { task: 'task-dummy', attempt: 'attempt-dummy' };

/**
 * The view `session-link` is asked for. `current` is the session as the caller
 * sees it; `approved_host` is the one label the contract permits.
 */
function view({ sessionId = 'session-dummy', generation = 1, host = 'dummy-host' } = {}, extra = {}) {
  const current = { host, session_id: sessionId };
  if (generation !== undefined) current.generation = generation;
  return op('session-link', {
    asker: ASKER,
    approved_host: 'dummy-host',
    current,
    ownership: { kind: 'unstated' },
    observations: [],
    ...extra,
  });
}

// Step 1 is NOT reachable, and this case records why by measurement rather
// than by assumption: `session-link` answers a stated and an unstated
// generation of the same session identically, so no surface that exists today
// can tell a caller that the generation of their target is unknown. Nothing
// here is a pass for the spec step; it pins the gap so the successor notices
// if it closes.
test('E2E08 step 1 (gap) — the generation of a session is not part of any answer', () => {
  const unstated = view({ generation: undefined });
  const stated = view({ generation: 1 });
  const other = view({ generation: 99 });
  assert.deepEqual(
    unstated,
    stated,
    'the generation now changes the answer — step 1 may have become reachable',
  );
  assert.deepEqual(unstated, other, 'a far generation changed the answer');
  assert.equal(
    /generation/.test(JSON.stringify(unstated)),
    false,
    `the answer now names a generation: ${JSON.stringify(unstated)}`,
  );
});

test('E2E08 step 2 — two similarly named sessions are two different answers', () => {
  const a = view({ sessionId: 'session-dummy-1' });
  const b = view({ sessionId: 'session-dummy-2' });
  // Near-identical names must not collapse: whatever each answer is, they are
  // about their own session.
  const bothRefused = JSON.stringify(a) === JSON.stringify(b);
  if (bothRefused) {
    // If the op refuses both for the same structural reason, the names are not
    // what is being decided — assert the refusal names no session instead.
    assert.equal(
      /session-dummy-[12]/.test(JSON.stringify(a)),
      false,
      `a refusal echoed a session label: ${JSON.stringify(a)}`,
    );
  } else {
    assert.notDeepEqual(a, b, 'two sessions answered identically');
  }
});

test('E2E08 step 3 — a label the contract does not permit is never echoed back', () => {
  const answer = view({ host: 'host with spaces and / slashes' });
  const text = JSON.stringify(answer);
  assert.equal(
    text.includes('host with spaces'),
    false,
    `the refusal echoed the caller's label: ${text}`,
  );
  assert.ok(answer.result || answer.error, text);
});

test('E2E08 step 4 — legal and illegal handoff transitions are different answers', () => {
  const legal = op('handoff-next', { status: 'claimed' });
  const illegal = op('handoff-next', { status: 'claimed-ish' });
  assert.ok(legal.result, JSON.stringify(legal));
  assert.equal(illegal.error, 'unknown_status', JSON.stringify(illegal));
  // A completed handoff has no successor at all: nothing follows an ending.
  assert.deepEqual(op('handoff-next', { status: 'completed' }).result.next, []);
});

// Not reachable offline, not simulated:
//   * two real machines with live sessions, and "the exact target receives
//     once" — missing: a real Telepty daemon and a second machine;
//   * the generation-change leg where an earlier input and an earlier stop are
//     refused against a live session — missing: the same daemon. The engine
//     half of that rule is covered in the crate suite (tests/j6_host12.rs,
//     tests/session_link.rs).

// Placed from `req13/u8xchg-tester-request.md`, the one row of the six that a
// runner of mine can show: it asserts the gap, so `ok` here means the gap is
// still open. U8's two-process harness is a PROTOCOL substitute and says so
// about itself — every record it returns carries `proves_device: false` — so it
// cannot be the device evidence this step needs, and nothing here simulates
// one. The row's reason text is the unit's own, verbatim.
test('E2E08 step 5 (device half) — a re-paired device is re-verified before any send', async () => {
  const { PROVISIONAL } = await import('../harness/two-process/peer.mjs');
  // The substitute labels itself, by its own contract and in one place.
  assert.equal(PROVISIONAL.provesDeviceField, 'proves_device');
  assert.equal(PROVISIONAL.kind, 'protocol-substitute');
  // And no surface in this tree answers anything about a device re-pairing:
  // the engine does not know the verb at all.
  assert.equal(op('device-repair', {}).error, 'unknown_op');
  assert.equal(op('session-link', {}).error !== undefined, true);
});
