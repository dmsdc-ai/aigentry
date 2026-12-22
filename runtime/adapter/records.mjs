// adapter/records.mjs — put one change into one *approved, isolated* WORK task
// store, with the locally built offline engine deciding what may happen before
// anything is written.
//
// Task 1384: C02 (record store and conflict preservation), P2 contract layer,
// with REC04 and REC06 as the recovery conditions. This is a private upper
// consumer exactly like `adapter/store.mjs`: not exported from any package
// manifest, not a CLI, and it changes nothing about the existing CLI / MCP /
// SDK / HTTP surfaces.
//
// Division of labour, and it is strict:
//   * all I/O goes through the unchanged `modules/tasks/store.mjs` — this file
//     opens nothing else, writes no file of its own, and never touches a store
//     directory except through that module's handle;
//   * all deciding goes to the engine's `record-decide` op, which is pure: it
//     is handed the facts this adapter read and answers with a typed verdict;
//   * publishing happens only when the verdict names something to publish, and
//     only through `handle.apply()`, the operating writer until G05.
//
// What a success means, and only this: at decision time these facts described
// the store, and the publish the verdict allowed was accepted by the existing
// writer and matched the receipt that was predicted. It is not a certificate
// about the store's origin, about another writer's next move, or about any
// store other than the one directory the caller supplied.
//
// What it never does: open a store the caller did not name, create a store
// (`openMode: 'existing'` always), compact, recover, retry an unknown outcome,
// write twice for one request, or put a filesystem path into a result.

import { createHash } from 'node:crypto';
import os from 'node:os';
import { openStore } from '../../modules/tasks/store.mjs';
import { requestBatch } from './client.mjs';

/**
 * Thrown for every refusal this adapter raises itself. Carries no path, body
 * or id in its message.
 *
 * Wave9 Fix 2: it does carry `published` and, when there is one, `receipt`.
 * A refusal raised *after* a write landed must let the caller see that a write
 * landed — otherwise the one error that matters most is the one that looks
 * like nothing happened. `published` is `false` on every refusal that wrote
 * nothing, which is most of them, and the field is always present so a caller
 * never has to distinguish "false" from "not reported".
 */
export class RecordWriteError extends Error {
  constructor(code, detail, { published = false, receipt = null, durability = null } = {}) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'RecordWriteError';
    this.code = code;
    this.published = published;
    this.receipt = receipt === null ? null : Object.freeze({ ...receipt });
    this.durability = durability;
  }
}

const refuse = (code, detail, extra) => {
  throw new RecordWriteError(code, detail, extra);
};

const INTENTS = Object.freeze(['fresh', 'resume-after-lost-response']);
const CHANGE_KEYS = Object.freeze(['base', 'body', 'changeId', 'id', 'kind', 'source']);
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

const plain = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

/**
 * The body digest the store will record, re-derived here so the decision can
 * happen *before* the write.
 *
 * This mirrors `store.mjs::canonical()` (sorted own string keys, plain JSON
 * only) and nothing more — no new rule, no new limit. Because it is a second
 * implementation of one rule, it is never trusted: every publish below
 * compares the receipt the store actually returned with the digest predicted
 * from this value, and refuses `digest_mismatch` if the two ever disagree.
 * The disagreement is therefore reported, never absorbed.
 */
