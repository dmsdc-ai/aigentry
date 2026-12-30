/**
 * Journal adapter: durable task store  <->  replica coordinator.
 *
 * The coordinator in ./replica.mjs needs an injected store with
 *   read()      -> last durably committed document (or null)
 *   commit(doc) -> durability token (non-empty string)
 * The durable store in ../tasks/store.mjs instead offers
 *   apply(change) -> receipt   and   snapshot()
 * over an append-only sequence of immutable change slots keyed by
 * (source, kind, id). This module is the only bridge between the two.
 *
 * Contract honoured here:
 *  - a document is "committed" only after store.apply() reports a durable,
 *    non-duplicate, applied receipt; the token is a reference to that receipt;
 *  - coordinator metadata lives in its own store directory under the single
 *    reserved record current/note/1 - any other record in that directory means
 *    the directory is shared with real task data and the journal refuses to open;
 *  - the per-commit changeId is opaque and derived from the stable canonical
 *    JSON of the document plus its seq, so an identical document at an identical
 *    seq always maps to the same immutable slot;
 *  - a head revision that moved under us, or a seq that does not advance, is
 *    rejected: no stale, replayed or duplicate write can reach the store;
 *  - a durability token stays resolvable after a restart. The token is derived
 *    from the committed slot (its number and the first 16 hex of its body
 *    digest), so `receipt(token)` answers from the in-memory receipts of this
 *    handle when it has them and otherwise rebuilds the receipt from the
 *    durable, digest-checked slot itself. An ack handed to a client before a
 *    restart is therefore still verifiable after it - which is the only point
 *    at which a durability proof is worth anything.
 *
 * Offline and in-process only: no network, no devices, no deployment. The
 * document is persisted losslessly (compact denials are round-tripped), so a
 * non-JSON value fails fast inside the store's own canonical() check.
 */

import { createHash } from 'node:crypto';
import { safeSyncData } from './device-client.mjs';
import { isDeepStrictEqual, types } from 'node:util';
import { openStore, reviseJournal } from '../tasks/store.mjs';
import { createCoordinator, takeRecovery, __internals } from './replica.mjs';
// The one place this module appends a committed slot asks the engine
// when there is one, and is unchanged when there is none.
import { decideCommit, COMMIT_LIMITS } from '../../runtime/adapter/sync-state.mjs';
import { resolveEngineSync, ABSENT, PRESENT } from './engine-artifact.mjs';

const { canonical } = __internals;

/** The one record the journal is allowed to own. */
const META = Object.freeze({ source: 'current', kind: 'note', id: '1' });
const LAYOUT = 1;

/**
 * The one record key this journal owns and the layout it mints, published
 * so that a reader of this directory compares against *this* definition rather
 * than a copy of it.
 */
export const JOURNAL_RECORD = Object.freeze({ ...META, layout: LAYOUT });

/** Shape of a durability token: `receipt:<slot>:<first 16 hex of the body digest>`. */
const TOKEN = /^receipt:([1-9]\d{0,15}):([a-f0-9]{16})$/;

const isMeta = (record) => record.source === META.source && record.kind === META.kind && record.id === META.id;

/**
 * Whether a document holds an integer beyond ±(2^53 - 1). Only an earlier
 * version could save one, and only its saved edit may keep it.
 */
const inexact = (value) => (value !== null && typeof value === 'object'
  ? Object.values(value).some(inexact)
  : Number.isInteger(value) && !Number.isSafeInteger(value));

/** The durability token of a receipt. One token per committed slot. */
const tokenFor = (receipt) => `receipt:${receipt.slot}:${receipt.digest.slice(0, 16)}`;

/**
 * The receipt of an already committed slot, rebuilt field by field exactly as
 * store.apply() returned it. The slot it is rebuilt from has already been
 * re-read and digest-checked by the store's own replay, so `durable` is a fact
 * about the slot and not an assumption about this process.
 */
const receiptFromSlot = (slot) => Object.freeze({
  changeId: slot.changeId,
  source: slot.source,
  kind: slot.kind,
  id: slot.id,
  base: slot.base,
  status: slot.status,
  revision: slot.revision,
  head: slot.head,
  slot: slot.slot,
  digest: slot.digest,
  durable: true,
  duplicate: false,
});

/**
 * Whether `devices` is the document's own plain object and every key names the
 * device of its row. One rule, for a leased read, a leased commit and the facts
 * the engine is given.
 */
