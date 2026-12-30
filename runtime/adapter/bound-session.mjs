// adapter/bound-session.mjs — D02/D03/D04: read ONE bound session's identity
// and have the locally built offline engine compare it with what the caller
// expected.
//
// Task 1384. A private upper consumer, exactly like `adapter/store.mjs` and
// `adapter/client.mjs`: not exported from any package manifest, not a CLI, and
// it changes nothing about the existing CLI / MCP / SDK / HTTP surfaces. The
// HTTP route and the default behaviour of `apps/server/sessions.mjs` are
// untouched — this module only *calls* its existing exports.
//
// What one call does, in this order and once each:
//   1. refuse a malformed or unexpected argument, before anything is read;
//   2. refuse an absent or unusable session adapter, before ANY IO and before
//      the pinned artifact is so much as digested;
//   3. pin the binding with the real `pinSessionBinding()`;
//   4. observe cancellation, before the first await;
//   5. read the trusted listing through the real `sessionState()`, and find the
//      session by exact id — placement and ownership filtering are the existing
//      surface's own, not re-implemented here;
//   6. ask the adapter's own observer for the facts the listing does not carry
//      (generation, creator, protection, readiness) — never the caller;
//   7. hand expected and observed to the engine's `session-check` op over
//      `requestBatch`, and settle the single response.
//
// Between every pair of those steps the binding is re-checked and the signal is
// re-observed, because each await is a place where the binding may have been
// replaced or revoked while this read was in flight.
//
// What a success means, and only this: at read time, the bound adapter listed
// this session, its own observer described it, and the engine found that
// description equal to what the caller expected. It is an observation of one
// target. **It grants nothing**, authorises nothing, and says nothing about
// what the host will allow a moment later.
//
// What it never does: create, deliver to, submit to, detach or stop a session;
// call `adapter.perform`; accept a runtime, adapter, observer or engine
// *path* from its caller; retry an unknown outcome; or put a credential, a
// payload, a filesystem path or the caller's expectation into an answer.
//
// The engine is not caller-chosen. The caller names the package root and the
// digest it expects; the executable itself is the fixed package-local path
// `cli.mjs enginePath()` derives, link-checked by `assertUnlinkedPath()`. A
// caller cannot point this seam at an arbitrary binary (Bridge1.md note 1).
//
// The *root*, however, is still caller-named, and the digest proves which build
// was expected rather than where the file came from: a caller able to create
// directories could place its own matching bytes at the derived path. So this
// is a **trusted in-process caller seam only** — `metaRoot` must come from a
// module-derived package root or a trusted in-process embedding, never from a
// request body or any other untrusted JSON. Not an HTTP handler, and never a
// permission decision (Bridge2Review.md residual notes 1-2).

import os from 'node:os';
import {
  currentRuntime,
  pinSessionBinding,
  sessionState
} from '../../apps/server/sessions.mjs';
import { assertUnlinkedPath, enginePath } from './cli.mjs';
import { requestBatch } from './client.mjs';
import { digestFile } from './runtime.mjs';

/**
 * The liveness bounds this route always runs under.
 *
 * `runRuntime` treats `0` — and an absent key — as "no budget, no deadline", so
 * both are set explicitly here and neither can be switched off by a caller.
 * Sized for this route: the payload is two fixed-shape identity records and the
 * answer is one small object, so a megabyte is already generous, and 15s is a
 * liveness bound rather than a performance budget.
 *
 * A caller may only ever *narrow* these — see {@link narrowLimits}. Bridge1.md
 * B1: spreading the caller's bag over this one let `{timeoutMs: 0}` through,
 * and `0` means "no deadline" to `runRuntime`, so the bound this module claims
 * it always runs under could be switched off from outside.
 */
export const ENGINE_LIMITS = Object.freeze({
  maxOutputBytes: 1024 * 1024,
  timeoutMs: 15_000
});

/**
 * The bounds actually used: the narrower of the caller's and this route's, per
 * key. `0` or absent means "no narrowing requested", never "no bound".
 *
 * Exported so the arithmetic is directly checkable; it reads nothing but its
 * argument.
 */
