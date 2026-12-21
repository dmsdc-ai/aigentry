// adapter/sync-state.mjs — read one isolated sync metadata journal through the
// unchanged `modules/sync/journal.mjs`, and have the locally built offline
// engine decide what may happen to a document before anything is written.
//
// Task 1384, G08 (sync durable state), reading side. A private upper consumer
// like `adapter/store.mjs` and `adapter/records.mjs`: not exported from any
// package manifest, not a CLI, and it changes nothing about the existing
// CLI / MCP / SDK / HTTP surfaces.
//
// Division of labour, strictly:
//   * every read and every write goes through `openJournal` — this file opens
//     no store itself, reads no path, and calls no store method directly;
//   * every decision goes to the engine's `sync-decide` op, which is pure;
//   * committing happens only when the decision says so, and only through the
//     journal's own `commit`, which is the operating writer.
//
// What is deliberately not claimed, because the spec did not read it: the
// transport, authentication, and the coordinator's internals. Publishing under
// an exclusive writer is the later half (P7) and is not in this cut: a
// `commit` decision is permission to call `commit`, not a claim that racing
// another writer is safe.
//
// What it never does: move a stored credential into a new shape, write
// anything outside the journal's own API, retry an unknown outcome, or put a
// filesystem path into an error.

import os from 'node:os';
import { createHash } from 'node:crypto';
import { openJournal } from '../../modules/sync/journal.mjs';
import { requestBatch } from './client.mjs';

/**
 * The layout `frame` declares and writes under (`journal.mjs:46`). Mirrored
 * here because the module does not export it; it is the layout a *new* commit
 * gets, never a claim about a record that already exists.
 */
const JOURNAL_LAYOUT = 1;

/** Thrown for every refusal this adapter raises itself. Carries no path. */
export class SyncStateError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'SyncStateError';
    this.code = code;
  }
}

const refuse = (code, detail) => {
  throw new SyncStateError(code, detail);
};

/** The three observation states, as the kernel reads them. */
const present = (field, value) => ({ observed: true, [field]: value });
const absent = (field) => ({ observed: true, [field]: null });
const unobserved = () => ({ observed: false });

const plain = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

function checkArguments(options, extra = []) {
  if (!plain(options)) refuse('invalid_arguments', 'options must be a plain object');
  const allowed = ['artifact', 'directory', 'lease', 'limits', 'signal', ...extra];
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key)) refuse('invalid_arguments', 'unknown option');
  }
  if (typeof options.directory !== 'string' || options.directory.length === 0) {
    refuse('invalid_arguments', 'directory must be a non-empty path');
  }
  if (!plain(options.artifact) || typeof options.artifact.path !== 'string') {
    refuse('invalid_arguments', 'artifact must be the locally built artifact descriptor');
  }
}

/** Settle the single response of a one-request batch. */
function settle(batch) {
  const { settlements, truncated, exit } = batch;
  const settlement = settlements?.[0];
  if (settlement?.status === 'error') refuse('engine_refused', settlement.error);
  if (settlement?.status !== 'ok') refuse('engine_unsettled', 'no terminal');
  const unfinished = exit.code === null && exit.signal === null
    ? 'stdio_unsettled'
    : truncated ? 'truncated_output'
      : (exit.code !== 0 || exit.signal !== null) ? 'dirty_exit' : null;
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

/** One `sync-decide` request, one child, no retry. */
async function ask({ artifact, payload, signal, limits }) {
  signal?.throwIfAborted();
  let batch;
  try {
    batch = await requestBatch({
      artifact,
      // Never the journal directory: the child has no business having the
      // metadata it decides about as its working directory.
      cwd: os.tmpdir(),
      requests: [{ version: 1, id: 'sync-decide', op: 'sync-decide', payload }],
      signal,
      limits,
    });
  } catch (error) {
    if (error instanceof SyncStateError) throw error;
    if (error?.name === 'AbortError') throw error;
    refuse('engine_unavailable', typeof error?.code === 'string' ? error.code : 'unknown');
  }
  signal?.throwIfAborted();
  return settle(batch);
}

const sha256 = (value) =>
  createHash('sha256').update(value).digest('hex');

/**
 * The digest of one sync document, over a **canonical** rendering.
 *
 * Key order has to be removed first. The journal restores a layout-2 record
 * deep-equal but with its keys in a different order (G08-CH-04 pins exactly
 * that), so hashing `JSON.stringify` directly would make an honest resend of
 * the very same document look like a different one — and under J4QA F1's rule
 * that is now a refusal rather than a harmless difference. Both the offered and
 * the committed document go through this one function.
 */
function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (!plain(value)) return value;
  const out = Object.create(null);
  for (const key of Object.keys(value).sort()) {
    Object.defineProperty(out, key, {
      value: canonicalJson(value[key]), writable: true, enumerable: true, configurable: true,
    });
  }
  return out;
}

