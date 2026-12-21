// adapter/store.mjs — read one existing WORK task store and have the locally
// built offline engine verify the snapshot before any caller sees it.
//
// Task 1384: G01 (existing-store read), G09 (integrity checks), C02 (record and
// conflict preservation). This is a private upper consumer, exactly like
// `adapter/client.mjs`: it is not exported from any package manifest, is not a
// CLI, and changes nothing about the existing CLI / MCP / SDK / HTTP surfaces.
//
// What one call does, in this order and once each:
//   1. refuse a malformed or unsafe argument, before anything is opened;
//   2. observe cancellation, before the store is opened and before any child;
//   3. open the store ONCE with `openMode: 'existing'` — a read never creates
//      the directory it was asked to read, and never compacts or recovers;
//   4. read the snapshot the unchanged `snapshot()` produces;
//   5. hand that value to the engine's `snapshot` op over `requestBatch`, and
//      settle the single response.
//
// What a success means, and only this: at read time, this directory parsed,
// its retained slots were dense, and the engine re-derived every reproducible
// body digest and replayed the ledger against the records, conflicts and
// checkpoint. It is an observation of one target, not a certificate about the
// store's origin, about files the snapshot never contained, or about what
// another writer may do to the directory a moment later.
//
// What it never does: write anything, open a second store, retry an unknown
// outcome on a second engine, or put a filesystem path into an error.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { openStore } from '../../modules/tasks/store.mjs';
import { requestBatch } from './client.mjs';
import { checkLimits } from './runtime.mjs';

/**
 * The liveness bounds this route always runs under.
 *
 * `runRuntime` treats `0` — and an absent key — as "no budget, no deadline"
 * (`runtime.mjs:166-172`). That default is wrong for the one route that hands
 * real store data to a child: a stuck engine would hang the read forever and a
 * chattering one would grow the parent without bound. So both bounds are set
 * here, explicitly, and neither can be switched off.
 *
 * Sized for this route rather than inherited from `cli.mjs` (8 MiB / 30s),
 * because a snapshot is not a CLI payload:
 *
 *   * `maxOutputBytes` — the engine echoes the whole snapshot back beside its
 *     report, and the reader itself refuses a store above `MAX_TOTAL_BYTES`
 *     (64 MiB, `modules/tasks/store.mjs:141`). 80 MiB admits the largest store
 *     the reader will ever produce plus JSON framing and escaping, and still
 *     refuses an engine that simply does not stop.
 *   * `timeoutMs` — verifying that largest store means parsing it and
 *     re-deriving every body digest. Measured end-to-end at 65 MiB/s on this
 *     host (4.10 MiB in 63ms, `recheck/ch-throughput.log`), so the worst
 *     legitimate case is about a second. 120s keeps two orders of magnitude of
 *     headroom for a slower machine while staying finite — a deadline is a
 *     liveness bound, not a performance budget.
 */
export const ENGINE_LIMITS = Object.freeze({
  maxOutputBytes: 80 * 1024 * 1024,
  timeoutMs: 120_000
});

/** The snapshot schema this adapter speaks; `modules/tasks/store.mjs:1095`. */
const SCHEMA_VERSION = 1;

/** The one request id of the one-request batch this adapter sends. */
const REQUEST_ID = 'store-snapshot';

/**
 * A refused or unverifiable read.
 *
 * `code` is the whole contract. `details` carries at most another side's own
 * stable category string — never a path, a store body, or an underlying
 * message, because those are exactly what a caller must not be handed.
 */
export class StoreReadError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'StoreReadError';
    this.code = code;
    this.details = details;
  }
}

const refuse = (code, message, details) => {
  throw new StoreReadError(code, message, details);
};

/**
 * The bounds a call actually runs under.
 *
 * A caller may tighten or loosen either bound, but never remove one: `0` means
 * "no limit" to `runRuntime`, so here it falls back to the default instead.
 * There is therefore no input — absent, zero, or partial — that produces an
 * unbounded run.
 */
export function effectiveLimits(limits) {
  const checked = checkLimits(limits);
  return {
    maxOutputBytes: checked.maxOutputBytes || ENGINE_LIMITS.maxOutputBytes,
    timeoutMs: checked.timeoutMs || ENGINE_LIMITS.timeoutMs
  };
}

/** Every option this route accepts. Anything else is a caller mistake. */
const OPTION_KEYS = ['directory', 'artifact', 'signal', 'limits'];

