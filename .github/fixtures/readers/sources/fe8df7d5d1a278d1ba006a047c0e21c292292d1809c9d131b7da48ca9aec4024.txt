/**
 * Task 1370 — the session capability gate: what must be proved before this process
 * is allowed to act on a terminal session, and the adapter contract that can prove it.
 *
 *   import { createSessionRuntime } from './sessions.mjs';
 *   const runtime = createSessionRuntime();                    // nothing bound: all denied
 *   const bound   = createSessionRuntime({ adapter, authority, evidence });
 *   bound.capability();        // { sessions: boolean, failure, detail, checks }
 *   bound.permit('create');    // same, with the per-action scope check applied
 *
 * ── Default-deny ──────────────────────────────────────────────────────────────
 * Nothing is bound by default. With no adapter, `capability().sessions` is false,
 * `sessions` is empty and every action is refused with reason 'no-adapter'. There is
 * no discovery path, no fallback host and no simulation: this module cannot start,
 * attach to or imitate a terminal session, and it contains no child_process, no net
 * and no fs use at all. A session only ever appears in state because a bound adapter
 * reported it.
 *
 * ── The eight checks ──────────────────────────────────────────────────────────
 * An action is permitted only when all of these hold, in this order:
 *   binding    an adapter satisfying ADAPTER_CONTRACT is explicitly bound;
 *   host       the adapter's host is the host confirmed from evidence;
 *   authority  the runtime was handed an authority grant equal to the adapter's;
 *   attempt    adapter attempt === the attempt in the environment;
 *   task       adapter task === the task in the environment;
 *   sid        adapter sid === the session id in the environment;
 *   workspace  adapter workspace === the workspace in the environment;
 *   foreground a visible, attended foreground terminal is witnessed;
 *   scope      the requested action is in the adapter's granted scope.
 * The first failure is reported, so a denial names one actionable fact.
 *
 * ── Honest limit, stated on purpose ───────────────────────────────────────────
 * These are *binding consistency* checks against the launcher's own statements and
 * the adapter's declaration. They are not a cryptographic attestation: this task has
 * no credentials and must not acquire any, so the runtime cannot prove that the
 * authority grant itself is genuine. It can only prove that an operator bound an
 * adapter whose placement matches this process exactly, and refuse otherwise.
 * Strengthening 'authority' into a signed grant needs a key the controller owns and
 * is therefore out of scope here.
 */
import { collectEvidence, identifier } from './evidence.mjs';
import { detectHost } from './hosts.mjs';
import { reason } from './reasons.mjs';

/** The actions of POST /api/session, exactly. */
export const SESSION_ACTIONS = Object.freeze(['create', 'pause', 'resume', 'approve', 'delegate', 'stop']);

/** Checks run by verifyProof, in evaluation order. */
export const PROOF_CHECKS = Object.freeze([
  'binding', 'host', 'authority', 'attempt', 'task', 'sid', 'workspace', 'foreground', 'scope',
]);

/** Required adapter shape, used by validateAdapter and documented for implementers. */
export const ADAPTER_CONTRACT = Object.freeze({
  hostId: 'string, the id of a host in hosts.mjs confirmed for this process',
  hostName: 'string, display name',
  capabilities: 'string[], capability names the adapter adds to its host record',
  proof: 'object: { workspace, task, sid, attempt, scope: string[], foreground: true, authority: { id } }',
  listSessions: '() => Promise<SessionRecord[]>, read-only enumeration of live sessions',
  perform: '({ action, sessionId, taskId, role, cli, host }) => Promise<SessionRecord>',
});

const MAX_LOG_LINES = 500;
const MAX_LOG_CHARS = 2000;
const SLUG = /^[a-z0-9][a-z0-9-]{0,31}$/;

const plain = value => Boolean(value) && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

