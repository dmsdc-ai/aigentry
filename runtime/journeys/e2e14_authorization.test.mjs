// E2E14 — missing login, different permissions, an occupied service, a
// cancelled approval and an HTTP origin violation, each as an independent input.
//
// Spec: zero unauthorised executions, zero restarts of a real service and zero
// records before approval; a user action is told apart from a retryable
// condition (C07-X, C08-R, B07-X, H07-X).
//
// Highest surface that exists: the `session-check` op for identity and
// readiness, and the `downgrade-decide` op for the cancelled-approval half. A
// real login, a real occupied service and a real HTTP origin are external
// systems and are recorded as not reachable offline.

import test from 'node:test';
import assert from 'node:assert/strict';
import { op } from './_harness.mjs';
import { facts } from './_facts.mjs';

const EXPECTED = {
  task: 'task-dummy',
  attempt: 'attempt-dummy',
  host: 'dummy-host',
  machine: 'machine-dummy',
  session_id: 'session-dummy',
  generation: 3,
};

const OBSERVED = { ...EXPECTED, protected: false, ready: 'ready' };

const check = (action, observed = OBSERVED, expected = EXPECTED) =>
  op('session-check', { action, expected, observed }).result;

test('E2E14 step 1 — an unconfirmed identity is unknown, not a pass', () => {
  const unknown = op('session-check', {
    action: 'submit',
    expected: EXPECTED,
    observed: null,
  }).result;
  assert.deepEqual(unknown, { status: 'unknown', reason: 'identity_unconfirmed' });
  // And the sound case is a different answer, so "unknown" is not the only one.
  assert.deepEqual(check('submit'), { status: 'matched' });
});

test('E2E14 step 2 — a different identity is refused, never executed', () => {
  for (const field of ['task', 'attempt', 'host', 'machine', 'session_id', 'generation']) {
    const other = { ...OBSERVED, [field]: field === 'generation' ? 99 : `other-${field}` };
    const answer = check('submit', other);
    assert.equal(answer.status, 'refused', `${field}: ${JSON.stringify(answer)}`);
    assert.ok(answer.reason, `${field} refused with no reason`);
  }
});

test('E2E14 step 3 — a protected or unready session refuses the write actions', () => {
  const protectedSession = check('submit', { ...OBSERVED, protected: true });
  assert.equal(protectedSession.status, 'refused', JSON.stringify(protectedSession));
  const unready = check('submit', { ...OBSERVED, ready: 'not_ready' });
  assert.equal(unready.status, 'refused', JSON.stringify(unready));
  // Reading does not write input, so readiness is not required for it — the
  // two refusals above are about writing, not about the session as such.
  assert.deepEqual(check('read', { ...OBSERVED, ready: 'not_ready' }), { status: 'matched' });
});

test('E2E14 step 4 — a cancelled approval leaves the current state active', () => {
  const cancelled = op('downgrade-decide', {
    facts: facts({
      cancelled: { observed: true, value: true },
      preserved: { observed: true, value: null },
    }),
  }).result;
  assert.equal(cancelled.decision, 'cancelled', JSON.stringify(cancelled));
  assert.equal(cancelled.currentStoreStaysActive, true);
  assert.notEqual(cancelled.switchesActiveStore, true, 'a cancelled approval switched anyway');
});

// Not reachable offline, recorded rather than simulated: a missing login
// against a real account, a real service already holding the port, and an HTTP
// request from a disallowed origin. Missing: an auth surface (no op, adapter or
// command performs or reports a login), a service to occupy, and an HTTP
// listener — the HTTP compat evidence is recorded fixtures, not a live origin.
//
// Steps 5 and 6 are recorded below rather than left out of the table.

// ── E2E14 steps 5 and 6 · the refusal half only ────────────────────────────
// Both rows stay NOT REACHABLE deliberately: only the refusal half exists, and
// no real account, no listener and no second surface exist here. Each case
// below records *what is missing* and fails the table if the gap ever closes
// silently — it never asserts the step as passed.

// Re-measured: the credential half of this step is reachable now. The engine
// answers `credential-gate`, so "a refused request restarts nothing" can be
// observed on that surface instead of pinned. The HTTP origin half is still
// absent and stays a tripwire inside the case.
test('E2E14 step 5 — a refused request restarts nothing', () => {
  // A stated identity with a credential nothing has rejected is still refused:
  // nothing in this tree can confirm it.
  const answer = op('credential-gate', {
    surface: 'cli',
    observed: { identity: {}, credential: { rejected: false } },
  }).result;
  assert.equal(answer.state, 'refused');
  assert.equal(answer.refusal, 'credential_gate/identity_unconfirmed');
  assert.ok(answer.facts.includes('no_verifier_in_this_tree'), JSON.stringify(answer.facts));
  // "Restarts nothing" is the shape of the answer: four keys, none of which
  // can start, restart or schedule anything. A new key here must be measured,
  // not assumed harmless.
  assert.deepEqual(Object.keys(answer).sort(), ['facts', 'op', 'refusal', 'state']);
  // An unobserved request is not a pass either: it is its own state.
  const unobserved = op('credential-gate', { surface: 'cli' }).result;
  assert.equal(unobserved.state, 'not_observed');
  assert.notEqual(unobserved.refusal, null);
  // Asking the gate to agree rather than to read facts is refused outright.
  assert.equal(op('credential-gate', { surface: 'cli', permitted: true }).error,
    'credential_gate/invalid_request');
  // The HTTP origin half is still not reachable: no listener and no surface.
  assert.equal(op('http-request', { listener_observed: false }).error, 'unknown_op',
    'if http-request answers, the HTTP half of step 5 is reachable and must be measured too');
});

test('E2E14 step 6 — the refusal vocabulary is one meaning across the surfaces', () => {
  // Comparing a vocabulary needs two surfaces that both refuse. The second one
  // — an authenticated HTTP surface — does not exist, so there is nothing to
  // compare the engine's refusals against.
  assert.equal(op('http-request', {}).error, 'unknown_op',
    'a second refusing surface appeared; step 6 must be re-measured');
  const refusal = op('session-check', {});
  assert.ok(refusal.error !== undefined || refusal.result !== undefined,
    'session-check must still answer, so the engine half of the vocabulary exists');
});
