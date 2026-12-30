// E06 — opt-in work-context selection: the existing projector's items, judged
// by the engine's `context` operator.
//
// This is a seam, not a new surface. There is no CLI verb, no new op and no
// change to the legacy path: `modules/knowledge/{context,projector}.mjs` and
// `modules/knowledge/cli.mjs` keep their behaviour and remain the default. A
// caller opts in by importing this module.
//
// What it does, in order:
//   1. check its own arguments, strictly, and narrow the caller's limits;
//   2. read the caller's binding *before* anything else and refuse a request
//      made on behalf of another owner or another project;
//   3. hand the context to the real `projectContext` — the product's own
//      validator — and refuse the whole request if it refuses;
//   4. build one item per projected decision from the caller's *explicit*
//      preauthorization table; a decision with no entry is refused, never
//      defaulted;
//   5. resolve the engine from the fixed package-local path and the caller's
//      required digest;
//   6. send exactly one `context` batch through the real `requestBatch`;
//   7. re-read the binding *after* the wait and refuse if identity, project or
//      generation moved while we waited;
//   8. return only the ordered approved output, the estimates and the
//      exclusions.
//
// What it never does: read a file, a vault, a repository or a loader; touch a
// host, a network or a provider; perform any action; or put a summary, a link
// or any other raw text into its answer. Everything it judges is synthetic and
// explicitly approved by its caller.
//
// Trust boundary: the preauthorization table and the binding are the caller's,
// and this module is for a trusted in-process caller that already holds them.
// It is not an HTTP handler, and `matched`-style output is an observation of
// what the caller declared — it grants nothing.
import os from 'node:os';
import { promises as fsp } from 'node:fs';
import { createHash } from 'node:crypto';

import { requestBatch } from './client.mjs';
import { assertUnlinkedPath, enginePath } from './cli.mjs';
import { projectContext } from '../../modules/knowledge/context.mjs';

const WIRE_VERSION = 1;
const REQUEST_ID = 'context-1';
const OP = 'context';

/** The seam's own ceilings. A caller may ask for less, never for more. */
export const ENGINE_LIMITS = Object.freeze({
  maxOutputBytes: 1 << 20,
  timeoutMs: 15_000
});

const ARGUMENT_KEYS = Object.freeze([
  'project', 'owner', 'task', 'context', 'approvals', 'binding',
  'budgetTokens', 'requestGeneration', 'metaRoot', 'sha256', 'signal', 'limits'
]);
const LIMIT_KEYS = Object.freeze(['maxOutputBytes', 'timeoutMs']);
const APPROVAL_KEYS = Object.freeze([
  'required', 'estimatedTokens', 'generation', 'revoked', 'visibility', 'owner', 'project'
]);
const HEX64 = /^[0-9a-f]{64}$/;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** A refusal from this seam. The code is stable; the message carries no data. */
export class ContextError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.name = 'ContextError';
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

const refuse = (code, message, detail) => {
  throw new ContextError(code, message, detail);
};

const plain = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Narrow the caller's limits against {@link ENGINE_LIMITS}. A value above the
 * ceiling is clamped to it; anything that is not a positive safe integer, or a
 * key this route does not understand, is a refusal rather than a default.
 */
export function narrowLimits(limits) {
  if (limits === undefined) return ENGINE_LIMITS;
  if (!plain(limits)) refuse('invalid_argument', 'limits must be a plain object');
  for (const key of Reflect.ownKeys(limits)) {
    if (typeof key !== 'string' || !LIMIT_KEYS.includes(key)) {
      refuse('invalid_argument', 'an unsupported limit key was supplied');
    }
    const value = limits[key];
    if (!Number.isSafeInteger(value) || value <= 0) {
      refuse('invalid_argument', 'a limit must be a positive safe integer');
    }
  }
  return Object.freeze({
    maxOutputBytes: Math.min(limits.maxOutputBytes ?? ENGINE_LIMITS.maxOutputBytes,
      ENGINE_LIMITS.maxOutputBytes),
    timeoutMs: Math.min(limits.timeoutMs ?? ENGINE_LIMITS.timeoutMs, ENGINE_LIMITS.timeoutMs)
  });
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

/** Strict argument validation. Everything is checked before any work. */
function checkArguments(options) {
  if (!plain(options)) refuse('invalid_argument', 'options must be a plain object');
  for (const key of Reflect.ownKeys(options)) {
    if (typeof key !== 'string' || !ARGUMENT_KEYS.includes(key)) {
      refuse('invalid_argument', 'an unsupported option was supplied');
    }
  }
  const {
    project, owner, task, context, approvals, binding,
    budgetTokens, requestGeneration, metaRoot, sha256, signal, limits
  } = options;

  if (typeof project !== 'string' || !LABEL.test(project)) {
    refuse('invalid_argument', 'project must be a label');
  }
  if (typeof owner !== 'string' || !LABEL.test(owner)) {
    refuse('invalid_argument', 'owner must be a label');
  }
  if (task !== undefined && typeof task !== 'string') {
    refuse('invalid_argument', 'task must be a string when given');
  }
  if (!plain(context)) refuse('invalid_argument', 'context must be a plain object');
  if (!plain(approvals)) refuse('invalid_argument', 'approvals must be a plain object');
  if (typeof binding !== 'function') refuse('invalid_argument', 'binding must be a function');
  if (budgetTokens !== undefined
    && (!Number.isSafeInteger(budgetTokens) || budgetTokens < 0)) {
    refuse('invalid_argument', 'budgetTokens must be a non-negative safe integer');
  }
  if (requestGeneration !== undefined && !Number.isSafeInteger(requestGeneration)) {
    refuse('invalid_argument', 'requestGeneration must be a safe integer');
  }
  if (typeof metaRoot !== 'string' || !isNativeRoot(metaRoot)) {
    refuse('invalid_argument', 'metaRoot must be an absolute path');
  }
  if (typeof sha256 !== 'string' || !HEX64.test(sha256)) {
    refuse('invalid_argument', 'sha256 must be a lower-case hex digest');
  }
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    refuse('invalid_argument', 'signal must be a real AbortSignal');
  }
  return {
    project, owner, task: task ?? '', context, approvals, binding,
    budgetTokens, requestGeneration, metaRoot, sha256, signal,
    limits: narrowLimits(limits)
  };
}

