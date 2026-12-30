// E2E14 — missing login, different permissions, an occupied service, a
// cancelled approval and an HTTP origin violation, each as an independent input.
//
// Spec: zero unauthorised executions, zero restarts of a real service and zero
// records before approval; a user action is told apart from a retryable
// condition (C07-X, C08-R, B07-X, H07-X).
//
// Highest surface that exists: the `session-check` op for identity and
// readiness, the `downgrade-decide` op for the cancelled-approval half, the
// `credential-gate` and `http-request` ops for a refused request, and the app
// server's own request guards. A real login and a real occupied service are
// external systems and are recorded as not reachable offline.

import test from 'node:test';
import assert from 'node:assert/strict';
import { load, op } from './_harness.mjs';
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
// against a real account and a real service already holding the port. No
// listener is opened below either: the origin violation is measured on the
// engine's admission verdict and on the server's guards, not on a socket.

// ── E2E14 steps 5 and 6 · a refused request ────────────────────────────────

/**
 * One sound `/api/change` request, as the engine reads it. `observed` is what
 * the caller wrote, so a case changes only the header it is about and the
 * engine, not this file, decides whether that is allowed.
 *
 * The listener facts are stated dummies: no listener is opened, and step 5
 * shows that a request without them is not admitted.
 */
const request = (observed = {}) => ({
  listener_binding: {
    lease_generation: 1, local_addr: '127.0.0.1:8787', accepted_peer_addr: '127.0.0.1:52001',
  },
  held_lease_generation: 1,
  bound_local_addr: '127.0.0.1:8787',
  observed: {
    method: 'POST',
    path: '/api/change',
    authority: '127.0.0.1:8787',
    origin: 'http://127.0.0.1:8787',
    headers: { 'x-aigentry-change': 'c1' },
    body_shape: 'change',
    ...observed,
  },
  binding: { change_id: 'c1', body_digest: 'd1', published: [], base: 'r0', head: 'r0' },
});

/** The engine's admission verdict: a classification, never an authority. */
function admission(payload = request()) {
  const answer = op('http-request', payload);
  assert.ok(answer.result, JSON.stringify(answer));
  assert.equal(answer.result.admission_is_not_authority, true, JSON.stringify(answer.result));
  return answer.result;
}

const unconfirmedCredential = () => op('credential-gate', {
  surface: 'cli',
  observed: { identity: {}, credential: { rejected: false } },
}).result;

test('E2E14 step 5 — a refused request restarts nothing', () => {
  // A stated identity with a credential nothing has rejected is still refused:
  // nothing in this tree can confirm it.
  const answer = unconfirmedCredential();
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
  // The HTTP half: a request from another origin is refused, and the refusal
  // never reaches the writer.
  const crossSite = admission(request({ origin: 'http://other.example' }));
  assert.equal(crossSite.outcome, 'refused', JSON.stringify(crossSite));
  assert.equal(crossSite.admitted, false);
  assert.deepEqual(crossSite.reasons, ['http_request/origin_not_allowed']);
  assert.equal(crossSite.status, 403);
  assert.equal(crossSite.would_reach_writer, false, 'a refused request would reach the writer');
  // The same shape check as above: no key that can start or restart anything,
  // and none that says the writer was reached.
  assert.deepEqual(Object.keys(crossSite).sort(), ['admission_is_not_authority', 'admitted',
    'conflict_retained', 'outcome', 'reasons', 'retracts_change', 'section', 'status',
    'step_reached', 'would_reach_writer']);
  // A request cannot state its own authorisation, whatever it says.
  for (const authorised of [true, false]) {
    assert.equal(op('http-request', { ...request(), authorised }).error,
      'http_request/authorisation_in_request');
  }
  // And a request no listener was observed for is a named gap, not a pass.
  const unheard = admission({ ...request(), listener_binding: null });
  assert.equal(unheard.outcome, 'gap', JSON.stringify(unheard));
  assert.equal(unheard.admitted, false);
  assert.deepEqual(unheard.reasons, ['http_request/no_listener_observed']);
  assert.equal(unheard.status, null);
  assert.equal(unheard.would_reach_writer, false);
});

test('E2E14 step 6 — the refusal vocabulary is one meaning across the surfaces', async () => {
  // Two surfaces refuse an HTTP request: the engine's admission verdict and the
  // guards the app server runs before it routes anything. One cause must mean
  // one status on both. The guards are the product's own functions, called on
  // the header record they read.
  const { requireOrigin, requireSameOrigin } = await load('apps/server/http.mjs');
  const port = 8787;
  const guarded = (headers) => {
    const req = {
      headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, 'x-aigentry': '1', ...headers },
    };
    try {
      requireSameOrigin(req, requireOrigin(req, port));
      return 200;
    } catch (error) {
      return error.status;
    }
  };

  // The sound request passes both, so neither refuses everything.
  const sound = admission();
  assert.equal(sound.admitted, true, JSON.stringify(sound));
  assert.equal(sound.status, 200);
  assert.deepEqual(sound.reasons, []);
  assert.equal(guarded({}), 200, 'the server refuses its own origin');

  for (const [cause, stated, headers, refusal, status] of [
    ['a foreign host', { authority: 'other.example' }, { host: 'other.example' },
      'http_request/host_not_allowed', 421],
    ['no host at all', { authority: '' }, { host: undefined },
      'http_request/host_not_allowed', 400],
    ['another origin', { origin: 'http://other.example' }, { origin: 'http://other.example' },
      'http_request/origin_not_allowed', 403],
  ]) {
    const verdict = admission(request(stated));
    assert.equal(verdict.outcome, 'refused', `${cause}: ${JSON.stringify(verdict)}`);
    assert.deepEqual(verdict.reasons, [refusal], cause);
    assert.equal(verdict.would_reach_writer, false, cause);
    assert.equal(verdict.status, status, `${cause}: the engine`);
    assert.equal(guarded(headers), status, `${cause}: the server`);
  }

  // And an unconfirmed identity is one word on both engine gates.
  const identity = op('session-check', { action: 'submit', expected: EXPECTED, observed: null }).result;
  assert.equal(unconfirmedCredential().refusal, `credential_gate/${identity.reason}`);
});