/**
 * Engine failures that mean "we never learned the verdict", not "cannot run".
 *
 * `stdio_unsettled` belongs here and not with the start-up failures (M9): the
 * client throws it when the child was reaped while its pipes were still open,
 * so the engine *ran*, and may well have verified — we stopped listening. The
 * captured bytes may be a short read, so no terminal can be trusted, but
 * "could not be run" would be false and would invite the retry on a second
 * engine that B06-R forbids.
 */
const INCONCLUSIVE = new Set(['timeout', 'output_limit_exceeded', 'stdio_unsettled']);

/** True for a cancellation, which is the caller's own outcome and passes through. */
const canceled = (error, signal) =>
  signal?.aborted === true || error?.name === 'AbortError';

/**
 * The caller's own keys, checked before anything is opened or spawned.
 *
 * Only the shape is judged here. Whether the directory is an owner-only real
 * store is the store module's decision and is not second-guessed with a
 * duplicate path check: two checks that can disagree are worse than one.
 */
function checkArguments(options, keys = OPTION_KEYS, label = 'readVerifiedStore') {
  if (options === null || typeof options !== 'object') {
    refuse('invalid_argument', `${label} requires an options object`);
  }
  const { directory, artifact, signal } = options;
  if (typeof directory !== 'string' || directory === '') {
    refuse('invalid_argument', 'directory must be a non-empty string');
  }
  // A NUL would be truncated by the syscall, so the path checked is not the
  // path opened. Refused here rather than sanitised.
  if (directory.includes('\u0000')) {
    refuse('invalid_argument', 'directory must not contain a NUL character');
  }
  // An absolute path only: a relative one resolves against whatever cwd the
  // process happens to hold, which is not a store the caller named.
  if (!path.isAbsolute(directory)) {
    refuse('invalid_argument', 'directory must be an absolute path');
  }
  if (artifact === null || typeof artifact !== 'object') {
    refuse('invalid_argument', 'artifact must be the locally built artifact descriptor');
  }
  if (signal !== undefined && typeof signal?.throwIfAborted !== 'function') {
    refuse('invalid_argument', 'signal must be an AbortSignal');
  }
  // Validated on the caller's own keys, before the store is opened, so a
  // malformed bound never reaches a child — and never opens a store either.
  let limits;
  try {
    limits = effectiveLimits(options.limits);
  } catch {
    refuse('invalid_argument', 'limits must be a plain object of supported integer bounds');
  }
  // Own keys only, and only the ones this route has. An unrecognised option is
  // refused rather than ignored: silently dropping a `transport` a caller
  // believed in would be worse than either accepting or rejecting it, and the
  // refusal is what stops an old caller from thinking it still has the seam.
  for (const key of Object.keys(options)) {
    if (!keys.includes(key)) {
      refuse('invalid_argument', `${label} was given an option it does not have`);
    }
  }

  // There is deliberately NO caller-supplied transport.
  //
  // An earlier revision allowed one so that settlement shapes could be driven
  // from a test. That was a mistake: `checkReport` pins `data` to the local
  // snapshot, but `checks` comes from the reply, so a caller-supplied
  // transport could hand back a fabricated "verified" report for a store no
  // engine ever looked at. A verification surface must not accept its own
  // verdict as an argument. Those shapes are now driven by real, bounded
  // synthetic engines instead.
  return { directory, artifact, signal, limits };
}

/**
 * Read the snapshot through the unchanged store module.
 *
 * Every reason the store module refuses — absent directory, a root or entry
 * reached through a symlink, unsafe permissions, truncated slot bytes, a
 * non-dense slot sequence, a digest that does not match — is one whole-store
 * refusal. It is deliberately not split into finer codes from the thrown
 * message: those messages are the store module's internal wording, not a
 * public taxonomy, and re-exporting them would both leak and freeze them.
 */
function readSnapshot(directory) {
  try {
    return openStore(directory, { openMode: 'existing' }).snapshot();
  } catch {
    refuse('store_unreadable', 'the store could not be read as a complete v1 snapshot');
  }
}

/**
 * Settle the one response the engine owes, or refuse.
 *
 * The three outcomes are kept apart on purpose. An error frame is a verdict:
 * the engine looked and rejected. A missing terminal, a dirty exit or a
 * trailing unterminated byte is *not* a verdict — nothing is known, so nothing
 * is claimed, and the call is never re-sent to a second engine (B06-R).
 */