/** The caller's binding, read now. Never cached: that is the whole point. */
function readBinding(binding) {
  let seen;
  try {
    seen = binding();
  } catch {
    refuse('authority_unavailable', 'the binding could not be read');
  }
  if (!plain(seen)) refuse('authority_unavailable', 'the binding is not a record');
  const { owner, project, generation } = seen;
  if (typeof owner !== 'string' || typeof project !== 'string'
    || !Number.isSafeInteger(generation)) {
    refuse('authority_unavailable', 'the binding is malformed');
  }
  return { owner, project, generation };
}

/** One engine item per projected decision, from the explicit approval table. */
function itemsFor(projected, approvals) {
  return projected.decisions.map((row) => {
    if (!Object.hasOwn(approvals, row.id)) {
      // Fail closed: an item nobody approved is not judged, not defaulted.
      refuse('unapproved_item', 'a projected decision has no explicit approval');
    }
    const approval = approvals[row.id];
    if (!plain(approval)) refuse('invalid_argument', 'an approval must be a plain object');
    for (const key of Reflect.ownKeys(approval)) {
      if (typeof key !== 'string' || !APPROVAL_KEYS.includes(key)) {
        refuse('invalid_argument', 'an unsupported approval field was supplied');
      }
    }
    const { required, estimatedTokens, generation, revoked, visibility, owner, project }
      = approval;
    if (typeof required !== 'boolean') refuse('invalid_argument', 'required must be a boolean');
    if (typeof revoked !== 'boolean') refuse('invalid_argument', 'revoked must be a boolean');
    if (!Number.isSafeInteger(estimatedTokens) || estimatedTokens < 0) {
      // No heuristic is invented here: an estimate is the caller's declared
      // number or the request is refused.
      refuse('invalid_argument', 'estimatedTokens must be a non-negative safe integer');
    }
    if (!Number.isSafeInteger(generation)) {
      refuse('invalid_argument', 'an approval generation must be a safe integer');
    }
    if (typeof visibility !== 'string') refuse('invalid_argument', 'visibility must be a string');
    if (typeof owner !== 'string') refuse('invalid_argument', 'an approval owner must be a string');
    if (typeof project !== 'string') {
      refuse('invalid_argument', 'an approval project must be a string');
    }
    return {
      id: row.id,
      project,
      owner,
      kind: 'decision',
      required,
      // The prose goes to the local engine for dedup and relevance only, and
      // never comes back out of this module.
      text: row.summary,
      estimated_tokens: estimatedTokens,
      generation,
      revoked,
      visibility
    };
  });
}

/** The engine, from the fixed package-local path and the caller's digest. */
async function resolveEngine(metaRoot, sha256) {
  let file;
  try {
    // Takes the *root*: it walks every component to the fixed package-local
    // path and refuses a symlink anywhere along it.
    file = await assertUnlinkedPath(metaRoot);
  } catch {
    return null;
  }
  if (file !== enginePath(metaRoot)) return null;
  let actual;
  try {
    const hash = createHash('sha256');
    hash.update(await fsp.readFile(file));
    actual = hash.digest('hex');
  } catch {
    return null;
  }
  if (actual !== sha256) return { mismatch: true };
  return { artifact: { path: file, platform: process.platform, arch: process.arch, sha256 } };
}

const canceled = (error, signal) =>
  signal?.aborted === true && (error === signal.reason || error?.name === 'AbortError');

