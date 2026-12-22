/**
 * Task 1370 — server-side session surface: the exact bodies behind
 * `GET /api/session-state` and `POST /api/session`.
 *
 *   import { sessionState, sessionAction } from './sessions.mjs';
 *   const state = await sessionState();
 *   //  { sessions: [...], hosts: [...], capabilities: { sessions: boolean } }
 *   const { status, body } = await sessionAction({ action: 'pause', sessionId: 's1' });
 *
 * Both exports are async and both take an optional second argument that injects a
 * runtime, which is how the route layer binds a real adapter and how
 * tests/terminal-runtime.test.mjs drives every branch offline. With nothing bound
 * the honest answers are `capabilities.sessions === false`, `sessions: []` and a
 * 503 with a localized reason for every action — never a simulated session.
 *
 * ── Division of responsibility ────────────────────────────────────────────────
 * This file decides *whether* and *what*, never *how*: the host work itself is done
 * by the bound adapter in modules/terminals/. It performs no I/O of its own — no
 * child process, no socket, no file — and it holds no credential.
 *
 * The HTTP concerns of the shared contract (loopback-only bind, same-origin check,
 * the `X-Aigentry: 1` header requirement, JSON parsing and the status line itself)
 * belong to the route layer that owns apps/server/index.mjs. `sessionAction` returns
 * `{ status, body }` so that layer can write the response without re-deciding
 * anything, and so a denial cannot be downgraded to a 200 by accident.
 *
 * ── Status codes ──────────────────────────────────────────────────────────────
 *   200  the bound, verified adapter performed the action
 *   400  the request body is malformed (shape, unknown field, missing field)
 *   503  no real verified host for this action — the contract's "else 503", used for
 *        every capability-gate denial including an out-of-scope action, so that a
 *        refusal is never reported as something the client can fix by retrying
 *   502  a verified adapter was asked and it failed or answered off-contract
 * Every non-2xx body is `{ error }` (plus a stable `code`), per the shared contract.
 */
import { createSessionRuntime, normalizeSession, SESSION_ACTIONS } from '../../modules/terminals/sessions.mjs';
import { hostRecords } from '../../modules/terminals/hosts.mjs';
import { errorBody, reason } from '../../modules/terminals/reasons.mjs';
import { identifier } from '../../modules/terminals/evidence.mjs';

/** Body fields of POST /api/session, exactly; anything else is a 400. */
const BODY_FIELDS = Object.freeze(['action', 'sessionId', 'taskId', 'role', 'cli', 'host']);

/** Fields each action requires, and fields it refuses. */
const REQUIREMENTS = Object.freeze({
  create: { required: ['taskId', 'role', 'cli'], refused: ['sessionId'] },
  pause: { required: ['sessionId'], refused: [] },
  resume: { required: ['sessionId'], refused: [] },
  approve: { required: ['sessionId'], refused: [] },
  // Delegating means handing a specific task to a specific live session, so both
  // identifiers are required rather than inferred from server-side state.
  delegate: { required: ['sessionId', 'taskId'], refused: [] },
  stop: { required: ['sessionId'], refused: [] },
});

/**
 * Task id as the rest of the product spells it: a queue number (`12`, `642.2`) or a
 * lowercase hyphen slug. Kept in step with modules/tasks/store.mjs, which owns the
 * canonical rule for stored records; this is the request-validation copy for session
 * bodies, which never reach the store.
 */
