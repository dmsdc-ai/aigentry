/**
 * Optional session provider bridge (task #1366).
 *
 * Sessions, hosts and devices are not this server's business: they are supplied
 * by a separately owned sibling module, apps/server/sessions.mjs, which must
 * export `async sessionState()` and `async sessionAction(body)`. The module is
 * loaded through an optional dynamic import exactly once, when the server
 * starts, and every failure mode collapses to the same closed state:
 *
 *   absent module, non-module file, missing or non-function export,
 *   throwing load, throwing sessionState(), state that does not match the
 *   contract, or a provider that reports capabilities.sessions !== true
 *             ->  capabilities.sessions === false, empty sessions/hosts/devices,
 *                 POST /api/session answers 503.
 *
 * The capability is the provider's to grant, never this bridge's to assume: an
 * installed provider that answers `capabilities: { sessions: false }` is an
 * installed provider saying "no verified host here", and the closed view is then
 * the whole truth - including empty hosts[], because a host record a client
 * cannot act on is a capability it does not have. Reporting `sessions: true`
 * because a provider merely loaded would be a fabricated capability.
 *
 * Nothing here invents a session, a host or a device, and nothing here holds a
 * credential: the server can only report what a real provider reports, and can
 * only act when that provider names a real host in a verified state. A session
 * action against an unverified or unknown host is refused with 503 rather than
 * simulated, so an empty surface is always the truth and never a mock.
 *
 * A provider may answer sessionAction() either with a plain result or with the
 * `{ status, body }` envelope that apps/server/sessions.mjs documents. A non-2xx
 * envelope is a refusal and is re-raised with that very status: a denial that
 * arrives as HTTP 200 with the error buried in the payload reads to every client
 * as a completed action, which is the one outcome this surface must never have.
 *
 * Installing sessions.mjs after start requires a restart - deliberately, so that
 * the capability reported by a running process cannot change underneath a page.
 */
import { HttpError, badRequest, notFound, unavailable } from './http.mjs';
import { logEvent } from './log.mjs';

const ACTIONS = Object.freeze(['create', 'pause', 'resume', 'approve', 'delegate', 'stop']);
/** Actions that operate on a session that must already exist. */
const SESSION_ACTIONS = Object.freeze(['pause', 'resume', 'approve', 'delegate', 'stop']);
/**
 * Host states a provider may use to mean "real, reachable and verified".
 * `confirmed` is the word modules/terminals/hosts.mjs uses for exactly this, and
 * it is the only state its gate ever grants a capability on; omitting it refused
 * every action on a properly bound adapter.
 */
const VERIFIED_HOST_STATES = Object.freeze(['confirmed', 'verified', 'ready', 'online', 'connected']);
/** Statuses a provider envelope may carry. Anything else is off-contract. */
const MIN_STATUS = 100;
const MAX_STATUS = 599;
/** A provider reason code: a short closed slug, safe to repeat to a client. */
const REASON_CODE = /^[a-z][a-z0-9-]{0,39}$/;

const MAX_FIELD_CHARS = 256;
const MAX_LOG_LINES = 200;
const MAX_LOG_LINE_CHARS = 2000;

/** The closed answer, used for every absence and every malformed report. */
const CLOSED = Object.freeze({
  sessions: Object.freeze([]),
  hosts: Object.freeze([]),
  devices: Object.freeze([]),
  capabilities: Object.freeze({ sessions: false }),
});

export const closedView = () => ({ sessions: [], hosts: [], devices: [], capabilities: { sessions: false } });

const isPlainObject = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

const isField = (value) => typeof value === 'string' && value.length <= MAX_FIELD_CHARS;