/** Turn the engine's single settlement into this seam's answer. */
function settle(batch) {
  const settlement = batch?.settlements?.[0];
  if (settlement?.status === 'error') {
    const code = typeof settlement.error === 'string' ? settlement.error : 'engine_error';
    // The engine's own stale-request guard is reported as itself.
    if (code === 'stale_request') refuse('stale_request', 'the request generation is stale');
    refuse('context_refused', 'the engine refused the request', { reason: code });
  }
  if (settlement?.status !== 'ok' || typeof settlement.resultText !== 'string') {
    refuse('context_unknown', 'the engine did not settle the request');
  }
  // The client hands back the result member as text, so a malformed body is a
  // refusal here rather than something half-read.
  let r;
  try {
    r = JSON.parse(settlement.resultText);
  } catch {
    refuse('context_unknown', 'the engine answer could not be read');
  }
  if (!plain(r)) refuse('context_unknown', 'the engine answer is not a record');
  const included = Array.isArray(r.included) ? r.included : [];
  return Object.freeze({
    status: r.status,
    project: r.project,
    // Only the approved ids, in the engine's order.
    order: Object.freeze(included.map((row) => row.id)),
    included: Object.freeze(included.map((row) => Object.freeze({
      id: row.id,
      reason: row.reason,
      relevance: row.relevance,
      estimated_tokens: row.estimated_tokens,
      order: row.order
    }))),
    excluded: Object.freeze((Array.isArray(r.excluded) ? r.excluded : [])
      .map((row) => Object.freeze({ id: row.id, reason: row.reason }))),
    estimate: Object.freeze({ ...r.estimate }),
    split: Object.freeze((Array.isArray(r.split) ? r.split : []).map((part) => Object.freeze({
      part: part.part,
      ids: Object.freeze([...(part.ids ?? [])]),
      estimated_tokens: part.estimated_tokens
    }))),
    external_requests: r.external_requests
  });
}

/**
 * Select the work context for one project.
 *
 * @param {object} options
 * @param {string} options.project          the project asked about
 * @param {string} options.owner            the owner asked about
 * @param {string} [options.task]           task terms, for relevance only
 * @param {object} options.context          a synthetic work context
 * @param {object} options.approvals        id → explicit preauthorization
 * @param {Function} options.binding        read before *and* after the wait
 * @param {number} [options.budgetTokens]   absent ⇒ `budget_unknown`
 * @param {number} [options.requestGeneration]
 * @param {string} options.metaRoot         the package root (trusted caller)
 * @param {string} options.sha256           the required engine digest
 * @param {AbortSignal} [options.signal]
 * @param {object} [options.limits]         narrowed, never widened
 * @returns {Promise<object>} frozen: status, project, order, included,
 *   excluded, estimate, split, external_requests. Never prose or links.
 * @throws {ContextError} for every refusal; the caller's own abort is rethrown
 *   unchanged.
 */
export async function selectWorkContext(options) {
  const checked = checkArguments(options);
  const {
    project, owner, task, context, approvals, binding,
    budgetTokens, requestGeneration, metaRoot, sha256, signal, limits
  } = checked;

  signal?.throwIfAborted();

  // Identity first: a request on behalf of someone else, or about a project
  // this binding is not for, is refused before anything is read or built.
  const pinned = readBinding(binding);
  if (pinned.owner !== owner) refuse('not_owned', 'the binding is for another owner');
  if (pinned.project !== project) refuse('project_mismatch', 'the binding is for another project');

  // The product's own validator decides what a context is. If it refuses, the
  // whole request is refused — never patched, never partially accepted.
  let projected;
  try {
    projected = projectContext(context, project);
  } catch {
    refuse('context_rejected', 'the work context was refused by the projector');
  }

  const items = itemsFor(projected, approvals);

  const engine = await resolveEngine(metaRoot, sha256);
  if (engine === null) refuse('engine_unavailable', 'the context engine could not be resolved');
  if (engine.mismatch) refuse('engine_digest_mismatch', 'the engine is not the expected build');

  signal?.throwIfAborted();

  const payload = {
    project,
    owner,
    task,
    current_generation: pinned.generation,
    items
  };
  if (requestGeneration !== undefined) payload.request_generation = requestGeneration;
  if (budgetTokens !== undefined) payload.budget_tokens = budgetTokens;

  let batch;
  try {
    batch = await requestBatch({
      artifact: engine.artifact,
      // Never a project or data directory: the child has no business having
      // one, and it is read-only either way.
      cwd: os.tmpdir(),
      requests: [{ version: WIRE_VERSION, id: REQUEST_ID, op: OP, payload }],
      signal,
      limits
    });
  } catch (error) {
    if (canceled(error, signal)) throw error;
    // Only the stable code crosses this boundary: a `RuntimeError` message
    // quotes the artifact path.
    const reason = typeof error?.code === 'string' ? error.code : 'unknown';
    refuse('engine_unavailable', 'the context engine could not be run', { reason });
  }

  // `runRuntime` resolves on an abort that lands after the spawn, so without
  // this the caller's own cancellation would come back as an answer.
  signal?.throwIfAborted();

  // The binding is read again, after the wait. A project switch, an owner
  // change or a generation bump while we waited means this answer is about
  // authority the caller no longer has — it is refused, never merged.
  const now = readBinding(binding);
  if (now.owner !== pinned.owner || now.project !== pinned.project
    || now.generation !== pinned.generation) {
    refuse('authority_changed', 'the binding moved while the engine was consulted');
  }

  return settle(batch);
}