function settle(batch, index = 0) {
  const { settlements, truncated, exit } = batch;
  const settlement = settlements[index];
  if (settlement?.status === 'error') {
    // The engine's category is a stable `&'static str`; it carries no payload.
    refuse('verification_failed', 'the engine rejected the snapshot',
      { category: settlement.error });
  }
  if (settlement?.status !== 'ok') {
    refuse('verification_unknown', 'the engine did not settle the verification',
      { reason: 'no_terminal' });
  }
  // Why it did not finish cleanly is itself information, so the three shapes
  // are kept apart rather than collapsed into one message.
  //
  // `stdio_unsettled` is the case where no exit status arrived at all: a child
  // can exit while a descendant it left behind still holds the inherited stdio
  // open, and the transport then has nothing to report. That is not a dirty
  // exit — nothing exited badly, nothing exited at all — and it is emphatically
  // not a verdict about the snapshot.
  const reason = exit.code === null && exit.signal === null ? 'stdio_unsettled'
    : truncated ? 'truncated_output'
      : (exit.code !== 0 || exit.signal !== null) ? 'dirty_exit'
        : null;
  if (reason !== null) {
    refuse('verification_unknown', 'the engine did not finish cleanly, so nothing is verified',
      { reason });
  }
  try {
    return JSON.parse(settlement.resultText);
  } catch {
    refuse('engine_mismatch', 'the engine result is not a JSON value');
  }
}

/**
 * The engine answered — but did it answer about *this* snapshot?
 *
 * `data` is compared structurally, not by re-serialising: the engine's JSON
 * writer sorts object keys, so equal bytes and equal text are different
 * questions. Structural equality over the parsed values is the one that
 * matters, and it is what proves nothing was reordered away, dropped, added or
 * rounded on the round trip.
 */
function checkReport(result, snapshot) {
  const keys = result === null || typeof result !== 'object' || Array.isArray(result)
    ? [] : Object.keys(result).sort();
  if (!isDeepStrictEqual(keys, ['checks', 'data'])) {
    refuse('engine_mismatch', 'the engine result is not a verification report');
  }
  if (!isDeepStrictEqual(result.data, snapshot)) {
    refuse('engine_mismatch', 'the engine did not echo back the snapshot it was given');
  }
  const { checks } = result;
  if (checks?.op !== 'snapshot' || checks?.schemaVersion !== SCHEMA_VERSION) {
    refuse('engine_mismatch', 'the engine report does not describe a v1 snapshot verification');
  }
  return checks;
}

/**
 * Read one existing WORK task store and return its engine-verified snapshot.
 *
 * @param {object} options
 * @param {string} options.directory  absolute path of an existing owner-only store
 * @param {{path:string,platform:string,arch:string,sha256:string}} options.artifact
 *        the locally built engine, as `runRuntime` requires
 * @param {AbortSignal} [options.signal]  cancels; observed before any open or
 *        spawn, and again before the settlement is read, so an abort that
 *        lands mid-flight is the caller's outcome rather than a verdict
 * @param {{maxOutputBytes?:number,timeoutMs?:number}} [options.limits]
 *        tighten or loosen the bounds in {@link ENGINE_LIMITS}; `0` or an
 *        absent key falls back to the default, so neither bound can be removed
 * @returns {Promise<{snapshot:object, checks:object}>}
 *   `snapshot` is the value the unchanged reader produced — proven identical to
 *   what the engine verified, and handed back from here rather than from the
 *   engine's reply, so an engine can confirm a caller's data but never supply
 *   it. `checks` is the engine's own report of which scopes it performed, so
 *   "verified" can never be read as "fully verified".
 * @throws {StoreReadError} with a stable `code`:
 *   `invalid_argument`, `store_unreadable`, `engine_unavailable`,
 *   `verification_failed`, `verification_unknown`, `engine_mismatch`.
 *   `verification_unknown` carries a `details.reason` naming what went
 *   unanswered: `no_terminal`, `stdio_unsettled` (no exit status ever
 *   arrived), `truncated_output`, `dirty_exit`, `timeout`,
 *   `output_limit_exceeded`.
 *   A cancellation is not one of these: the signal's own abort reason is
 *   rethrown unchanged — before the open, and again before the settlement is
 *   read — so a cancelled read is never reported as a failed or unknown one.
 */