/** Checks the bound object is an adapter at all. Returns a reason code or null. */
export function validateAdapter(adapter) {
  if (!plain(adapter)) return { failure: 'adapter-shape', detail: 'adapter is not a plain object' };
  if (identifier(adapter.hostId) === null) return { failure: 'adapter-shape', detail: 'hostId' };
  if (identifier(adapter.hostName) === null) return { failure: 'adapter-shape', detail: 'hostName' };
  if (!Array.isArray(adapter.capabilities) || !adapter.capabilities.every(c => SLUG.test(c ?? ''))) {
    return { failure: 'adapter-shape', detail: 'capabilities' };
  }
  if (typeof adapter.listSessions !== 'function') return { failure: 'adapter-shape', detail: 'listSessions' };
  if (typeof adapter.perform !== 'function') return { failure: 'adapter-shape', detail: 'perform' };
  const proof = adapter.proof;
  if (!plain(proof)) return { failure: 'adapter-shape', detail: 'proof' };
  for (const field of ['workspace', 'task', 'sid', 'attempt']) {
    if (identifier(proof[field]) === null) return { failure: 'adapter-shape', detail: `proof.${field}` };
  }
  if (!Array.isArray(proof.scope) || proof.scope.length === 0 ||
    !proof.scope.every(action => SESSION_ACTIONS.includes(action))) {
    return { failure: 'adapter-shape', detail: 'proof.scope' };
  }
  if (proof.foreground !== true) return { failure: 'adapter-shape', detail: 'proof.foreground' };
  if (!plain(proof.authority) || identifier(proof.authority.id) === null) {
    return { failure: 'adapter-shape', detail: 'proof.authority.id' };
  }
  return null;
}

const mismatch = (code, field, expected, actual) => ({
  failure: code,
  detail: `${field}: adapter ${JSON.stringify(actual ?? null)} vs environment ${JSON.stringify(expected ?? null)}`,
});

/**
 * Run the checks. `action` is optional: without it the scope check is skipped and
 * the result answers "can this runtime act at all", which is `capabilities.sessions`.
 */
export function verifyProof({ adapter, host, evidence, authority, action } = {}) {
  const checks = {};
  const fail = (result) => Object.freeze({
    verified: false, failure: result.failure, detail: result.detail ?? null, checks: Object.freeze({ ...checks }),
  });

  if (adapter === null || adapter === undefined) {
    checks.binding = false;
    return fail({ failure: 'no-adapter', detail: 'no adapter bound to this runtime' });
  }
  const shape = validateAdapter(adapter);
  if (shape) {
    checks.binding = false;
    return fail(shape);
  }
  checks.binding = true;
  const proof = adapter.proof;

  if (host.state !== 'confirmed') {
    checks.host = false;
    return fail({ failure: 'host-unverified', detail: `host ${host.id} is ${host.state}: ${host.detail}` });
  }
  if (adapter.hostId !== host.id) {
    checks.host = false;
    return fail(mismatch('host-mismatch', 'hostId', host.id, adapter.hostId));
  }
  checks.host = true;

  // The grant must arrive from outside the adapter: an adapter that both claims and
  // confirms its own authority would prove nothing at all.
  const granted = identifier(authority);
  if (granted === null || granted !== proof.authority.id) {
    checks.authority = false;
    return fail(mismatch('authority-missing', 'authority.id', granted, proof.authority.id));
  }
  checks.authority = true;

  const placement = evidence.placement;
  const pairs = [
    ['attempt', 'attempt-mismatch', placement.attempt, proof.attempt],
    ['task', 'task-mismatch', placement.task, proof.task],
    ['sid', 'sid-mismatch', placement.sid, proof.sid],
    ['workspace', 'workspace-mismatch', placement.workspace, proof.workspace],
  ];
  for (const [name, code, expected, actual] of pairs) {
    if (expected === null || expected !== actual) {
      checks[name] = false;
      return fail(mismatch(code, name, expected, actual));
    }
    checks[name] = true;
  }

  if (!evidence.foreground.visible) {
    checks.foreground = false;
    return fail({ failure: 'not-foreground', detail: evidence.foreground.detail });
  }
  checks.foreground = true;

  if (action !== undefined) {
    if (!proof.scope.includes(action)) {
      checks.scope = false;
      return fail({ failure: 'scope-denied', detail: `${action} not in [${proof.scope.join(', ')}]` });
    }
    checks.scope = true;
  }
  return Object.freeze({ verified: true, failure: null, detail: null, checks: Object.freeze({ ...checks }) });
}