function canonical(value, depth = 0) {
  if (depth > 32) refuse('body_rejected', 'nested too deeply');
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) refuse('body_rejected', 'non-finite number');
    // store39 / U10. The store refuses an integer outside the exact integer
    // range (`store.mjs`, "integers must be exactly representable"), because
    // beyond it the digits stored are not provably the digits sent. The
    // pre-write rule has to refuse the same documents as the write rule, by
    // name, rather than let the write raise an unnamed error later.
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
      refuse('body_rejected', 'integer outside the exact range');
    }
    return value;
  }
  if (Array.isArray(value)) {
    // Wave18 / C2d. The store requires arrays to be dense (`store.mjs:472`).
    // `map` skips holes and `JSON.stringify` writes them as `null`, so a sparse
    // array used to be digested here as though the holes were data: the engine
    // decided over a document the store would then refuse to write. The
    // pre-write rule and the write rule must refuse the same documents, not
    // merely agree on the ones both accept.
    if (Object.keys(value).length !== value.length) {
      refuse('body_rejected', 'array has holes');
    }
    return value.map((item) => canonical(item, depth + 1));
  }
  if (!plain(value)) refuse('body_rejected', 'not plain JSON data');
  // The store's other unmirrored check (`store.mjs:476`). A symbol key is own
  // and enumerable but invisible to `Object.keys`, so it never reached the
  // digest and the store refused the write afterwards.
  if (Object.getOwnPropertySymbols(value).length !== 0) {
    refuse('body_rejected', 'symbol key');
  }
  // `Object.create(null)`, not `{}` — and `define`, not assignment.
  //
  // Wave13 / Sweep1 `records.mjs:94`. A body that came off a wire can carry a
  // `"__proto__"` key as a real own property (`JSON.parse` makes one; an object
  // literal cannot). Assigning it onto a `{}` literal hits the prototype
  // setter: the key never becomes data, it vanishes from the digested value,
  // and the accumulator's own prototype is replaced instead. The store does not
  // do that — its `canonical()` uses `Object.defineProperty` (`store.mjs:298`,
  // `:482`) and keeps the key as data — so the two rules digested different
  // values, and the disagreement surfaced only as a post-write
  // `receipt_mismatch`, after the change had been published.
  //
  // Both halves are needed: a null prototype means there is no setter to hit,
  // and defining rather than assigning means no inherited setter on any other
  // key can intercept one either.
  const out = Object.create(null);
  for (const key of Object.keys(value).sort()) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!Object.hasOwn(descriptor, 'value')) refuse('body_rejected', 'accessor');
    if (descriptor.value === undefined) refuse('body_rejected', 'undefined');
    Object.defineProperty(out, key, {
      value: canonical(descriptor.value, depth + 1),
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return out;
}

/**
 * The digest `putRecord` will predict for one body, or the refusal that body
 * earns — the single entry point to the rule above.
 *
 * Exported for the generated agreement check in
 * `acceptance/records.test.mjs`, which compares this rule with the store's own
 * over hundreds of documents. It is the function `putRecord` itself uses, so
 * the check cannot drift from the behaviour it is about.
 */
export function predictBodyDigest(body) {
  return sha256(JSON.stringify(canonical(body)));
}

/** Argument checking, before a store is opened and before any child runs. */
function checkArguments(options) {
  if (!plain(options)) refuse('invalid_arguments', 'options must be a plain object');
  const keys = Object.keys(options).sort();
  const allowed = ['artifact', 'change', 'directory', 'intent', 'limits', 'signal'];
  for (const key of keys) {
    if (!allowed.includes(key)) refuse('invalid_arguments', 'unknown option');
  }
  if (typeof options.directory !== 'string' || options.directory.length === 0) {
    refuse('invalid_arguments', 'directory must be a non-empty path');
  }
  // The same pinned descriptor `adapter/store.mjs` requires: a locally built
  // engine named by the caller, never a default baked in here.
  if (!plain(options.artifact) || typeof options.artifact.path !== 'string') {
    refuse('invalid_arguments', 'artifact must be the locally built artifact descriptor');
  }
  if (!INTENTS.includes(options.intent)) refuse('invalid_arguments', 'unknown intent');
  if (!plain(options.change)) refuse('invalid_arguments', 'change must be a plain object');
  const given = Object.keys(options.change).sort();
  if (given.length !== CHANGE_KEYS.length || !CHANGE_KEYS.every((k, i) => given[i] === k)) {
    refuse('invalid_arguments', 'change must carry exactly the six C02 fields');
  }
  // The id is required to arrive already normalized: this adapter does not
  // reimplement `normalizeId()`, so it refuses what it cannot speak for.
  if (typeof options.change.id !== 'string' || options.change.id.length === 0) {
    refuse('invalid_arguments', 'id must be a non-empty string');
  }
  if (!Number.isInteger(options.change.base) || options.change.base < 0) {
    refuse('invalid_arguments', 'base must be a natural number');
  }
}

/**
 * Turn one snapshot into exactly the facts the kernel accepts.
 *
 * `history` is the whole ledger, retired rows included: `history()` seeds the
 * replay from the checkpoint's own slots (store.mjs:641), so a compacted store
 * still reports every committed changeId and its digest. Duplicate detection
 * therefore keeps working across compaction, which is what "serialization or
 * compaction must not change what an existing digest means" requires.
 */
function factsOf(snapshot, durability) {
  const fingerprint = (row) =>
    sha256(JSON.stringify([row.source, row.kind, row.id, row.base, row.digest]));
  return {
    durability,
    nextSlot: snapshot.slots + 1,
    live: snapshot.records.map(({ source, kind, id, revision, slot }) => ({
      source, kind, id, revision, slot,
    })),
    committed: snapshot.history.map((row) => ({
      source: row.source,
      kind: row.kind,
      id: row.id,
      changeId: row.changeId,
      fingerprint: fingerprint(row),
      base: row.base,
      head: row.head,
      revision: row.revision,
      slot: row.slot,
      digest: row.digest,
      status: row.status,
    })),
    conflicted: snapshot.conflicts.map(({ source, kind, id }) => ({ source, kind, id })),
  };
}

/**
 * What the store reports about the snapshot the facts came from — Wave9 Fix 1.
 *
 * The store module reports no verification status of its own: its whole handle
 * is `dir`, the `apply*` family, `snapshot()`, `compact()` and `recover()`.
 * What `snapshot()` *does* report is all-or-nothing and is a real check —
 * `history()` replays every retained slot, reconstructs each body, re-digests
 * it, requires the run to be dense and the checkpoint ledger to agree, and
 * **throws** when any of that fails. So "the store returned a snapshot" is an
 * observation and "the store refused to report one" is a different
 * observation. Neither is an assumption, and there is no branch in this file
 * that reaches `verified` without an engine answer about that exact snapshot.
 *
 * Three values from two independent observations:
 *   * `verified`     — `snapshot()` returned it *and* the engine verified it;
 *   * `not-verified` — the engine was handed a snapshot and refused it, i.e.
 *                      the store and the engine disagree about the same bytes;
 *   * `not-observed` — the store could not report a snapshot at all, or no
 *                      verification was performed.
 *
 * Opening and reporting are two different observations and are kept apart: a
 * store that cannot be *opened* is not an unverifiable store, it is not a
 * store this call may speak about at all, so that refusal passes straight
 * through as it always did (and still creates nothing). Only a store that
 * opened and then could not report its snapshot is `not-observed`.
 */
/**
 * rec5. The change-id namespace the metadata journal mints into
 * (`journal.mjs`'s `j<layout>.<seq>.<32 hex>`). Matched on the shape of the
 * namespace, not on one layout number, so a later layout is covered too.
 */
const RESERVED_CHANGE_ID = /^j\d+\./;

/**
 * Does this store hold the journal's own reserved record?
 *
 * The record key is read from `journal.mjs` itself, so there is one definition
 * of it — but *lazily*, inside this call: `journal.mjs` already imports the
 * sync-state adapter, and a load-time edge from here would drag that cycle
 * into every importer of this file (the temporal-dead-zone failure g8e
 * measured). The import is cached after the first call.
 */
/**
 * rec6. Asked of `history`, not of `records`.
 *
 * `records` is the *current* record set. A journal directory whose metadata
 * change is in the store but is not current — the reviewer's "before its first
 * `commit()`", measurable here as a first change whose base the store did not
 * accept, which lands as a conflicting slot — answered `false` and let
 * `putRecord` write a foreign record into it. `history` holds every slot ever
 * applied, in any status, so the question asked is the right one: *has this
 * directory ever been written to as the journal?* A directory that has is the
 * journal's, whatever state its own record is in at this moment.
 *
 * It is not widened further than that: an ordinary task store, with as much
 * history of its own as it likes, still has no slot under the journal's record
 * key and is still accepted.
 */
async function holdsJournalRecord(snapshot) {
  const { JOURNAL_RECORD } = await import('../../modules/sync/journal.mjs');
  const isJournalKey = (entry) => entry.source === JOURNAL_RECORD.source
    && entry.kind === JOURNAL_RECORD.kind && entry.id === JOURNAL_RECORD.id;
  // `history` is the authority; `records` is kept in the test so a store that
  // somehow reports a current record without a slot is still caught.
  const slots = Array.isArray(snapshot.history) ? snapshot.history : [];
  return slots.some(isJournalKey) || snapshot.records.some(isJournalKey);
}

function readFacts(directory) {
  // The one and only store this call opens, and never as a creation. A
  // failure here is the caller's own — a missing or unusable target — and is
  // not reinterpreted as a durability verdict.
  const handle = openStore(directory, { openMode: 'existing' });
  try {
    return { handle, snapshot: handle.snapshot(), reported: null };
  } catch (error) {
    // Only one of the store's own fixed sentences crosses this boundary.
    const text = typeof error?.message === 'string' ? error.message : '';
    return {
      handle,
      snapshot: null,
      reported: text.startsWith('Task store') ? text : 'the store reported no snapshot',
    };
  }
}

/**
 * Have the engine verify this exact snapshot, and report what it answered.
 *
 * Returns `verified` only on an engine answer about this snapshot, and
 * `not-verified` when the engine was handed it and refused it. An engine that
 * could not be run, or was cut off, yields neither: that is `not-observed`,
 * because nothing was checked.
 */
async function verifySnapshot({ artifact, snapshot, signal, limits }) {
  let batch;
  try {
    batch = await requestBatch({
      artifact,
      cwd: os.tmpdir(),
      requests: [{ version: 1, id: 'verify', op: 'snapshot', payload: snapshot }],
      signal,
      limits,
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    return 'not-observed';
  }
  signal?.throwIfAborted();
  const settlement = batch.settlements?.[0];
  // The engine looked at it and rejected it: store and engine disagree about
  // the same bytes. That is a verdict, not a missing observation.
  if (settlement?.status === 'error') return 'not-verified';
  if (settlement?.status !== 'ok') return 'not-observed';
  const { exit, truncated } = batch;
  const unfinished = exit.code === null && exit.signal === null
    ? true : truncated || exit.code !== 0 || exit.signal !== null;
  return unfinished ? 'not-observed' : 'verified';
}

/**
 * Settle the single response of a one-request batch.
 *
 * The three outcomes are kept apart rather than collapsed: the engine
 * *refused* the request, the engine *never answered* it, or the engine
 * answered. Only the third may lead to a write, and an unknown outcome stays
 * unknown — nothing is retried here.
 */
function settle(batch, index = 0) {
  const { settlements, truncated, exit } = batch;
  const settlement = settlements?.[index];
  if (settlement?.status === 'error') {
    // The engine's category is a stable `&'static str` carrying no payload.
    refuse('engine_refused', settlement.error);
  }
  if (settlement?.status !== 'ok') refuse('engine_unsettled', 'no terminal');
  const unfinished = exit.code === null && exit.signal === null ? 'stdio_unsettled'
    : truncated ? 'truncated_output'
      : (exit.code !== 0 || exit.signal !== null) ? 'dirty_exit'
        : null;
  if (unfinished !== null) refuse('engine_unsettled', unfinished);
  let value;
  try {
    value = JSON.parse(settlement.resultText);
  } catch {
    refuse('engine_refused', 'unreadable result');
  }
  if (!plain(value)) refuse('engine_refused', 'result is not an object');
  return value;
}

/**
 * Put one change into one approved, isolated store — or find out that it is
 * already there, that it must be preserved as a conflict, or that nothing may
 * happen at all.
 *
 * @param {object} options
 * @param {string} options.directory an existing owner-only store directory
 * @param {{path:string}} options.artifact the locally built engine descriptor
 * @param {'fresh'|'resume-after-lost-response'} options.intent why you are asking
 * @param {object} options.change `{ changeId, source, kind, id, base, body }`
 * @param {AbortSignal} [options.signal]
 * @param {object} [options.limits]
 * @returns {Promise<Readonly<object>>} `{ verdict, receipt, published }`
 */
export async function putRecord(options) {
  checkArguments(options);
  const { directory, artifact, intent, change, signal, limits } = options;

  // rec5 (Wave22Review Group 1). This function takes the caller's directory
  // *and* change id, and the metadata journal shares this store, so without
  // these two refusals an in-tree writer can put a record into the journal's
  // own directory and can spell its id in the journal's own namespace. g8e
  // closed the read side; this is the write side, and it is closed outright
  // rather than filtered, because neither is of any use to a records caller.
  if (RESERVED_CHANGE_ID.test(change.changeId)) {
    refuse('reserved_change_id', 'the metadata journal owns this change-id namespace');
  }

  // Before the store is opened: a cancelled request must leave the target
  // untouched and start no child at all.
  signal?.throwIfAborted();

  // The one and only store this call ever opens, and never as a creation: a
  // write contract on an isolated copy still does not get to invent the copy.
  const { handle, snapshot, reported } = readFacts(directory);
  if (snapshot !== null && (await holdsJournalRecord(snapshot))) {
    refuse('journal_directory', 'this directory belongs to the metadata journal');
  }
  const digest = predictBodyDigest(change.body);

  // Wave9 Fix 1: when the store could not report a snapshot there is no
  // ledger to send, and the adapter does not invent an empty one — an empty
  // ledger and an unobserved ledger are the two things this fix exists to keep
  // apart. The absence is sent *as* an absence and the kernel decides from it,
  // so there is exactly one implementation of the rule.
  //
  // `verified` is only ever reached by asking the engine to verify *this*
  // snapshot, with the existing `snapshot` op, and getting an answer back.
  // That costs a second child per write; the alternative is to claim a
  // verification that nobody performed, which is the defect being fixed.
  const durability = snapshot === null
    ? 'not-observed'
    : await verifySnapshot({ artifact, snapshot, signal, limits });
  const facts = snapshot === null
    ? { durability, nextSlot: null, live: null, committed: null, conflicted: null }
    : factsOf(snapshot, durability);

  let answer;
  try {
    answer = settle(await requestBatch({
      artifact,
      // Never the store directory: the child has no business having the data
      // it decides about as its working directory.
      cwd: os.tmpdir(),
      requests: [{
        version: 1,
        id: 'record-decide',
        op: 'record-decide',
        payload: {
          intent,
          change: {
            source: change.source, kind: change.kind, id: change.id,
            changeId: change.changeId, base: change.base, digest,
          },
          facts,
        },
      }],
      signal,
      limits,
    }));
  } catch (error) {
    if (error instanceof RecordWriteError) throw error;
    if (error?.name === 'AbortError') throw error;
    // `RuntimeError` messages quote the artifact path; only the code crosses.
    refuse('engine_unavailable', typeof error?.code === 'string' ? error.code : 'unknown');
  }
  // `runRuntime` resolves rather than throws on an abort that lands after the
  // spawn, so the caller's own cancellation is checked again here instead of
  // coming back as a verdict.
  signal?.throwIfAborted();
  return publishIfAllowed(handle, change, digest, answer, { durability, reported });
}

const VERDICTS = Object.freeze([
  'applied', 'duplicate', 'conflict-preserved', 'refused', 'unconfirmed-after-publish',
]);

/**
 * Honour one verdict, and only what it allows.
 *
 * A verdict that names nothing to publish never reaches `apply()`, so "a
 * repeated request writes nothing more" is a property of this control flow and
 * not of a comparison made afterwards. When a publish *is* allowed, the
 * existing writer performs it and its receipt is checked field by field
 * against the one the kernel predicted: a disagreement is reported as
 * `receipt_mismatch` rather than being smoothed over, because the kernel
 * decided from facts that may have gone stale between the read and the write.
 */
function publishIfAllowed(handle, change, digest, answer, observed) {
  const verdict = answer.verdict;
  // Every answer says what was observed about the facts it came from.
  const seen = Object.freeze({ durability: observed.durability, reported: observed.reported });
  if (!VERDICTS.includes(verdict)) refuse('engine_refused', 'unknown verdict');

  if (verdict === 'refused') {
    const category = answer.reason?.category;
    refuse('change_refused', typeof category === 'string' ? category : 'unknown',
      { durability: observed.durability });
  }
  if (verdict === 'unconfirmed-after-publish') {
    // REC04. The caller is told to look again and nothing is written; this
    // adapter does not re-read on its own, because a second read it chose
    // itself would be a retry of an unknown outcome.
    return Object.freeze({
      verdict, receipt: null, published: false, ...seen,
      lookUpAgain: Object.freeze({ ...answer.lookUpAgain }),
    });
  }
  if (verdict === 'duplicate') {
    return Object.freeze({
      verdict, receipt: Object.freeze({ ...answer.receipt }), published: false, ...seen,
    });
  }

  // applied | conflict-preserved — the only two that may write, and both write
  // exactly once, through the operating writer.
  const predicted = answer.receipt;
  if (!plain(predicted) || predicted.digest !== digest) {
    refuse('digest_mismatch', 'the engine decided about a different body');
  }
  const receipt = handle.apply({
    changeId: change.changeId, source: change.source, kind: change.kind,
    id: change.id, base: change.base, body: change.body,
  });
  // Wave9 Fix 2. The write has happened by now. A disagreement with the
  // prediction is still reported — the facts may have gone stale between the
  // read and the write, and smoothing that over would hide it — but the error
  // carries the receipt the store actually returned and `published: true`, so
  // the caller can tell that a write landed and which one. Without that, the
  // one error that matters most is the one that looks like nothing happened.
  // The field name is a field name; no body, path or id goes with it.
  for (const field of Object.keys(predicted)) {
    if (field === 'duplicate') continue;
    if (receipt[field] !== predicted[field]) {
      refuse('receipt_mismatch', field, { published: !receipt.duplicate, receipt });
    }
  }
  if (receipt.duplicate) {
    // The store found the change already committed although the facts said it
    // was not: the store is right, and the caller is told it was a duplicate.
    return Object.freeze({
      verdict: 'duplicate', receipt: Object.freeze({ ...receipt }), published: false, ...seen,
    });
  }
  return Object.freeze({
    verdict, receipt: Object.freeze({ ...receipt }), published: true, ...seen,
  });
}