// Mirror the optional provider's request grammar without importing it at startup.
const NUMERIC_ID = /^(?:0|[1-9]\d{0,15})(?:\.(?:0|[1-9]\d{0,15})){0,3}$/;
const SLUG_ID = /^(?=[a-z0-9-]*[a-z])[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** A role or CLI name: lowercase, short, no path or shell metacharacter. */
const NAME = /^[a-z0-9][a-z0-9.+-]{0,39}$/;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function canonicalTask(value) {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  if (!isField(text)) return null;
  const bare = text.trim().replace(/^#/, '');
  return NUMERIC_ID.test(bare) || SLUG_ID.test(bare) ? bare : null;
}

class ProviderShape extends Error {}

const field = (value, where) => {
  if (!isField(value)) throw new ProviderShape(`${where} must be a string of at most ${MAX_FIELD_CHARS} characters`);
  return value;
};

function capabilityList(value, where) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ProviderShape(`${where} must be an array of strings`);
  return value.map((item) => field(item, `${where}[]`));
}

/** Session rows: exactly the contract fields, with the log bounded. */
function normalizeSession(entry, index) {
  const where = `sessions[${index}]`;
  if (!isPlainObject(entry)) throw new ProviderShape(`${where} must be an object`);
  const log = entry.log === undefined ? [] : entry.log;
  if (!Array.isArray(log)) throw new ProviderShape(`${where}.log must be an array of strings`);
  return {
    id: field(entry.id, `${where}.id`),
    role: field(entry.role, `${where}.role`),
    cli: field(entry.cli, `${where}.cli`),
    taskId: entry.taskId === undefined || entry.taskId === null ? '' : field(entry.taskId, `${where}.taskId`),
    state: field(entry.state, `${where}.state`),
    host: field(entry.host, `${where}.host`),
    log: log.slice(-MAX_LOG_LINES).map((line) => {
      if (typeof line !== 'string') throw new ProviderShape(`${where}.log[] must be a string`);
      return line.slice(0, MAX_LOG_LINE_CHARS);
    }),
  };
}

/** Host and device rows share the shape the contract gives for a host. */
function normalizeNode(entry, index, kind) {
  const where = `${kind}[${index}]`;
  if (!isPlainObject(entry)) throw new ProviderShape(`${where} must be an object`);
  return {
    id: field(entry.id, `${where}.id`),
    name: field(entry.name, `${where}.name`),
    state: field(entry.state, `${where}.state`),
    capabilities: capabilityList(entry.capabilities, `${where}.capabilities`),
  };
}

/**
 * True only when the provider itself grants the capability. A report without a
 * `capabilities` object at all is treated as a grant, because that is the shape
 * of a provider written before the field existed and it has already satisfied
 * every other clause of the contract; a provider that does carry the field is
 * taken at its word, in both directions.
 */
function reportsCapability(reported) {
  const capabilities = reported.capabilities;
  if (capabilities === undefined) return true;
  if (!isPlainObject(capabilities)) throw new ProviderShape('capabilities must be an object');
  if (typeof capabilities.sessions !== 'boolean') {
    throw new ProviderShape('capabilities.sessions must be a boolean');
  }
  return capabilities.sessions;
}

/**
 * The provider's report in contract shape, or the closed view when the provider
 * says sessions are unavailable. The returned object may carry a non-contract
 * `denial` field for the log and for the 503 reason; `view()` callers project the
 * contract fields explicitly, so it never reaches a response body - deliberately,
 * because a provider's detail string may name a local workspace path.
 */
function normalizeState(reported) {
  if (!isPlainObject(reported)) throw new ProviderShape('sessionState() must resolve to an object');
  const list = (value, where) => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new ProviderShape(`${where} must be an array`);
    return value;
  };
  if (!reportsCapability(reported)) {
    const closed = closedView();
    const code = reported.code;
    if (typeof code === 'string' && REASON_CODE.test(code)) closed.denial = code;
    return closed;
  }
  return {
    sessions: list(reported.sessions, 'sessions').map(normalizeSession),
    hosts: list(reported.hosts, 'hosts').map((entry, index) => normalizeNode(entry, index, 'hosts')),
    // Devices are reported only when the provider actually knows some; this
    // server never derives a device from the host it happens to run on.
    devices: list(reported.devices, 'devices').map((entry, index) => normalizeNode(entry, index, 'devices')),
    capabilities: { sessions: true },
  };
}