/** Clamp one log line; a non-string line makes the whole record invalid. */
function logLines(log) {
  if (log === undefined || log === null) return [];
  if (!Array.isArray(log) || !log.every(line => typeof line === 'string')) return null;
  return log.slice(-MAX_LOG_LINES).map(line => (line.length > MAX_LOG_CHARS ? `${line.slice(0, MAX_LOG_CHARS)}…` : line));
}

/**
 * Normalize one session reported by an adapter into the contract shape
 * `{ id, role, cli, taskId, state, host, log }`.
 *
 * An adapter is data, not code we trust: a record that does not fit the shape is
 * refused with 'adapter-response' rather than patched into something presentable.
 * `state` is accepted as any short lowercase slug because the real state vocabulary
 * belongs to the host, not to this module; the shape is enforced, the word is not.
 */
export function normalizeSession(record, { hostId } = {}) {
  if (!plain(record)) return { failure: 'adapter-response', detail: 'session is not a plain object' };
  const id = identifier(record.id);
  if (id === null) return { failure: 'adapter-response', detail: 'session.id' };
  const role = identifier(record.role);
  const cli = identifier(record.cli);
  if (role === null) return { failure: 'adapter-response', detail: `session ${id}: role` };
  if (cli === null) return { failure: 'adapter-response', detail: `session ${id}: cli` };
  const state = identifier(record.state);
  if (state === null || !SLUG.test(state)) return { failure: 'adapter-response', detail: `session ${id}: state` };
  const host = identifier(record.host) ?? identifier(hostId);
  if (host === null) return { failure: 'adapter-response', detail: `session ${id}: host` };
  if (hostId !== undefined && host !== hostId) {
    return { failure: 'adapter-response', detail: `session ${id}: host ${host} is not the bound host ${hostId}` };
  }
  const taskId = record.taskId === null || record.taskId === undefined ? null : identifier(record.taskId);
  if (taskId === null && record.taskId !== null && record.taskId !== undefined) {
    return { failure: 'adapter-response', detail: `session ${id}: taskId` };
  }
  const log = logLines(record.log);
  if (log === null) return { failure: 'adapter-response', detail: `session ${id}: log` };
  return { session: Object.freeze({ id, role, cli, taskId, state, host, log: Object.freeze(log) }) };
}

/**
 * Bind (or deliberately not bind) a session adapter.
 *
 * Every argument is injectable, which is how the whole gate stays testable offline:
 * tests pass a fabricated environment and a fabricated adapter and observe the same
 * code path production uses, with no terminal, no daemon and no host action anywhere.
 */
export function createSessionRuntime({
  adapter = null,
  evidence = collectEvidence(),
  authority = null,
  locale = 'ko',
  now = () => new Date().toISOString(),
} = {}) {
  const host = detectHost(evidence);
  const describe = (result) => (result.verified
    ? Object.freeze({ sessions: true, failure: null, detail: null, error: null, checks: result.checks })
    : Object.freeze({
      sessions: false,
      failure: result.failure,
      detail: result.detail,
      error: reason(result.failure, { detail: result.detail, locale }).error,
      checks: result.checks,
    }));
  return Object.freeze({
    evidence,
    host,
    adapter,
    locale,
    now,
    /** Can this runtime act on sessions at all? */
    capability: () => describe(verifyProof({ adapter, host, evidence, authority })),
    /** May this runtime perform this specific action? */
    permit: (action) => describe(verifyProof({ adapter, host, evidence, authority, action })),
  });
}