export function narrowLimits(limits) {
  const pick = (key) => {
    const asked = limits?.[key];
    return Number.isSafeInteger(asked) && asked > 0
      ? Math.min(asked, ENGINE_LIMITS[key])
      : ENGINE_LIMITS[key];
  };
  return Object.freeze({ maxOutputBytes: pick('maxOutputBytes'), timeoutMs: pick('timeoutMs') });
}

/** The engine op this seam speaks, and the single request id it uses. */
const OP = 'session-check';
const REQUEST_ID = '1';
const WIRE_VERSION = 1;

/** Exactly the arguments this seam accepts. Anything else is refused. */
const ARGUMENT_KEYS = ['sessionId', 'expected', 'metaRoot', 'sha256', 'signal', 'limits'];

/** The only limits this route understands, matching `runtime.mjs`. */
const LIMIT_KEYS = ['maxOutputBytes', 'timeoutMs'];

/** The six identity fields, matching the engine's own strict contract. */
const EXPECTED_KEYS = ['task', 'attempt', 'host', 'machine', 'session_id', 'generation'];

/** Those six plus the four facts a listing does not carry. */
const OBSERVED_KEYS = [...EXPECTED_KEYS, 'protected', 'ready'];

const READINESS = ['ready', 'not_ready', 'unknown'];
const MAX_SAFE_INT = Number.MAX_SAFE_INTEGER;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const HEX64 = /^[0-9a-f]{64}$/;

const plain = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Every answer this module can give. Two keys, never more. */
const answer = (status, reason = null) => Object.freeze({ status, reason });

const DENIED = (reason) => answer('denied', reason);
const UNKNOWN = (reason) => answer('unknown', reason);
const REFUSED = (reason) => answer('refused', reason);

/** An object with exactly `keys`, each an acceptable identifier. */
function identityOf(value, keys) {
  if (!plain(value)) return null;
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length || !keys.every((k) => Object.hasOwn(value, k))) return null;
  const out = {};
  for (const key of keys) {
    const field = value[key];
    if (key === 'generation') {
      if (!Number.isSafeInteger(field) || field < 1 || field > MAX_SAFE_INT) return null;
      out[key] = field;
    } else if (key === 'protected') {
      if (typeof field !== 'boolean') return null;
      out[key] = field;
    } else if (key === 'ready') {
      if (!READINESS.includes(field)) return null;
      out[key] = field;
    } else {
      if (typeof field !== 'string' || !IDENTIFIER.test(field)) return null;
      out[key] = field;
    }
  }
  return out;
}

/**
 * An absolute root in this platform's own form. Windows must name a drive and
 * start at its root: `\dir` and `C:dir` depend on a current directory, and
 * `\\server` or `\\?\` can lead to another machine or a device. A name there may
 * not end in a dot or a space either: Node reads that literally when it digests
 * a file, and Windows drops it when it starts one.
 */
const isNativeRoot = (root) => (process.platform === 'win32'
  ? /^[A-Za-z]:[\\/][^:]*$/.test(root) && !/[. ](?:[\\/]|$)/.test(root)
  : root.startsWith('/'));

/**
 * Validate the caller's arguments. A caller may name the session, say what it
 * expects, name the package root and the digest it expects, pass a signal and
 * set limits — and nothing else. In
 * particular it may not supply a runtime, an adapter, an observer or a runner:
 * the trusted surface is chosen here, not by whoever is asking.
 */