/**
 * Unwrap one sessionAction() answer into `{ status, body }`.
 *
 * The envelope is recognised only on its exact signature - an integer HTTP status
 * plus a `body` property - so a provider that simply returns a result object is
 * still answered with 200, as the older contract promised. An integer outside the
 * HTTP range is a broken provider, not a refusal, and is answered 502 - the same
 * status a verified provider gets for any other off-contract answer.
 */
function unwrapAnswer(answer) {
  if (!isPlainObject(answer) || !Object.hasOwn(answer, 'body') || !Number.isInteger(answer.status)) {
    return { status: 200, body: answer };
  }
  if (answer.status < MIN_STATUS || answer.status > MAX_STATUS) {
    throw new HttpError(502, 'session provider answered off-contract');
  }
  return { status: answer.status, body: answer.body };
}

/** Strip a provider result down to transferable JSON, or to null. */
function jsonSafe(value) {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return null;
  }
}

/**
 * Load apps/server/sessions.mjs if it is there. Returns a bridge that is closed
 * in every failure case and never throws on import.
 */
export async function loadSessionBridge() {
  let provider = null;
  try {
    const module = await import('./sessions.mjs');
    if (typeof module.sessionState !== 'function' || typeof module.sessionAction !== 'function') {
      logEvent('sessions.rejected', { reason: 'sessions.mjs must export sessionState() and sessionAction()' });
    } else {
      provider = module;
      logEvent('sessions.loaded', {});
    }
  } catch {
    logEvent('sessions.absent', { reason: 'session provider unavailable' });
  }

  /** Current provider state, or the closed view when anything is off. */
  async function view() {
    if (!provider) return closedView();
    try {
      return normalizeState(await provider.sessionState());
    } catch {
      logEvent('sessions.state_failed', { reason: 'provider state unavailable' });
      return closedView();
    }
  }

  // Count aliases across all rows, including unverified ones. A name must
  // never select a different host from the one identified by the row's id.
  function resolveHost(hosts, label) {
    const key = label.trim();
    const matches = hosts.filter((host) => host.id.trim() === key || host.name.trim() === key);
    if (!key || matches.length !== 1 || !VERIFIED_HOST_STATES.includes(matches[0].state)) {
      throw unavailable('no unique verified host is available');
    }
    const owner = matches[0];
    const id = owner.id.trim();
    if (!id || hosts.some((host) => host !== owner && (host.id.trim() === id || host.name.trim() === id))) {
      throw unavailable('ambiguous host identity');
    }
    return owner;
  }

  function requireVerifiedHost(state, body) {
    if (SESSION_ACTIONS.includes(body.action)) {
      const id = body.sessionId.trim();
      const matches = state.sessions.filter((entry) => entry.id.trim() === id);
      if (!matches.length) throw notFound('unknown session');
      if (matches.length !== 1) throw unavailable('ambiguous session');
      const session = matches[0];
      const task = canonicalTask(session.taskId);
      if (!task || (body.taskId !== undefined && canonicalTask(body.taskId) !== task) ||
          (body.role !== undefined && body.role.trim() !== session.role.trim()) ||
          (body.cli !== undefined && body.cli.trim() !== session.cli.trim())) {
        throw unavailable('session ownership could not be verified');
      }
      const owner = resolveHost(state.hosts, session.host);
      if (body.host !== undefined && resolveHost(state.hosts, body.host) !== owner) {
        throw unavailable('session host mismatch');
      }
      return { host: owner, target: session };
    }

    // Only creation can fall back to the sole verified host.
    if (body.host !== undefined) return { host: resolveHost(state.hosts, body.host) };
    const hosts = state.hosts.filter((host) => VERIFIED_HOST_STATES.includes(host.state));
    if (!hosts.length) throw unavailable('no verified host is available');
    if (hosts.length > 1) throw badRequest('host is required when more than one verified host exists');
    return { host: resolveHost(state.hosts, hosts[0].id) };
  }

  function validateAction(body) {
    if (!isPlainObject(body)) throw badRequest('invalid session request');
    body = { ...body };
    const allowed = ['action', 'sessionId', 'taskId', 'role', 'cli', 'host'];
    for (const key of Object.keys(body)) {
      if (!allowed.includes(key)) throw badRequest(`unknown field ${key}`);
    }
    if (!ACTIONS.includes(body.action)) throw badRequest(`action must be one of ${ACTIONS.join(', ')}`);
    for (const key of allowed.slice(1)) {
      if (!Object.hasOwn(body, key)) continue;
      const value = body[key];
      if (key === 'taskId') {
        if (!canonicalTask(value)) throw badRequest('invalid taskId');
      } else if (key === 'host') {
        // Legacy providers accept display names as well as host IDs.
        if (!isField(value) || !value.trim() || /[\u0000-\u001f\u007f]/.test(value)) throw badRequest('invalid host');
      } else if (!isField(value) || !(key === 'sessionId' ? SESSION_ID : NAME).test(value.trim())) {
        throw badRequest(`invalid ${key}`);
      }
    }
    if (SESSION_ACTIONS.includes(body.action) && body.sessionId === undefined) {
      throw badRequest(`${body.action} requires sessionId`);
    }
    if (body.action === 'delegate' && body.taskId === undefined) throw badRequest('delegate requires taskId');
    return body;
  }

  /**
   * Gate and forward one action. The body reaches the provider exactly as the
   * client sent it: this bridge decides whether a real verified host backs the
   * request, it does not rewrite the request.
   */
  async function act(body) {
    if (!provider) throw unavailable('session support is not installed');
    const request = validateAction(body);
    // Keep continuity local to this call, including concurrent actions.
    // Legacy providers keep their original one-argument protocol.
    let current;
    try {
      if (typeof provider.pinSessionBinding === 'function') {
        current = provider.pinSessionBinding();
        if (typeof current !== 'function') throw new ProviderShape();
      }
    } catch {
      throw unavailable('session binding unavailable');
    }
    const state = await view();
    if (!state.capabilities.sessions) {
      // The provider's own reason code goes to the log, never to the client: the
      // wire answer stays the one fact a client may act on, which is that there
      // is no verified host to act through.
      logEvent('sessions.unavailable', { action: request.action, code: state.denial ?? null });
      throw unavailable('no verified host is available');
    }
    if (current && !current()) throw unavailable('session binding changed');
    const { host, target } = requireVerifiedHost(state, request);
    if (request.action === 'create' && request.sessionId !== undefined) throw badRequest('create refuses sessionId');
    if (request.action === 'create' && [request.taskId, request.role, request.cli].includes(undefined)) {
      throw badRequest('create requires taskId, role and cli');
    }
    let response;
    try {
      response = current
        ? await provider.sessionAction(request, { bridgeTarget: target, bridgeCurrent: current })
        : await provider.sessionAction(request);
      if (current && !current()) throw new ProviderShape();
    } catch {
      logEvent('sessions.action_failed', { action: request.action });
      throw unavailable('session action refused');
    }
    let status, answer, code;
    try {
      ({ status, body: answer } = unwrapAnswer(response));
      if (status >= 200 && status < 300) return { host: host.id, result: jsonSafe(answer) };
      const value = isPlainObject(answer) ? answer.code : null;
      code = typeof value === 'string' && REASON_CODE.test(value) ? value : null;
    } catch {
      logEvent('sessions.action_failed', { action: request.action });
      throw new HttpError(502, 'session provider answered off-contract');
    }
    // Construct public errors outside provider access so a thrown HttpError
    // cannot supply its own message.
    const message = `session action was refused by the provider${code === null ? ` (${status})` : `: ${code}`}`;
    logEvent('sessions.refused', { action: request.action, status, code });
    if (status >= 400) throw new HttpError(status, message);
    throw new HttpError(502, 'session provider answered off-contract');
  }

  return Object.freeze({ available: provider !== null, view, act, closed: CLOSED });
}

export const __internals = Object.freeze({
  normalizeState, unwrapAnswer, VERIFIED_HOST_STATES, ACTIONS,
});