const NUMERIC_ID = /^(?:0|[1-9]\d{0,15})(?:\.(?:0|[1-9]\d{0,15})){0,3}$/;
const SLUG_ID = /^(?=[a-z0-9-]*[a-z])[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** A role or CLI name: lowercase, short, no path or shell metacharacter. */
const NAME = /^[a-z0-9][a-z0-9.+-]{0,39}$/;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const plain = value => Boolean(value) && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

/** Module-level binding. Absent by default: fail closed until an operator binds one. */
let binding = null;
let bindingVersion = 0;

/**
 * Bind the one adapter this server may act through.
 *
 * The caller supplies the authority grant separately from the adapter, because the
 * gate in modules/terminals/sessions.mjs compares the two and an adapter that vouched
 * for itself would prove nothing. Binding validates eagerly and throws on a malformed
 * adapter, so a broken binding fails at startup instead of at the first click.
 */
export function bindSessionAdapter({ adapter, authority, locale = 'ko', evidence } = {}) {
  const runtime = createSessionRuntime({ adapter, authority, locale, evidence });
  const capability = runtime.capability();
  if (capability.failure === 'adapter-shape' || capability.failure === 'no-adapter') {
    throw new Error(`Session adapter cannot be bound: ${capability.error}`);
  }
  bindingVersion++;
  binding = { adapter, authority, locale, evidence };
  return Object.freeze({ host: runtime.host.id, capability });
}

/** Drop the binding. After this, every action is refused again. */
export function unbindSessionAdapter() {
  bindingVersion++;
  binding = null;
}

/**
 * The runtime for one request. Evidence is re-collected per call unless it was
 * injected, so a terminal that stopped being in the foreground stops being usable
 * without a restart.
 */
export function currentRuntime(options = {}) {
  if (options.runtime) return options.runtime;
  return createSessionRuntime({ ...(binding ?? {}), ...options });
}

function canonicalTask(value) {
  const task = identifier(value)?.replace(/^#/, '');
  return task && (NUMERIC_ID.test(task) || SLUG_ID.test(task)) ? task : null;
}

// Pin the original placement even if proof and evidence change together. Rebuild
// the runtime after each await so non-injected evidence is collected again.
function ownership(runtime, options, action) {
  const version = bindingVersion;
  const { adapter, evidence } = runtime;
  const { task, sid, attempt, workspace } = evidence.placement;
  const taskId = canonicalTask(task);
  const host = runtime.host.id;
  const grant = adapter.proof.authority.id;
  const { perform, listSessions } = adapter;
  const scope = Array.from(adapter.proof.scope);
  function current() {
    try {
      const live = currentRuntime(options);
      const permit = action === undefined ? live.capability() : live.permit(action);
      const placement = live.evidence.placement;
      return permit.sessions === true && live.adapter === adapter && live.host.id === host &&
        adapter.perform === perform && adapter.listSessions === listSessions &&
        adapter.proof.scope.length === scope.length &&
        scope.every((verb, index) => adapter.proof.scope[index] === verb) &&
        adapter.proof.authority.id === grant && placement.task === task &&
        placement.sid === sid && placement.attempt === attempt && placement.workspace === workspace &&
        ![options, live, adapter, adapter.proof, adapter.proof.authority, live.evidence, placement]
          .some(value => value.stopped || value.revoked || value.signal?.aborted) &&
        version === bindingVersion &&
        (options.bridgeCurrent === undefined || options.bridgeCurrent() === true);
    } catch {
      return false;
    }
  }
  return { current, taskId, host, task, sid, attempt };
}

// One private check per bridge operation. Scope is pinned here, but the
// verb-specific permit still belongs to sessionAction (including scope-denied).
export function pinSessionBinding() {
  const runtime = currentRuntime();
  if (!runtime.capability().sessions) return () => false;
  const owner = ownership(runtime, {});
  return owner.current;
}

// Never fill in a missing host from the binding. Only accept explicit ownership
// and the documented session fields, with no competing identity aliases.
const REQUIRED_SESSION_FIELDS = ['id', 'role', 'cli', 'taskId', 'state', 'host'];
const SESSION_FIELDS = [...REQUIRED_SESSION_FIELDS, 'log'];
function ownedSession(record, owner) {
  try {
    if (!plain(record) || Reflect.ownKeys(record).some(key => !SESSION_FIELDS.includes(key))) return null;
    const snapshot = { ...record };
    if (!REQUIRED_SESSION_FIELDS.every(key => Object.hasOwn(snapshot, key))) return null;
    const { session } = normalizeSession(snapshot);
    if (!session || session.host !== owner.host || canonicalTask(session.taskId) !== owner.taskId ||
        !SESSION_ID.test(session.id) || !NAME.test(session.role) || !NAME.test(session.cli)) return null;
    return { ...session, log: [...session.log] };
  } catch {
    return null;
  }
}

// Keep only known public diagnostics. Never stringify exceptions, invoke
// message getters or copy arbitrary adapter text into a reason.
function publicDiagnostic(error, known) {
  try {
    if (Object.getOwnPropertyDescriptor(error, 'message')?.value === known) return known;
  } catch {
    // A thrown value need not be an Error.
  }
  return undefined;
}

async function ownedListing(runtime, owner) {
  let rows;
  try {
    rows = await runtime.adapter.listSessions();
  } catch (error) {
    return { failure: 'adapter-failed', detail: publicDiagnostic(error, 'socket closed') };
  }
  const invalid = { failure: 'adapter-response' };
  try {
    if (!Array.isArray(rows)) return invalid;
    const sessions = new Map();
    const count = rows.length;
    for (let i = 0; i < count; i++) {
      const session = ownedSession(rows[i], owner);
      if (!session || sessions.has(session.id)) return invalid;
      sessions.set(session.id, session);
    }
    return rows.length === count ? { sessions } : invalid;
  } catch {
    return invalid;
  }
}

/** Host projection: the confirmed host, enriched with what the bound adapter adds. */
function hosts(runtime, capability) {
  const host = runtime.host;
  const adapter = runtime.adapter;
  if (!capability.sessions || !adapter) return hostRecords(host);
  const merged = {
    ...host,
    capabilities: [...new Set([...host.capabilities, ...adapter.capabilities])],
  };
  return hostRecords(merged);
}

/**
 * `GET /api/session-state` body: `{ sessions, hosts, capabilities: { sessions } }`.
 *
 * Never throws for a denial: an unverified host is a legitimate state, reported as
 * no sessions and `sessions: false`. A bound adapter that throws or answers
 * off-contract while listing is reported the same way, with the reason attached,
 * because a half-read list would be worse than an empty one.
 */
export async function sessionState(options = {}) {
  const runtime = currentRuntime(options);
  const capability = runtime.capability();
  /**
   * The contract shape, with `reason`/`code` added when sessions are unavailable.
   * Those two extra fields are what makes the refusal honest instead of silent; a
   * client that only reads the three contract fields is unaffected by them.
   */
  const unavailable = (code, detail) => {
    const refusal = reason(code, { detail, locale: runtime.locale });
    return {
      sessions: [],
      hosts: [...hosts(runtime, { sessions: false })],
      capabilities: { sessions: false },
      reason: refusal.error,
      code: refusal.code,
    };
  };
  if (!capability.sessions) return unavailable(capability.failure, capability.detail);

  const owner = ownership(runtime, options);
  if (!owner.taskId) return unavailable('task-mismatch');
  if (!owner.current()) return unavailable('authority-missing');
  const listing = await ownedListing(runtime, owner);
  if (!owner.current()) return unavailable('authority-missing');
  if (listing.failure) return unavailable(listing.failure, listing.detail);
  const sessions = [...listing.sessions.values()];
  sessions.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const visibleHosts = [...hosts(runtime, capability)];
  if (!owner.current()) return unavailable('authority-missing');
  return { sessions, hosts: visibleHosts, capabilities: { sessions: true } };
}

/** Validate the request body. Returns a reason on refusal, or the accepted fields. */
function validateBody(body) {
  if (!plain(body)) return { failure: 'invalid-body' };
  for (const key of Reflect.ownKeys(body)) {
    if (typeof key !== 'string' || !BODY_FIELDS.includes(key)) {
      return { failure: 'unknown-field', detail: String(key) };
    }
  }
  const action = body.action;
  if (!SESSION_ACTIONS.includes(action)) {
    return { failure: 'unknown-action', detail: `action=${JSON.stringify(action ?? null)}` };
  }
  const { required, refused } = REQUIREMENTS[action];
  for (const field of refused) {
    if (body[field] !== undefined) return { failure: 'invalid-field', detail: `${field} is not accepted for ${action}` };
  }
  for (const field of required) {
    if (body[field] === undefined || body[field] === null) {
      return { failure: 'missing-field', detail: `${field} is required for ${action}` };
    }
  }
  const checks = [
    ['sessionId', SESSION_ID], ['role', NAME], ['cli', NAME], ['host', NAME],
  ];
  for (const [field, pattern] of checks) {
    if (body[field] === undefined) continue;
    const value = identifier(body[field]);
    if (value === null || !pattern.test(value)) return { failure: 'invalid-field', detail: field };
  }
  const taskId = body.taskId;
  if (taskId !== undefined) {
    const bare = canonicalTask(Number.isSafeInteger(taskId) ? String(taskId) : taskId);
    if (!bare) return { failure: 'invalid-field', detail: 'taskId' };
    return { action, fields: { ...normalizedFields(body), taskId: bare } };
  }
  return { action, fields: normalizedFields(body) };
}

function normalizedFields(body) {
  const fields = {};
  for (const field of BODY_FIELDS) {
    if (field === 'action' || body[field] === undefined) continue;
    fields[field] = identifier(body[field]);
  }
  return fields;
}

/**
 * `POST /api/session`. Returns `{ status, body }`; the route layer writes it.
 *
 * Order matters and is deliberate: the body is validated first, so a malformed
 * request is a 400 whatever the host situation is; then the capability gate decides,
 * so no adapter is ever called from an unverified host; only then is the adapter
 * asked to act.
 */
export async function sessionAction(body, options = {}) {
  const runtime = currentRuntime(options);
  const request = validateBody(body);
  if (request.failure) {
    return { status: 400, body: { ...errorBody(request.failure, { detail: request.detail, locale: runtime.locale }) } };
  }
  const { action, fields } = request;

  const permit = runtime.permit(action);
  if (!permit.sessions) {
    // "real verified host only, else 503": every gate denial, including an action
    // outside the granted scope, answers 503 with the one fact that failed.
    return { status: 503, body: { error: permit.error, code: permit.failure } };
  }
  if (fields.host !== undefined && fields.host !== runtime.adapter.hostId) {
    const refusal = reason('host-mismatch', {
      detail: `requested ${fields.host}, bound ${runtime.adapter.hostId}`, locale: runtime.locale,
    });
    return { status: 503, body: { error: refusal.error, code: refusal.code } };
  }

  const owner = ownership(runtime, options, action);
  const deny = (code = 'authority-missing') => ({
    status: 503, body: { ...errorBody(code, { locale: runtime.locale }) },
  });
  if (!owner.taskId || (fields.taskId !== undefined && fields.taskId !== owner.taskId)) {
    return deny('task-mismatch');
  }
  let expected = fields;
  if (action !== 'create') {
    if (!owner.current()) return deny();
    const listing = await ownedListing(runtime, owner);
    if (!owner.current()) return deny();
    if (listing.failure) return deny(listing.failure);
    const target = listing.sessions.get(fields.sessionId);
    if (!target || ['stopped', 'revoked'].includes(target.state) ||
        (fields.role !== undefined && fields.role !== target.role) ||
        (fields.cli !== undefined && fields.cli !== target.cli)) return deny();
    const prior = options.bridgeTarget;
    if (prior && (prior.id !== target.id || prior.host !== target.host ||
        prior.role !== target.role || prior.cli !== target.cli ||
        prior.state !== target.state || canonicalTask(prior.taskId) !== owner.taskId)) return deny();
    expected = target;
  }

  // The host owner must also check live authorization atomically at effect.
  if (!owner.current()) return deny();
  let result;
  try {
    result = await runtime.adapter.perform({
      action,
      sessionId: fields.sessionId ?? null,
      taskId: fields.taskId ?? null,
      role: fields.role ?? null,
      cli: fields.cli ?? null,
      host: owner.host,
    });
  } catch (error) {
    if (!owner.current()) return deny();
    const detail = publicDiagnostic(error, 'pane is gone');
    return { status: 502, body: { ...errorBody('adapter-failed', { detail, locale: runtime.locale }) } };
  }
  const session = ownedSession(result, owner);
  if (!owner.current()) return deny();
  if (!session || (action !== 'create' && session.id !== fields.sessionId) ||
      session.role !== expected.role || session.cli !== expected.cli) {
    return { status: 502, body: { ...errorBody('adapter-response', { locale: runtime.locale }) } };
  }
  return {
    status: 200,
    body: {
      ok: true,
      // A receipt an operator can match against the host's own audit trail. It names
      // what was done, where, and under which placement - and nothing secret.
      receipt: {
        action,
        sessionId: session.id,
        host: owner.host,
        task: owner.task,
        sid: owner.sid,
        attempt: owner.attempt,
        at: runtime.now(),
      },
      session,
    },
  };
}

export { SESSION_ACTIONS };