/** The report route's own option set: the read's four, plus the plan's three. */
const REPORT_OPTION_KEYS = [
  ...OPTION_KEYS, 'source', 'destination', 'target'
];

/** The axis names the engine knows. Declared facts about anything else are refused. */
const REPORT_ID = 'precheck-1';

/**
 * What an identifier may be: bounded, printable, and unable to name anything
 * but itself. No separator of any kind, no leading dot, no whitespace and no
 * control byte — the same rule the engine applies to its own identifiers
 * (`precheck.rs` `identifier`), so a path, a relative path or a traversal is
 * not merely unusual here, it is unrepresentable.
 */
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * A handle is an identity plus the space it lives in — never a path.
 *
 * Validated here as well as in the engine so a malformed one is an
 * `invalid_argument` from this route rather than an engine category, and so a
 * caller cannot smuggle a path in by calling it an identity. The engine itself
 * asks only for a non-empty string (`precheck.rs` `handle`), which a path
 * satisfies; this route is the place that rule is actually enforced, because
 * this route is the one that puts the value in a report (Review B1).
 *
 * The rejected value is never quoted back: a refusal that echoes the path a
 * caller tried to smuggle leaks it just as surely as the report would.
 */
function checkHandle(value, which) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    refuse('invalid_argument', `${which} must be an object of rootIdentity and space`);
  }
  const keys = Object.keys(value).sort();
  if (!isDeepStrictEqual(keys, ['rootIdentity', 'space'])) {
    refuse('invalid_argument', `${which} must have exactly rootIdentity and space`);
  }
  for (const key of keys) {
    if (typeof value[key] !== 'string' || value[key] === '') {
      refuse('invalid_argument', `${which}.${key} must be a non-empty string`);
    }
    if (!IDENTIFIER.test(value[key])) {
      refuse('invalid_argument',
        `${which}.${key} must be a bounded identifier, not a path or free text`);
    }
  }
  return Object.freeze({ rootIdentity: value.rootIdentity, space: value.space });
}

/**
 * Declared reader capabilities, or nothing at all.
 *
 * Absent is a meaningful answer and the safe one: the engine treats an
 * undeclared axis as undetermined and blocks on it. What is refused here is a
 * *malformed* declaration, which must never be read as a capability.
 */
function checkTarget(value) {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    refuse('invalid_argument', 'target must be an object of boolean axis facts');
  }
  for (const fact of Object.values(value)) {
    if (typeof fact !== 'boolean') {
      refuse('invalid_argument', 'every declared axis fact must be a boolean');
    }
  }
  return Object.freeze({ ...value });
}

/**
 * Build the report from the engine's plan, carrying only what G04 allows out.
 *
 * Assembled field by field rather than by spreading the plan, so a field the
 * engine may add later cannot arrive here unreviewed — and so nothing that
 * could hold a body, a change id or a path has a route out. The counts come
 * from the reader's own snapshot, not from the reply.
 */
function freezeReport(plan, checks, snapshot, source, destination, observed) {
  if (plan === null || typeof plan !== 'object' || Array.isArray(plan)) {
    refuse('engine_mismatch', 'the engine plan is not an object');
  }
  if (plan.writeAuthorized !== false) {
    // The engine states this is always false. If it ever is not, the report
    // must not be the thing that passes it on.
    refuse('engine_mismatch', 'the engine plan claimed write authority');
  }
  const binding = plan.sourceBinding;
  const contentTag = binding === null || typeof binding !== 'object'
    ? undefined : binding.contentTag;
  if (typeof contentTag !== 'string' || contentTag === '') {
    refuse('engine_mismatch', 'the engine plan carries no content tag');
  }
  // The plan must be bound to the origin that was observed, which is the one
  // this route sent. If the binding names anything else, the plan is about a
  // source this route did not establish and must not be published as if it
  // were (Review B2).
  if (binding.rootIdentity !== observed.rootIdentity || binding.space !== observed.space) {
    refuse('engine_mismatch', 'the engine plan is bound to a different source');
  }
  return Object.freeze({
    status: plan.status,
    blockers: Object.freeze([...(Array.isArray(plan.blockers) ? plan.blockers : [])]),
    writeAuthorized: false,
    // Caller labels, carried for correlation only — see the route's contract.
    source,
    destination,
    // The one origin fact this route established itself.
    observedSource: observed,
    sourceBinding: Object.freeze({
      rootIdentity: binding.rootIdentity, space: binding.space
    }),
    contentTag,
    counts: Object.freeze({
      records: snapshot.records.length,
      conflicts: snapshot.conflicts.length,
      history: snapshot.history.length,
      bytes: snapshot.bytes
    }),
    observedAxes: Object.freeze({ ...plan.observedAxes }),
    targetSupport: Object.freeze({ ...plan.targetSupport }),
    checks
  });
}