export function bindsDevices(doc) {
  if (!Object.hasOwn(doc, 'devices')) return false;
  const { devices } = doc;
  if (devices === null || typeof devices !== 'object') return false;
  const proto = Object.getPrototypeOf(devices);
  return (proto === Object.prototype || proto === null)
    && Object.entries(devices).every(([key, row]) =>
      typeof row?.deviceId === 'string' && key === `d:${row.deviceId}`);
}

/** Opaque, deterministic id for one document version. */
function changeIdFor(seq, doc) {
  const hash = createHash('sha256').update(`journal.meta.v${LAYOUT}\n${seq}\n${canonical(doc)}`).digest('hex');
  return `j${LAYOUT}.${seq}.${hash.slice(0, 32)}`;
}

// Layout 2 is only needed at the full-body limit. Keep the same immutable
// slot and logical change ID. A quarantine index names a sorted device key,
// whose row holds [source, binary pin as base64url, intent seq, finish seq?].
// Even a one-character approved ID saves 17 bytes at two 16-digit seqs.
// The index costs at most 5 bytes including its comma (<10k pinned rows).
// This pays for both writes and sequence digit growth for each denial.
const COMPACT = 2;
const BODY_LIMIT = 1024 * 1024 - 4096;

function expandDenials(body) {
  const doc = structuredClone(body.doc);
  const keys = Object.keys(doc.devices).sort();
  const invalid = () => { throw new Error('journal: malformed compact denial'); };
  doc.quarantine = doc.quarantine.map(entry => {
    if (!Number.isInteger(entry)) return entry;
    const key = keys[entry];
    const row = doc.devices[key];
    if (!key?.startsWith('d:') || !Array.isArray(row?.data) || row.quarantined !== true
        || !['revoking', 'revoked'].includes(row.status)
        || !(row.data.length === 4 || (row.status === 'revoking' && row.data.length === 3))) invalid();
    const { data, ...fields } = row;
    const [source, encoded, seq, finish] = data;
    if (typeof encoded !== 'string') invalid();
    const pin = Buffer.from(encoded, 'base64url');
    if (pin.length !== 32 || pin.toString('base64url') !== encoded
        || !Number.isSafeInteger(seq) || seq < 1 || seq > doc.seq
        || (finish !== undefined && (!Number.isSafeInteger(finish) || finish < 1 || finish > doc.seq
          || (row.status === 'revoked' && finish < seq) || (row.status === 'revoking' && finish >= seq)))) invalid();
    const deviceId = key.slice(2);
    doc.devices[key] = {
      ...fields, deviceId, source,
      spkiSha256: pin.toString('hex'), revokeRequestedAt: seq,
      ...(finish === undefined ? {} : { revokedAt: finish }),
    };
    return { seq, deviceId, changeId: null, reason: 'revoked', payloadDigest: null,
      deviceStateChanged: true, durable: true };
  });
  for (const edit of doc.held) {
    if (edit.spkiSha256 === null) {
      const row = doc.devices['d:' + edit.device];
      if (row?.status !== 'revoked' || !row.spkiSha256) invalid();
      edit.spkiSha256 = row.spkiSha256;
    }
  }
  return doc;
}

function frame(doc, previous) {
  const body = { layout: LAYOUT, seq: doc.seq, doc };
  if (Buffer.byteLength(JSON.stringify(body)) <= BODY_LIMIT) return body;
  // Ordinary shared-capacity failures must still reach the store unchanged.
  const last = doc.quarantine?.at(-1);
  const intent = last?.seq === doc.seq && last.reason === 'revoked';
  const finish = Object.values(doc.devices ?? {}).some(row => row.revokedAt === doc.seq);
  if (previous?.layout !== COMPACT && !intent && !finish) return body;

  const packed = structuredClone(doc);
  const indices = new Map(Object.keys(packed.devices).sort().map((key, i) => [key, i]));
  packed.quarantine = packed.quarantine.map(event => {
    const key = 'd:' + event.deviceId;
    const row = packed.devices[key];
    if (event.reason !== 'revoked' || row?.revokeRequestedAt !== event.seq
        || !['revoking', 'revoked'].includes(row.status) || !row.spkiSha256) return event;
    const { deviceId, source, spkiSha256, revokeRequestedAt, revokedAt, ...fields } = row;
    if (deviceId !== event.deviceId || Object.hasOwn(fields, 'data')) throw new Error('journal: invalid denial row');
    const data = [source, Buffer.from(spkiSha256, 'hex').toString('base64url'), revokeRequestedAt];
    if (revokedAt !== undefined) data.push(revokedAt);
    packed.devices[key] = { ...fields, data };
    return indices.get(key);
  });
  // A pending edit moved to held gains a reason and hold sequence. Its
  // matching immutable pin can be recovered from the same revoked row.
  for (const edit of packed.held) {
    const row = doc.devices['d:' + edit.device];
    if (row?.status === 'revoked' && row.spkiSha256 && row.spkiSha256 === edit.spkiSha256) {
      edit.spkiSha256 = null;
    }
  }
  const compact = { layout: COMPACT, seq: doc.seq, doc: packed };
  // Never discard an extension field, an older event or a nonstandard reason.
  if (!isDeepStrictEqual(expandDenials(compact), doc)) throw new Error('journal: lossy denial encoding');
  return compact;
}

