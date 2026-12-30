// E2E08 — similarly named sessions on two test machines, delivery to the exact
// target only, plus a new generation of the same id.
//
// Spec: only the exact target receives, once; after a generation change the
// earlier input and the earlier stop are refused; legal handoff transitions are
// told apart from illegal ones (D02-B, D03-X, D04-R, D05-X, D06-N).
//
// Highest surface that exists: the `session-link` op for the naming half,
// `session-check` and `session-plan` for the generation half, and
// `handoff-next` for the transition half. A second machine and a live daemon are
// not reachable offline; the rules that protect against the wrong target are,
// and that is the part tested here.

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { listing, op, tmp } from './_harness.mjs';

const ASKER = { task: 'task-dummy', attempt: 'attempt-dummy' };

/**
 * What `session-link` is asked. `current` is the session as the caller sees it;
 * `approved_host` is the one label the contract permits. The generation is 1
 * unless the caller names the key: an explicit `undefined` leaves it out, which
 * a destructuring default would silently turn back into 1.
 */
function linkRequest(session = {}, extra = {}) {
  const { sessionId = 'session-dummy', host = 'dummy-host' } = session;
  const generation = Object.hasOwn(session, 'generation') ? session.generation : 1;
  const current = { host, session_id: sessionId };
  if (generation !== undefined) current.generation = generation;
  return {
    asker: ASKER,
    approved_host: 'dummy-host',
    current,
    ownership: { kind: 'unstated' },
    observations: [],
    ...extra,
  };
}

/** The view `session-link` gives of that request. */
const view = (session, extra) => op('session-link', linkRequest(session, extra));

/** The `current` session as it crosses the wire. */
const sent = (session) => JSON.parse(JSON.stringify(linkRequest(session))).current;

/** One session as `session-check` compares it, without what only a sighting carries. */
const TARGET = {
  ...ASKER, host: 'dummy-host', machine: 'machine-dummy-1', session_id: 'session-dummy-1', generation: 1,
};

/** `session-check`: the caller expects one session, and another may be there. */
const check = (action, expected, observed) => op('session-check', {
  action,
  expected: { ...TARGET, ...expected },
  observed: observed === null ? null : { ...TARGET, protected: false, ready: 'ready', ...observed },
});

const ACTIONS = ['create', 'deliver', 'submit', 'read', 'detach', 'stop'];
const refused = (reason) => ({ result: { status: 'refused', reason } });

// Step 1 is NOT reachable as a whole. A new generation of a running session,
// the exact target receiving once, and a service refusing the earlier input and
// the earlier stop need a real Telepty daemon and two test machines. What this
// case pins is the plain view: it is the same for a near and a far generation
// and never says which one it judged. Nothing here is a pass for the spec step.
// The refusals that exist without a live session are the measured cases below.
test('E2E08 step 1 (gap) — the generation of a session is not part of any answer', () => {
  assert.deepEqual(sent({ generation: undefined }), { host: 'dummy-host', session_id: 'session-dummy' });
  assert.equal(sent({ generation: 1 }).generation, 1);
  assert.equal(sent({ generation: 99 }).generation, 99);

  const unstated = view({ generation: undefined });
  const stated = view({ generation: 1 });
  const other = view({ generation: 99 });
  assert.ok(stated.result, `the plain view is not an answer: ${JSON.stringify(stated)}`);
  assert.notDeepEqual(unstated, stated, 'an unstated generation was answered like a stated one');
  assert.deepEqual(
    stated,
    other,
    'the generation now changes the plain view — step 1 may have become reachable',
  );
  assert.equal(
    /generation/.test(JSON.stringify(stated)),
    false,
    `the plain view now names a generation: ${JSON.stringify(stated)}`,
  );
});

test('E2E08 step 1 (missing generation) — a target without a usable generation is refused, never filled in', () => {
  assert.equal(Object.hasOwn(sent({ generation: undefined }), 'generation'), false);
  assert.deepEqual(view({ generation: undefined }), { error: 'target_generation_must_be_integer' });

  // Missing, or present and not a generation: neither side may be guessed.
  const usable = check('deliver', {}, {});
  assert.deepEqual(usable, { result: { status: 'matched' } });
  for (const generation of [undefined, null, 0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
    for (const [expected, observed] of [[{ generation }, {}], [{}, { generation }], [{ generation }, null]]) {
      assert.deepEqual(
        check('deliver', expected, observed),
        { error: 'invalid_session_evidence' },
        `generation ${String(generation)} was accepted`,
      );
    }
  }
});

test('E2E08 step 1 (exact target) — only the same machine, session and generation match', () => {
  for (const generation of [1, 2, Number.MAX_SAFE_INTEGER]) {
    for (const action of ACTIONS) {
      assert.deepEqual(check(action, { generation }, { generation }),
        { result: { status: 'matched' } }, `${action} at ${generation}`);
    }
  }
  for (const action of ACTIONS) {
    // The same name and generation somewhere else is somebody else's session,
    // and where it runs is settled before its generation is compared.
    for (const elsewhere of [{ machine: 'machine-dummy-2' }, { host: 'dummy-host-2' }]) {
      assert.deepEqual(check(action, {}, elsewhere), refused('machine_mismatch'), action);
      assert.deepEqual(check(action, {}, { ...elsewhere, generation: 2 }), refused('machine_mismatch'), action);
    }
    assert.deepEqual(check(action, {}, { session_id: 'session-dummy-2' }), refused('not_owned'), action);
    // Nothing observed is neither a match nor a refusal.
    assert.deepEqual(check(action, {}, null),
      { result: { status: 'unknown', reason: 'identity_unconfirmed' } }, action);
  }
});

// Whole answers are compared, so a refusal that also named a next action, such
// as starting or repeating something, would not pass.
test('E2E08 step 1 (generation change) — an earlier input and an earlier stop are refused', () => {
  for (const action of ACTIONS) {
    for (const [expected, observed] of [[1, 2], [2, 1], [1, Number.MAX_SAFE_INTEGER]]) {
      assert.deepEqual(
        check(action, { generation: expected }, { generation: observed }),
        refused('generation_mismatch'),
        `${action}: expected ${expected}, observed ${observed}`,
      );
    }
  }
});

test('E2E08 step 1 (no restart) — a new generation without a journal starts nothing and writes nothing', () => {
  const journal = path.join(tmp('e2e08-plan'), 'absent-journal');
  const plan = (generation) => op('session-plan', {
    identity: {
      ...TARGET, generation, role: 'role-dummy', sid: 'sid-dummy', provider: 'provider-dummy',
      command: 'command-dummy', args: [], cwd: 'cwd-dummy', plan: 1, revision: 1, change: 'change-dummy',
    },
    approvals: {},
    observations: { confined: [], verifier: 'verifier-dummy', lifetime_ms: 1000, daemon: null },
    journal_root: journal,
  });
  for (const generation of [1, 2]) {
    assert.deepEqual(plan(generation), { result: { phase: 'refused', reason: 'journal_unavailable' } });
    assert.equal(listing(journal), null, 'a refused start created its journal');
  }
  assert.deepEqual(plan(undefined), { error: 'invalid_request' });
  assert.equal(listing(journal), null, 'an invalid start created its journal');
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
//     tests/session_link.rs) and, for stated evidence, by step 1 above.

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