/** The directory's own identity, so a replacement under the same name shows up. */
function identityOf(directory) {
  try {
    const stat = fs.statSync(directory);
    return `${stat.dev}:${stat.ino}`;
  } catch {
    refuse('store_unreadable', 'the store directory could not be identified');
  }
}

/**
 * The origin this route actually *observed*, as a handle.
 *
 * Derived from the verified directory's own `dev:ino` — the same fact the
 * mid-flight check already relies on — through a domain-separated digest, so
 * what leaves here is stable for one directory, different for another, and
 * carries neither the path nor the raw device and inode numbers. It is a
 * finding, never a label: no caller input contributes to it (Review B2).
 *
 * It is also what the engine is given as the plan's `source`, so the plan that
 * comes back is bound to the directory that was read rather than to whatever
 * origin the caller chose to claim.
 */
function observedHandle(identity) {
  const digest = createHash('sha256')
    .update('aigentry-store-origin-v1\u0000')
    .update(identity)
    .digest('hex');
  return Object.freeze({ rootIdentity: `store-${digest.slice(0, 32)}`, space: 'observed' });
}

export async function readVerifiedStore(options) {
  const { directory, artifact, signal, limits } = checkArguments(options);

  // Before the store is opened: a cancelled read must leave the target
  // completely untouched and start no child at all (G01-R).
  signal?.throwIfAborted();

  const snapshot = readSnapshot(directory);

  let batch;
  try {
    batch = await requestBatch({
      artifact,
      // Never the store directory: the child has no business having the data
      // it verifies as its working directory. It is read-only either way, but
      // the narrower of two correct choices is the one to take.
      cwd: os.tmpdir(),
      requests: [{ version: 1, id: REQUEST_ID, op: 'snapshot', payload: snapshot }],
      signal,
      limits
    });
  } catch (error) {
    if (canceled(error, signal)) throw error;
    // `RuntimeError` messages quote the artifact path. Only the stable code
    // crosses this boundary; the message and cause are dropped.
    const reason = typeof error?.code === 'string' ? error.code : 'unknown';
    // A deadline or a budget means the engine ran and we never learned its
    // verdict — that is an unknown outcome, not an engine we could not start.
    if (INCONCLUSIVE.has(reason)) {
      refuse('verification_unknown', 'the engine was cut off before it settled', { reason });
    }
    refuse('engine_unavailable', 'the verification engine could not be run', { reason });
  }

  // `runRuntime` *resolves* on an abort that lands after the spawn: it reports
  // `canceled` rather than throwing, so the catch above never sees it. Without
  // this check the batch below settles as `unknown` and the caller's own
  // cancellation would come back as a verification verdict (Review MUST-3).
  signal?.throwIfAborted();

  const checks = checkReport(settle(batch), snapshot);
  return Object.freeze({ snapshot, checks });
}