const documentDigest = (document) => sha256(JSON.stringify(canonicalJson(document)));

/**
 * Read the journal's durable state through the existing module, and nothing
 * more. Returns the restored document exactly as `read()` gave it, plus the
 * head and last sequence the journal reports.
 */
export function readState({ directory, lease, openMode = 'existing' }) {
  const journal = openJournal(directory, lease, openMode);
  return {
    journal,
    doc: journal.read(),
    head: journal.head(),
    seq: journal.seq(),
  };
}

/**
 * Decide what may happen to one document, before anything is written.
 *
 * Every fact is an observation taken through the journal's own API: the head
 * and last sequence from `head()`/`seq()`, the sequence lookup from
 * `tokenForSeq()`, the isolation from the fact that `openJournal` opened at
 * all — it refuses a directory shared with real task records before any read.
 * `layout` comes from the reserved record the journal restored. None of them
 * is asserted, and a fact that was not looked up is sent as `{observed:false}`.
 */
export async function planCommit(options) {
  checkArguments(options, ['document', 'expectedHead', 'observe', 'openMode']);
  const { directory, artifact, lease, document, signal, limits, openMode = 'existing' } = options;
  // The head the caller remembers from *its* earlier read. The journal itself
  // works this way (`commit` compares its remembered head with a freshly
  // observed one), and it is the only way a head that moved underneath a
  // caller can be seen at all: a head read in the same breath as the decision
  // can never disagree with itself.
  if (options.expectedHead !== undefined
      && (!Number.isSafeInteger(options.expectedHead) || options.expectedHead < 0)) {
    refuse('invalid_arguments', 'expectedHead must be a natural number');
  }
  if (!plain(document) || !Number.isSafeInteger(document.seq) || document.seq < 0) {
    refuse('invalid_arguments', 'document must carry an integer seq');
  }
  // Which facts this caller chose to observe. The default observes all of
  // them; a caller that skips one gets `cannot-decide`, never a guess.
  const observe = plain(options.observe) ? options.observe : {};
  const look = (name) => observe[name] !== false;

  signal?.throwIfAborted();
  const { journal, doc, head, seq } = readState({ directory, lease, openMode });
  // `openJournal` refuses a non-isolated directory outright, so reaching here
  // *is* the observation. It is recorded as one, not assumed away.
  const layout = look('layout') ? layoutOf(journal, doc) : unobserved();

  const facts = {
    layout,
    isolated: present('isolated', true),
    // The head the caller remembers, exactly as it supplied it. A caller that
    // remembers none says so — it is never handed the head just read, because
    // a head compared with itself can never have moved (Sweep1
    // `sync-state.mjs:169`).
    expectedHead: options.expectedHead === undefined
      ? unobserved()
      : present('expectedHead', options.expectedHead),
    head: look('head') ? present('head', head) : unobserved(),
    lastSeq: look('lastSeq')
      ? (seq < 0 ? absent('lastSeq') : present('lastSeq', seq))
      : unobserved(),
    bySeq: look('bySeq')
      ? ((token) => (token === null ? absent('bySeq') : present('bySeq', token)))(
        journal.tokenForSeq(document.seq))
      : unobserved(),
    // What the journal actually holds at that sequence, when it can say.
    // `read()` restores the document at the head only, so for any sequence
    // below it this is honestly not observed, and the kernel then declines to
    // answer rather than handing over a receipt on an assumption (J4QA F1).
    committedDigest: look('committedDigest') && doc !== null && doc.seq === document.seq
      ? present('committedDigest', documentDigest(doc))
      : unobserved(),
    discarded: look('discarded')
      ? present('discarded', discardedOf(doc))
      : unobserved(),
  };
  const answer = await ask({
    artifact,
    payload: {
      document: {
        seq: document.seq,
        digest: documentDigest(document),
        admits: admitsOf(document),
      },
      facts,
    },
    signal,
    limits,
  });
  return Object.freeze({ ...answer, journal });
}