function assertNoCredentials(value, replica = false) {
  if (!safeSyncData(value, { isProxy: types.isProxy, replica, journalDepth: replica ? 1 : 0 })) {
    throw new Error('journal: invalid data or credential-like field');
  }
}

function inspectFrame(body) {
  if (!safeSyncData(body, { isProxy: types.isProxy, shapeOnly: true, journalDepth: 0 })) {
    throw new Error('journal: invalid frame');
  }
  const { doc, ...fields } = body;
  assertNoCredentials(fields);
  if (Object.hasOwn(body, 'doc')) assertNoCredentials(doc, true);
}

// Existing directory, possibly empty, only for a verified first-use prefix.
const bootstrap = Symbol('bootstrap');

export function openEnrollmentJournal(directory, lease, devices, count) {
  lease.assertOwned();
  let index = 0, expected, previous;
  const model = createCoordinator({ store: {
    read: () => null,
    commit(doc) {
      expected = doc;
      return 'registration';
    },
  } });
  const snapshot = openStore(directory, { openMode: 'existing', inspectRecord(row) {
    if (index >= count || !model.attachIdentity(devices[index]).registered) {
      throw new Error('journal: invalid enrollment order');
    }
    // Store replay already checked the digest against the materialized body.
    const registration = {
      ...META, number: index + 1, base: index, head: index, status: 'applied', revision: index + 1,
      changeId: changeIdFor(expected.seq, expected), digest: row.digest, body: frame(expected, previous),
    };
    if (canonical(row) !== canonical(registration)) {
      throw new Error('journal: unexpected enrollment history');
    }
    previous = registration.body;
    index++;
  } }).snapshot();
  if (snapshot.checkpoint !== null || snapshot.slots !== count || index !== count) {
    throw new Error('journal: incomplete enrollment history');
  }
  lease.assertOwned();
  return openJournal(directory, lease, bootstrap);
}

/**
 * Open the coordinator's metadata journal on its own store directory.
 * Returns a read()/commit(doc) handle usable as createCoordinator({ store }).
 */