/**
 * An opt-in, read-only readiness report over one project store (G04 + G09).
 *
 * The same verified read {@link readVerifiedStore} performs, and then the very
 * snapshot it observed is both verified (`snapshot`) and planned against
 * (`precheck`) by the engine in **one** `requestBatch` — one child, one
 * reading, so the plan cannot be about a different store than the verification.
 *
 * What this is not, deliberately:
 *
 * * **not a precondition.** Nothing here lets `backup` or anything else
 *   proceed; `writeAuthorized` is the engine's own `false` and is carried
 *   through unchanged. No write authority is created, and no CLI op is added —
 *   `snapshot`/`receipt` stay off `ALLOWED_OPS`.
 * * **not a content disclosure.** The report carries counts, handles, the
 *   engine's scope report and precheck's opaque `contentTag`. No record body,
 *   change id, task id or path is in it — the handle fields are constrained to
 *   a bounded identifier charset, so a path cannot be entered as one.
 * * **not an attestation of the caller's labels.** `source` and `destination`
 *   are what the *caller said*, carried for correlation and nothing more.
 *   Exactly one origin fact in the report was established here —
 *   `observedSource`, derived from the verified directory's own `dev:ino` —
 *   and `sourceBinding` is the engine's binding over that same observed
 *   handle, refused if it names anything else. A consumer that reads `source`
 *   as a finding is reading the wrong field; that is why the observed one is
 *   published separately rather than in its place.
 * * **not caller-assertable.** There is no transport, no injectable result and
 *   no way to hand in `checks`, `status` or `writeAuthorized`; an unrecognised
 *   option is refused rather than ignored.
 *
 * Fail-closed, every time: the store's identity *and* its content are re-read
 * after the engine settles and compared with what was sent, so a store that
 * changed, was replaced under the same name, or was damaged mid-flight is
 * refused instead of described. An axis that was not run is reported by the
 * engine as `undetermined`, never as verified, and an undeclared reader
 * capability blocks.
 *
 * @param {object} options
 * @param {string} options.directory absolute path of the store to observe
 * @param {object} options.artifact pinned engine descriptor, as for the read
 * @param {{rootIdentity:string, space:string}} options.source
 * @param {{rootIdentity:string, space:string}} options.destination
 * @param {Record<string, boolean>} [options.target] declared reader
 *        capabilities; absent means undeclared, which blocks rather than passes
 * @param {AbortSignal} [options.signal]
 * @param {{maxOutputBytes?:number,timeoutMs?:number}} [options.limits]
 * @returns {Promise<Readonly<object>>} the frozen report
 * @throws {StoreReadError} with the same stable codes the read uses; a
 *   mid-flight change arrives as `verification_failed` with
 *   `details.reason === 'store_changed'`. A cancellation is rethrown unchanged.
 */
export async function reportStoreReadiness(options) {
  const { directory, artifact, signal, limits } =
    checkArguments(options, REPORT_OPTION_KEYS, 'reportStoreReadiness');
  const source = checkHandle(options.source, 'source');
  const destination = checkHandle(options.destination, 'destination');
  const target = checkTarget(options.target);

  signal?.throwIfAborted();

  const identity = identityOf(directory);
  const observed = observedHandle(identity);
  const snapshot = readSnapshot(directory);

  // `target` is always sent, and `null` is the engine's own form for "no
  // capability information given" — it requires the key and treats a missing
  // one as malformed, so an undeclared reader must be stated, not omitted.
  //
  // The source the engine plans against is the **observed** one, not the
  // caller's label: the engine echoes this identity into `sourceBinding`, so
  // binding it to the directory that was actually read is the only way a
  // consumer can read `sourceBinding` as a finding (Review B2).
  const payload = {
    source: observed,
    destination,
    snapshot,
    target: target === undefined ? null : target
  };

  let batch;
  try {
    batch = await requestBatch({
      artifact,
      cwd: os.tmpdir(),
      requests: [
        { version: 1, id: REQUEST_ID, op: 'snapshot', payload: snapshot },
        { version: 1, id: REPORT_ID, op: 'precheck', payload }
      ],
      signal,
      limits
    });
  } catch (error) {
    if (canceled(error, signal)) throw error;
    const reason = typeof error?.code === 'string' ? error.code : 'unknown';
    if (INCONCLUSIVE.has(reason)) {
      refuse('verification_unknown', 'the engine was cut off before it settled', { reason });
    }
    refuse('engine_unavailable', 'the verification engine could not be run', { reason });
  }

  signal?.throwIfAborted();

  // The verification first: if the engine did not confirm this exact snapshot,
  // there is nothing for a plan to be about.
  const checks = checkReport(settle(batch, 0), snapshot);
  const plan = settle(batch, 1);

  // Across the async boundary. The snapshot was taken before a child ran, and
  // the report is about to be handed to a caller — so the directory's identity
  // and its content are both asked again, and a difference is refused rather
  // than reported. Re-reading is the only honest check available: there is no
  // handle to hold open that would make this atomic.
  if (identityOf(directory) !== identity) {
    refuse('verification_failed', 'the store was replaced while it was being examined',
      { reason: 'store_changed' });
  }
  if (!isDeepStrictEqual(readSnapshot(directory), snapshot)) {
    refuse('verification_failed', 'the store changed while it was being examined',
      { reason: 'store_changed' });
  }

  return freezeReport(plan, checks, snapshot, source, destination, observed);
}