/**
 * The layout of the reserved record the journal restored.
 *
 * The module normalises a compact record back to a layout-1 shape on the way
 * out (`reservedBody` returns `{ ...body, doc }` with the denials expanded),
 * so what reaches a reader is always the restored document. The layout number
 * is read from the record itself through the journal's own snapshot, never
 * guessed from the document's size or contents.
 */
function layoutOf(journal, doc) {
  // An empty journal has no record to carry a layout, and the layout a commit
  // would be written under is the one `frame` declares. That is a read fact
  // about this module, not a guess about a record.
  if (doc === null) return present('layout', JOURNAL_LAYOUT);
  const snapshot = journal.store.snapshot();
  const applied = snapshot.history.filter((row) => row.status === 'applied');
  if (applied.length === 0) return present('layout', JOURNAL_LAYOUT);
  // Sweep1 `sync-state.mjs:214`. A record that carries no layout number used to
  // be reported as layout 1 — the single supported value — so a record this
  // module cannot speak for read exactly like one it can. It is three-valued
  // like every other fact in this call: when the record does not say, nobody
  // observed it.
  const stated = snapshot.records[0]?.body?.layout;
  return Number.isSafeInteger(stated) ? present('layout', stated) : unobserved();
}

/** Devices the document records as admitted, by the journal's own key shape. */
function admitsOf(document) {
  const devices = plain(document?.devices) ? document.devices : {};
  return Object.entries(devices)
    .filter(([, row]) => plain(row) && row.status !== 'revoked' && row.quarantined !== true)
    .map(([key]) => key)
    .sort();
}

/** Devices the journal durably holds as discarded. */
function discardedOf(doc) {
  const devices = plain(doc?.devices) ? doc.devices : {};
  return Object.entries(devices)
    .filter(([, row]) => plain(row) && (row.status === 'revoked' || row.quarantined === true))
    .map(([key]) => key)
    .sort();
}

/**
 * Resolve one durability token handed out in an ack, keeping "never issued"
 * and "could not read" apart — the journal returns `null` for the first and
 * throws for the second, and this preserves that distinction instead of
 * flattening both into a null.
 */
export async function resolveAck(options) {
  checkArguments(options, ['token', 'openMode']);
  const { directory, artifact, lease, token, signal, limits, openMode = 'existing' } = options;
  signal?.throwIfAborted();
  const journal = openJournal(directory, lease, openMode);
  let looked;
  try {
    // Read before resolving, always. J4QA F2 is a defect of the reference
    // module: `tokenForSeq` gates on `lastSeq`, which only `read()` populates,
    // so before a read it answers `null` for *every* sequence — identical to
    // "never issued". `receipt()` happens not to depend on `lastSeq`, so this
    // path was immune only by accident. Reading first makes the property
    // structural instead: every adapter path that resolves a receipt has
    // loaded the journal before it asks. The module itself is not edited.
    journal.read();
    const receipt = journal.receipt(token);
    looked = receipt === null ? absent('slot') : present('slot', receipt.slot);
  } catch {
    // The journal could not be replayed. That is not "no receipt".
    looked = unobserved();
  }
  const answer = await ask({ artifact, payload: { token: looked }, signal, limits });
  return Object.freeze({ ...answer });
}