function checkArguments(options) {
  if (!plain(options)) return null;
  if (Reflect.ownKeys(options).some((k) => typeof k !== 'string' || !ARGUMENT_KEYS.includes(k))) {
    return null;
  }
  const { sessionId, expected, metaRoot, sha256, signal, limits } = options;
  if (typeof sessionId !== 'string' || !IDENTIFIER.test(sessionId)) return null;
  const want = identityOf(expected, EXPECTED_KEYS);
  if (!want || want.session_id !== sessionId) return null;
  // The caller names a package root and the digest it expects — never a path to
  // an executable. The engine itself is derived from the root.
  if (typeof metaRoot !== 'string' || !isNativeRoot(metaRoot)) return null;
  if (typeof sha256 !== 'string' || !HEX64.test(sha256)) return null;
  // Bridge2Review.md N1 — a real `AbortSignal`, not a shape that merely looks
  // like one. A duck-typed signal used to reach `boundedWait`, whose
  // `addEventListener`/`removeEventListener` calls then threw a raw `TypeError`
  // out of a seam that promises to throw only for this call's own
  // cancellation. A shape check is not enough either: an object with all the
  // right methods still never delivers an abort, so a caller holding it
  // believes it can cancel a call it cannot. Only the real thing is accepted.
  if (signal !== undefined && !(signal instanceof AbortSignal)) return null;
  // B1: a limits bag is validated here too, so an unsupported key or a
  // nonsensical value is refused rather than silently narrowed away.
  if (limits !== undefined) {
    if (!plain(limits)) return null;
    for (const key of Reflect.ownKeys(limits)) {
      if (typeof key !== 'string' || !LIMIT_KEYS.includes(key)) return null;
      const value = limits[key];
      if (!Number.isSafeInteger(value) || value < 0) return null;
    }
  }
  return { sessionId, expected: want, metaRoot, sha256, signal, limits };
}

/**
 * The package-local engine for `metaRoot`, or `null`.
 *
 * The path is derived, never taken from the caller; `assertUnlinkedPath`
 * refuses a symlink anywhere on the subpath, so the bytes about to run are the
 * ones that live in this package. The caller's digest is then checked against
 * that file: it proves the engine is the build the caller expected, and nothing
 * about where the file came from.
 */
async function resolveEngine(metaRoot, sha256) {
  let file;
  try {
    file = await assertUnlinkedPath(metaRoot);
  } catch {
    return null;                       // absent, linked, or not a regular file
  }
  if (enginePath(metaRoot) !== file) return null;
  let actual;
  try {
    actual = await digestFile(file);
  } catch {
    return null;
  }
  if (actual !== sha256) return { mismatch: true };
  return { artifact: { path: file, platform: process.platform, arch: process.arch, sha256 } };
}

/**
 * Await `work`, but never past `timeoutMs` and never past an abort.
 *
 * A host that simply never replies must not hold this read open: the adapter's
 * promise is left to settle on its own — it is the host's work, not ours, and
 * this module has no way to stop it and never claims to have stopped it. What
 * is bounded here is only *our wait*. The timer is always cleared, so no handle
 * outlives the call.
 *
 * Resolves `{ value }`, `{ unanswered: true }`, or rejects with the abort.
 */