export function openJournal(directory, lease, openMode) {
  lease?.assertOwned();
  const raw = openStore(directory, { openMode: openMode === bootstrap ? 'existing' : openMode, inspectRecord(record) {
    if (isMeta(record)) reservedBody(record);
    else assertNoCredentials(record.body);
  } });

  function inspected(change) {
    if (!safeSyncData(change, { isProxy: types.isProxy, shapeOnly: true })) {
      throw new Error('journal: invalid change');
    }
    const { body, ...fields } = change;
    assertNoCredentials(fields);
    if (isMeta(fields)) inspectFrame(body);
    else assertNoCredentials(body);
    return change;
  }
  const apply = (change) => raw.apply(inspected(change));
  // A leased coordinator must never expose unguarded apply or maintenance.
  function guarded(operation) {
    return (...args) => {
      lease?.assertOwned();
      const result = operation(...args);
      lease?.assertOwned();
      return result;
    };
  }
  const store = Object.freeze({
    dir: raw.dir,
    snapshot: guarded(raw.snapshot),
    apply: guarded(apply),
    compact: guarded(raw.compact),
    recover: guarded(raw.recover),
  });
  // Only `commit` uses this. It is not on the handle.
  const revise = guarded((change) => guarded(reviseJournal(raw, inspected(change))));
  const receipts = new Map();
  let head = 0;      // revision of the reserved record as last observed by us
  let lastSeq = -1;  // seq of the last document we durably committed or read

  /** The reserved record, proving the directory holds metadata only. */
  function reserved() {
    const records = store.snapshot().records;
    const foreign = records.filter((record) => !isMeta(record));
    if (foreign.length > 0) {
      throw new Error(`journal: metadata directory is not isolated (${foreign.length} foreign record(s))`);
    }
    return records.find(isMeta) ?? null;
  }

  /** Shape of the reserved record, checked identically on open and on read. */
  function reservedBody(record) {
    const body = record.body;
    inspectFrame(body);
    if (!body || ![LAYOUT, COMPACT].includes(body.layout) || !body.doc || typeof body.doc !== 'object') {
      throw new Error('journal: reserved metadata record has an unknown layout');
    }
    if (body.seq !== body.doc.seq || !Number.isSafeInteger(body.seq) || body.seq < 0) {
      throw new Error('journal: reserved metadata record disagrees with its document seq');
    }
    if (body.layout === COMPACT) {
      const doc = expandDenials(body);
      assertNoCredentials(doc, true);
      if (record.changeId !== changeIdFor(body.seq, doc)) {
        throw new Error('journal: compact denial disagrees with committed document');
      }
      return { ...body, doc };
    }
    return body;
  }

  function read() {
    const record = reserved();
    if (!record) {
      if (openMode === 'existing') throw new Error('journal: missing committed metadata');
      head = 0;
      lastSeq = -1;
      return null;
    }
    const body = reservedBody(record);
    // The coordinator snapshot drops the map keys. Reject misbound rows
    // before a leased boot can treat an existing identity as a new one.
    if (lease && !bindsDevices(body.doc)) throw new Error('journal: invalid device bindings');
    head = record.revision;
    lastSeq = body.seq;
    return structuredClone(body.doc);
  }

  /**
   * Ask the local engine whether `doc` may be appended. Returns when it may, or
   * when this is a checkout without an engine, and throws for everything else.
   * `recovery` is the ticket of a reviewed recovery, or `null`.
   */
  function clearWithEngine(doc, current, observed, recovery) {
    const deadline = performance.now() + COMMIT_LIMITS.timeoutMs;
    const engine = resolveEngineSync(undefined, deadline);
    if (engine.state === ABSENT) return;
    if (engine.state !== PRESENT) {
      throw new Error(`journal: the local engine cannot be used (${engine.reason})`);
    }
    const answer = decideCommit({
      journal: handle,
      held: current ? structuredClone(reservedBody(current).doc) : null,
      head: observed,
      seq: lastSeq,
      document: doc,
      expectedHead: head,
      artifact: engine.artifact,
      deadline,
      recovery,
    });
    if (answer.decision !== 'commit' || answer.base !== observed || answer.seq !== doc.seq) {
      throw new Error(`journal: the engine did not permit this commit (${answer.decision})`);
    }
    // Asking takes time. A head that moved meanwhile is refused here, before the
    // store would keep the late write as a conflict.
    const now = reserved()?.revision ?? 0;
    if (now !== observed) {
      throw new Error(`journal: concurrent write rejected, head moved ${observed} -> ${now}`);
    }
  }

  /** Whether this very document is the one that first records a revocation. */
  function recordsRevocation(doc) {
    const last = Array.isArray(doc.quarantine) ? doc.quarantine.at(-1) : null;
    return last?.seq === doc.seq && last.deviceStateChanged === true;
  }

  // Synchronous by contract: the coordinator takes the token in the same turn,
  // and its callers may release the lease as soon as this returns or throws.
  function commit(doc) {
    // First of all, and on the object itself: a recovery belongs to this one
    // object and to one attempt, so it is used up even when a check below fails.
    const recovery = takeRecovery(doc);
    assertNoCredentials(doc, true);
    doc = structuredClone(doc);
    if (!doc || typeof doc !== 'object' || !Number.isSafeInteger(doc.seq) || doc.seq < 0) {
      throw new Error('journal: commit requires a document with an integer seq');
    }
    if (doc.seq <= lastSeq) {
      throw new Error(`journal: refusing stale or duplicate write (seq ${doc.seq} <= committed ${lastSeq})`);
    }

    const current = reserved();
    const observed = current?.revision ?? 0;
    if (observed !== head) {
      throw new Error(`journal: concurrent write rejected, head moved ${head} -> ${observed}`);
    }

    // A leased read refuses these rows, so a leased commit must not write them.
    if (lease && !bindsDevices(doc)) throw new Error('journal: invalid device bindings');

    const change = () => ({
      changeId: changeIdFor(doc.seq, doc),
      source: META.source,
      kind: META.kind,
      id: META.id,
      base: head,
      body: frame(doc, current?.body),
    });
    // The store refuses anything but an unchanged saved edit here, before the
    // engine is asked, and judges it again when it saves.
    const save = current && inexact(doc) ? revise(change()) : () => store.apply(change());

    // In a checkout without an engine this appends the slot exactly
    // as it always did. With an engine there, only a `commit` decision allows
    // the write; anything the resolver cannot vouch for refuses here and
    // appends nothing. The validations, the stale-sequence refusal and the head
    // check above keep their own messages and all still run first.
    try {
      clearWithEngine(doc, current, observed, recovery);
    } catch (error) {
      if (recordsRevocation(doc)) {
        error.message += '; the revocation is not saved, so mark the device as revoked '
          + 'in the start configuration before a restart';
      }
      throw error;
    }

    const applied = save();
    if (applied.status !== 'applied' || applied.durable !== true || applied.duplicate !== false) {
      throw new Error(
        `journal: durable apply refused (status ${applied.status}, durable ${applied.durable}, ` +
        `duplicate ${applied.duplicate}, store head ${applied.head})`,
      );
    }

    // Past this point, and only past this point, the document is committed.
    head = applied.revision;
    lastSeq = doc.seq;
    const token = tokenFor(applied);
    receipts.set(token, applied);
    return token;
  }

  /**
   * Resolve a durability token handed out in an ack back to its receipt.
   *
   * Tokens this handle issued are answered from memory; any other token is
   * resolved from the durable slots, so an ack that was issued before a restart
   * still resolves afterwards. A token is accepted only when the slot it names
   * is an applied slot of the reserved metadata record whose recorded digest
   * starts with the token's digest prefix - anything else (an unknown slot, a
   * foreign record, a conflict slot, a mismatched or malformed token) is not a
   * token this journal issued and resolves to null rather than to a guess.
   *
   * Reading the slots can throw if the store itself refuses to replay: a
   * corrupt or tampered journal is a hard failure here too, never a null.
   */
  function receipt(token) {
    lease?.assertOwned();
    const known = receipts.get(token);
    if (known) return known;
    const parsed = typeof token === 'string' ? TOKEN.exec(token) : null;
    if (!parsed) return null;
    const number = Number(parsed[1]);
    const slot = store.snapshot().history.find((entry) => entry.slot === number);
    if (!slot || !isMeta(slot) || slot.status !== 'applied') return null;
    if (typeof slot.digest !== 'string' || slot.digest.slice(0, 16) !== parsed[2]) return null;
    return receiptFromSlot(slot);
  }

  // Sequence is encoded in the immutable change ID, independent of slot number.
  function tokenForSeq(seq) {
    lease?.assertOwned();
    if (!Number.isSafeInteger(seq) || seq < 1 || seq > lastSeq) return null;
    const prefix = `j${LAYOUT}.${seq}.`;
    const matches = store.snapshot().history.filter(entry =>
      isMeta(entry) && entry.status === 'applied' && entry.changeId.startsWith(prefix)
      && /^[0-9a-f]{32}$/.test(entry.changeId.slice(prefix.length)));
    return matches.length === 1 ? tokenFor(matches[0]) : null;
  }

  // Fail fast on open: a directory shared with real task data, or a reserved
  // record we do not understand, is refused here - before any read() or any
  // write can touch it. Opening is a hard refusal, not a deferred one.
  const onOpen = reserved();
  if (onOpen) reservedBody(onOpen);
  if (openMode === 'existing' && !onOpen) throw new Error('journal: missing committed metadata');
  if (openMode === 'exclusive' && onOpen) throw new Error('journal: unexpected committed metadata');

  // Named, because `commit` hands this same handle to the engine route as the
  // journal whose facts are being decided.
  const handle = Object.freeze({
    dir: store.dir,
    read,
    commit,
    head: () => { lease?.assertOwned(); return head; },
    seq: () => { lease?.assertOwned(); return lastSeq; },
    receipt,
    tokenForSeq,
    store,
  });
  return handle;
}

/**
 * Coordinator wired to a durable journal. `dir` must be the metadata-only
 * directory, never the directory holding real task/note records.
 *
 * Boot-time identities are attached, not re-approved: attachIdentity() enrols an
 * unknown device exactly as registerDevice() does, but for a device that already
 * exists in the durable document it only re-attaches the in-memory verifier and
 * preserves the persisted admission status. A routine restart therefore cannot
 * silently turn a revoked device back into an approved one; clearing a revocation
 * stays an explicit registerDevice() plus a reviewed recoverDevice() decision.
 *
 * A coordinator opened on a journal that still holds queued offline edits boots
 * offline (see replica.mjs, persistence fix 10): the caller reflushes the queue
 * with coordinator.reconnect(), which is also what puts it back online. The acks
 * that reflush emits resolve through journal.receipt() across later restarts.
 */
export function createJournaledCoordinator({ dir, identities = [], lease, openMode } = {}) {
  const journal = openJournal(dir, lease, openMode);
  const coordinator = createCoordinator({ store: journal });
  for (const identity of identities) coordinator.attachIdentity(identity);
  return { coordinator, journal };
}