function boundedWait(work, timeoutMs, signal) {
  let timer = null;
  let onAbort = null;
  return new Promise((resolve, reject) => {
    timer = setTimeout(() => resolve({ unanswered: true }), timeoutMs);
    timer.unref?.();
    if (signal) {
      onAbort = () => reject(signal.reason ?? new Error('aborted'));
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
    Promise.resolve(work).then(
      (value) => resolve({ value }),
      (error) => reject(error)
    );
  }).finally(() => {
    if (timer) clearTimeout(timer);
    if (onAbort && signal) signal.removeEventListener('abort', onAbort);
  });
}

/** `true` when an error is this call's own cancellation. */
// Bridge2Review.md N1 — only *our* caller's cancellation is rethrown. An
// `AbortError` raised by the host or by the engine is the host giving up, not
// the caller asking to stop; rethrowing it would make a caller attribute an
// abort to a call it never aborted. With no signal, or an unaborted one,
// nothing can be this call's own cancellation, so such an error becomes a
// verdict like any other failure.
const canceled = (error, signal) =>
  signal?.aborted === true && (error === signal.reason || error?.name === 'AbortError');

/**
 * Read one bound session and have the engine compare it with `expected`.
 *
 * @param {object} options
 * @param {string} options.sessionId   the session to read; must equal
 *                                     `expected.session_id`
 * @param {object} options.expected    exactly the six identity fields
 * @param {string} options.metaRoot    absolute package root; the engine is the
 *                                 fixed path derived from it, not a caller path
 * @param {string} options.sha256      the digest the caller expects of that engine
 * @param {AbortSignal} [options.signal]
 * @param {object} [options.limits]    narrowed against {@link ENGINE_LIMITS}
 * @returns {Promise<{status:string, reason:string|null}>}
 *          `matched` · `refused` · `unknown` · `denied`. Throws only for this
 *          call's own cancellation.
 */
export async function readBoundSession(options) {
  const checked = checkArguments(options);
  // Before anything is opened, listed, digested or spawned.
  if (!checked) return DENIED('invalid_argument');
  const { sessionId, expected, metaRoot, sha256, signal, limits } = checked;

  // Gate 1 — an absent or unusable adapter is denied before ANY IO. The
  // runtime is taken from the trusted binding, never from the caller.
  const runtime = currentRuntime();
  if (runtime.capability().sessions !== true) return DENIED('session_adapter_unavailable');

  // Gate 2 — the caller's expectation must be about the placement this binding
  // is actually for. A read on behalf of another task or another attempt is
  // refused outright, however well the observer would agree with it.
  const placement = runtime.evidence?.placement ?? {};
  if (typeof placement.task !== 'string' || typeof placement.attempt !== 'string'
    || expected.task !== placement.task || expected.attempt !== placement.attempt) {
    return DENIED('placement_mismatch');
  }

  // Gate 3 — pin the binding. `still()` is the real `pinSessionBinding` check:
  // it re-reads the live runtime, so it answers about *now*, not about then.
  const still = pinSessionBinding();
  if (still() !== true) return DENIED('binding_lost');

  // Bridge1.md B2 — `observeSession` is NOT pinned by the server: `ownership()`
  // compares only `perform` and `listSessions` by identity, so a swap of the
  // observer between the listing and the observation would leave `still()` true
  // and the replacement is what would run. Capture it here, before the first
  // await, and require the same function object later.
  const pinnedObserver = runtime.adapter?.observeSession;
  const sameObserver = () => currentRuntime().adapter?.observeSession === pinnedObserver;

  // Gate 4 — cancellation, before the first await and before any child.
  signal?.throwIfAborted();

  // The engine is resolved before any host IO: an unusable engine means this
  // read cannot reach a verdict, so there is no reason to disturb the host.
  const engine = await resolveEngine(metaRoot, sha256);
  if (engine === null) return DENIED('engine_unavailable');
  if (engine.mismatch) return DENIED('engine_digest_mismatch');
  const bounds = narrowLimits(limits);
  if (still() !== true || !sameObserver()) return DENIED('binding_lost');
  signal?.throwIfAborted();

  // Gate 5 — the trusted listing, bounded. No options: ownership, placement and
  // host filtering are the existing surface's own, not re-implemented here.
  const listing = await boundedWait(sessionState(), bounds.timeoutMs, signal);
  // A rebind, a revocation or an observer swap during the listing invalidates
  // everything above it.
  if (still() !== true || !sameObserver()) return DENIED('binding_lost');
  signal?.throwIfAborted();
  // The host never answered within our bound. We did not stop its work and do
  // not claim to have; we only stopped waiting.
  if (listing.unanswered) return UNKNOWN('listing_unanswered');
  const state = listing.value;
  if (state?.capabilities?.sessions !== true) {
    // The host refused or could not answer. Not "no such session".
    return UNKNOWN('listing_unavailable');
  }

  const record = state.sessions.find((s) => s.id === sessionId);
  // Absent from the listing this binding can see: nothing here to describe.
  if (!record) return UNKNOWN('session_not_listed');

  // Gate 5 — the facts a listing does not carry: generation, creator,
  // protection, readiness. They must come from an observer that belongs to the
  // *trusted bound adapter*, never from the caller, and the observer is told
  // only which session to describe — an observer shown the expectation could
  // agree with it by construction.
  // The observer must still be the *same function object* that was pinned
  // before the listing (Bridge1.md B2); re-reading `runtime.adapter` here would
  // happily use a replacement installed while we were awaiting.
  if (!sameObserver()) return DENIED('binding_lost');
  const observe = pinnedObserver;
  if (typeof observe !== 'function') return UNKNOWN('identity_unconfirmed');

  // Bridge1.md B3 — `taskId` is nullable in the listing (`sessions.mjs` stores
  // `fields.taskId ?? null`). Stringifying it would let an unplaced session be
  // matched by an observer that reports the literal "null", so a record with no
  // task is not something this route can confirm at all.
  if (typeof record.taskId !== 'string' || record.taskId === '') {
    return REFUSED('observer_inconsistent');
  }

  let seen;
  const observation = await boundedWait(
    (async () => observe.call(runtime.adapter, sessionId))(), bounds.timeoutMs, signal
  ).catch((error) => {
    if (canceled(error, signal)) throw error;
    return { failed: true };
  });
  if (still() !== true || !sameObserver()) return DENIED('binding_lost');
  signal?.throwIfAborted();
  if (observation.failed) return UNKNOWN('identity_unconfirmed');
  // Again: the host's own work is left running. We bounded our wait, not it.
  if (observation.unanswered) return UNKNOWN('observation_unanswered');
  seen = observation.value;

  const observed = identityOf(seen, OBSERVED_KEYS);
  if (!observed) return REFUSED('observer_invalid');

  // The observer is trusted for what the listing lacks — not for overriding
  // what it already said. A description that contradicts the trusted record is
  // refused rather than preferred.
  if (observed.session_id !== record.id || observed.host !== record.host
    || observed.task !== record.taskId) {
    return REFUSED('observer_inconsistent');
  }

  // Gate 6 — the comparison itself is the engine's, not this module's.
  let batch;
  try {
    batch = await requestBatch({
      artifact: engine.artifact,
      // Never a session or workspace path: the child has no business having a
      // working directory related to what it compares.
      cwd: os.tmpdir(),
      requests: [{
        version: WIRE_VERSION,
        id: REQUEST_ID,
        op: OP,
        payload: { action: 'read', expected, observed }
      }],
      signal,
      limits: bounds
    });
  } catch (error) {
    if (canceled(error, signal)) throw error;
    // Only the stable code crosses this boundary: `RuntimeError` messages
    // quote the artifact path, and no answer may carry one.
    return UNKNOWN('identity_unconfirmed');
  }
  // `runRuntime` resolves on an abort that lands after the spawn, so without
  // this the caller's own cancellation would come back as a verdict.
  if (still() !== true || !sameObserver()) return DENIED('binding_lost');
  signal?.throwIfAborted();

  return settle(batch);
}

/**
 * Turn the engine's single terminal into this seam's answer.
 *
 * The engine answers `matched` / `refused` / `unknown` with its own stable
 * reason codes, and those are passed through unchanged: re-naming them here
 * would mean two vocabularies for one judgement. Anything the engine did not
 * actually settle is `unknown` — never a match and never a refusal.
 */
function settle({ settlements }) {
  const settlement = settlements?.[0];
  if (settlement?.status === 'error') {
    // A stable `&'static str` category, carrying no payload.
    return UNKNOWN(typeof settlement.error === 'string' ? settlement.error : 'identity_unconfirmed');
  }
  if (settlement?.status !== 'ok' || typeof settlement.resultText !== 'string') {
    return UNKNOWN('identity_unconfirmed');
  }

  let result;
  try {
    result = JSON.parse(settlement.resultText);
  } catch {
    return UNKNOWN('identity_unconfirmed');
  }
  if (!plain(result) || typeof result.status !== 'string') return UNKNOWN('identity_unconfirmed');

  const reason = typeof result.reason === 'string' ? result.reason : null;
  switch (result.status) {
    case 'matched':
      return answer('matched', null);
    case 'refused':
      return REFUSED(reason ?? 'identity_unconfirmed');
    case 'unknown':
      return UNKNOWN(reason ?? 'identity_unconfirmed');
    default:
      // A status this seam does not model is not a verdict it may report.
      return UNKNOWN('identity_unconfirmed');
  }
}
