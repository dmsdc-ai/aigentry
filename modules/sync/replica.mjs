/**
 * Isolated functional prototype: bidirectional replica coordination.
 *
 * Scope: offline validation only. No network, no real devices, no secrets, no
 * deployment. Node >=18, ESM, builtins only (node:crypto). Identities are
 * injected in-process by the caller; nothing credential-like is persisted.
 *
 * Injected single-writer store contract (UNCHANGED) — `openStore(dir)` returns:
 *   read()        -> the last durably committed document, or null/undefined
 *   commit(doc)   -> persists `doc` durably and returns a commit token (string)
 * The coordinator performs exactly one `commit()` per accepted mutation and
 * treats its returned token as the durability proof carried in the ack.
 *
 * Injected identity contract — `registerDevice(identity)` / `attachIdentity(identity)`
 * where identity is:
 *   { deviceId, source, verify(payload, proof) -> boolean }
 * `verify` stays in memory only; the document keeps admission state, never keys.
 *
 * CLIENT CONTRACT CORRECTION (v2 document, the recovery pass):
 *  1. The authenticated payload now binds the sending device:
 *       push: { changeId, device, source, kind, id, base, body }
 *       pull: { pull: true, device, since }
 *     A proof captured from one device can no longer be replayed by another.
 *  2. A delivery must carry the same `source` the device was registered with
 *     (current/legacy scoping is per identity).
 *  3. Offline queue entries no longer persist `proof`. Signatures are verified
 *     before the edit becomes durable; the durable entry keeps only a digest,
 *     which is re-checked on reconnect.
 *  4. Queued edits of a revoked/quarantined device are retained in `held`, never
 *     dropped, and are released back into the queue only by an explicit reviewed
 *     recovery of that device (which itself requires re-approval first).
 *  5. Unauthenticated input cannot mutate the store: deliveries naming an
 *     unregistered device are refused without any commit, and a failed proof
 *     never flips the admission state of the named (legitimate) device.
 *
 * STATE FIX — three further defects:
 *  6. Boot must not be an approval decision. `attachIdentity(identity)` re-binds
 *     an in-memory verifier to an ALREADY registered device, preserving its
 *     durable status (including `revoked`) and its sticky quarantine, and
 *     refusing a change of identity scope. Only an empty/new device is
 *     registered by it. An explicit `registerDevice()` after boot is still the
 *     approval decision. In both paths the verifier is bound only AFTER the
 *     registration is durable.
 *  7. Refusals driven by untrusted input are evidence, not state. A refused
 *     delivery and any read-only pull now perform no `commit()` at all, so
 *     forged traffic cannot grow the durable journal or queue a change.
 *     Rejection stats live in bounded transient memory and are still reported
 *     through `snapshot().quarantine`.
 *  8. Fail closed on a revocation that could not be made durable: every later
 *     push, pull, reconnect, recovery and approval is rejected until a
 *     `revokeDevice()` retry succeeds.
 *
 * PERSISTENCE FIX — two defects that only showed up across
 * a restart, i.e. exactly where a durable journal is supposed to earn its keep:
 *  9. A revocation is now recorded durably *before* it is finished.
 *     `revokeDevice()` performs two serialized writes: the first records the
 *     decision (`status: 'revoking'` plus the sticky quarantine, which already
 *     denies the device) and the second finalizes it (`status: 'revoked'`).
 *     A device left in `revoking` by a crash or by a failed second write puts
 *     the NEXT coordinator over that document back into the fail-closed state
 *     of defect 8, so the fail-closed decision is no longer lost at restart;
 *     it is cleared only when no device is left mid-revocation. A revocation
 *     whose first write never became durable leaves no durable trace at all -
 *     nothing was promised, the caller got the throw, and the device is still
 *     exactly as approved as it was before the call.
 * 10. A restart does not silently resume a session as "online". The durable
 *     offline queue is ordered, so serving live deliveries before it has been
 *     reflushed would let a newer edit take the revision an older queued edit
 *     was waiting for (the older edit then lands as a conflict, or as a
 *     missing-base retention, purely because of the restart). A coordinator
 *     that boots with a non-empty queue therefore starts offline: new edits
 *     queue behind the older ones and `reconnect()` stays the single entry
 *     point that goes online and drains the queue in order.
 *
 * Document compatibility: both fixes are additive within DOC_VERSION 2 - a
 * `revoking` status and a `revokeRequestedAt` field on a device record. No
 * field changes meaning, so an older build reads the document unchanged (and
 * still denies a `revoking` device, through its sticky quarantine).
 */

import { types } from 'node:util';
import { safeSyncData } from './device-client.mjs';
import { createHash, createPublicKey, KeyObject } from 'node:crypto';

const SOURCES = Object.freeze(['current', 'legacy']);
const KINDS = Object.freeze(['task', 'note']);
const DOC_VERSION = 2; // v2: namespaced map keys, proof-free queue, held edits
const MAX_REFUSAL_LOG = 500; // bounds log growth driven by untrusted input

/**
 * Marks a result whose write had no durable effect (a refusal). `write()`
 * discards the clone instead of consuming a store slot. Symbol-keyed so it is
 * invisible to JSON, to `structuredClone` and to the snapshot view.
 */
const NO_COMMIT = Symbol('replica.no-durable-effect');

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** Tags a result as "no durable effect" (see NO_COMMIT). */
function noCommit(result) {
  result[NO_COMMIT] = true;
  return result;
}

/** Copy of a refusal that is allowed to be committed (reconnect retains it). */
function durable(result) {
  const copy = { ...result };
  delete copy[NO_COMMIT];
  return copy;
}

/**
 * Namespaced map keys. Prefixing guarantees no key can ever equal `__proto__`,
 * `constructor` or `toString`; `mapGet`/`mapSet` additionally refuse to read or
 * write through the prototype chain even after a JSON round-trip (which cannot
 * preserve a null prototype).
 */
const changeKey = (changeId) => `c:${changeId}`;
const deviceKey = (deviceId) => `d:${deviceId}`;

function mapGet(map, key) {
  return hasOwn(map, key) ? map[key] : undefined;
}

function mapSet(map, key, value) {
  Object.defineProperty(map, key, { value, writable: true, enumerable: true, configurable: true });
  return value;
}

/** Deterministic serialization so digests are stable across restarts. */
function canonical(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
    .join(',')}}`;
}

function digestOf(value) {
  return createHash('sha256').update(`replica.sync.v1\n${canonical(value)}`).digest('hex');
}

function emptyDoc() {
  return {
    version: DOC_VERSION,
    seq: 0,
    entities: {},
    changes: {},
    conflicts: [],
    quarantine: [],
    refusalsDropped: 0,
    devices: {},
    pending: [],
    held: [],
    recoveries: [],
  };
}

/** A copy of a saved document, with the fields an older writer did not have yet. */
function withDefaults(saved) {
  const doc = structuredClone(saved);
  if (doc.version !== DOC_VERSION) throw new Error(`unsupported store document version: ${doc.version}`);
  for (const field of ['entities', 'changes', 'devices']) doc[field] ??= {};
  for (const field of ['conflicts', 'quarantine', 'pending', 'held', 'recoveries']) doc[field] ??= [];
  doc.refusalsDropped ??= 0;
  return doc;
}

/** Entity key keeps the original id and its original type distinguishable. */
function entityKey({ source, kind, id }) {
  return `${source}/${kind}/${typeof id === 'number' ? 'n' : 's'}:${id}`;
}

function validateDelivery(d) {
  if (!d || typeof d !== 'object') return 'malformed-delivery';
  if (typeof d.changeId !== 'string' || d.changeId.length === 0) return 'bad-changeId';
  if (!SOURCES.includes(d.source)) return 'bad-source';
  if (!KINDS.includes(d.kind)) return 'bad-kind';
  const idType = typeof d.id;
  if (!(idType === 'number' && Number.isFinite(d.id)) && !(idType === 'string' && d.id.length > 0)) {
    return 'bad-id';
  }
  if (!Number.isInteger(d.base) || d.base < 0) return 'bad-base';
  if (!d.body || typeof d.body !== 'object' || Array.isArray(d.body)) return 'bad-body';
  if (typeof d.device !== 'string' || d.device.length === 0) return 'bad-device';
  return null;
}

/**
 * Whether plain data holds no whole number beyond 2^53 - 1 in either direction.
 * Such a number may have been rounded when it was parsed, so the store refuses it.
 */
function exactIntegers(value) {
  if (typeof value === 'number') return !Number.isInteger(value) || Number.isSafeInteger(value);
  return value === null || typeof value !== 'object' || Object.values(value).every(exactIntegers);
}

/** Shape check shared by the approval and the boot attachment paths. */
function validateIdentity(identity, api) {
  if (!identity || typeof identity.verify !== 'function' || typeof identity.deviceId !== 'string' || identity.deviceId.length === 0) {
    throw new TypeError(`${api} requires { deviceId, source, verify() }`);
  }
  if (hasOwn(identity, 'revoked') && typeof identity.revoked !== 'boolean') {
    throw new TypeError('invalid revocation flag');
  }
  if (!SOURCES.includes(identity.source)) throw new TypeError(`bad source: ${identity.source}`);
}

// Trusted verifier-only identities cannot inherit or silently acquire a pin.
function fingerprint(identity) {
  if (!hasOwn(identity, 'publicKey')) return undefined;
  const key = identity.publicKey instanceof KeyObject && identity.publicKey.type === 'public'
    ? identity.publicKey : createPublicKey(identity.publicKey);
  if (key.asymmetricKeyType !== 'ed25519') throw new TypeError('invalid device key');
  return createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex');
}

function checkBinding(records, identity, pin) {
  for (const record of records) {
    if (record.deviceId === identity.deviceId) {
      if (record.spkiSha256 !== pin) throw new Error('device key binding mismatch');
    } else if (pin !== undefined && record.spkiSha256 === pin) {
      throw new Error('device key already bound');
    }
  }
}

/**
 * The payload a device authenticates; excludes transport-only fields.
 * `device` is part of the signed payload so a stolen proof is bound to its
 * sender (cross-device replay protection).
 */
function proofPayload(d) {
  return {
    changeId: d.changeId,
    device: d.device,
    source: d.source,
    kind: d.kind,
    id: d.id,
    base: d.base,
    body: d.body,
  };
}

/** The payload a device authenticates for a pull; also device-bound. */
function pullPayload(deviceId, since) {
  return { pull: true, device: deviceId, since };
}

/**
 * The first device whose revocation is durably recorded but not finished, as a
 * fail-closed reason. Read from the document, so it is found again after a
 * restart - an interrupted revocation must not be downgraded to "approved" by
 * the act of reopening the journal.
 */
function pendingRevocation(document) {
  for (const key of Object.keys(document.devices)) {
    const device = mapGet(document.devices, key);
    if (device && device.status === 'revoking') {
      return { deviceId: device.deviceId, message: 'a recorded revocation was never completed' };
    }
  }
  return null;
}

function requireSafe(value, replica = false) {
  if (!safeSyncData(value, { isProxy: types.isProxy, replica })) {
    throw new Error('sync: invalid data or credential-like field');
  }
}

/**
 * The whole change a reviewed recovery makes, on `next` itself: the quarantine
 * is lifted, held edits go back into the queue in their original order, and the
 * review is recorded. Returns how many edits were released.
 */
function recover(next, deviceId, { reviewedBy, note, replayHeld }) {
  mapGet(next.devices, deviceKey(deviceId)).quarantined = false;
  let released = 0;
  if (replayHeld) {
    const keep = [];
    const release = [];
    for (const entry of next.held) (entry.device === deviceId ? release : keep).push(entry);
    release.sort((a, b) => a.queuedAt - b.queuedAt);
    for (const entry of release) {
      const { heldAtSeq, reason, ...queued } = entry;
      next.pending.push(queued);
    }
    released = release.length;
    next.held = keep;
  }
  next.recoveries.push({ seq: next.seq, deviceId, reviewedBy, note, released });
  return released;
}

/**
 * A reviewed recovery is the only commit that may lift a block the store holds,
 * so the store must be able to tell it from every other document. Nothing
 * written in a document can show that, because anybody can write a `recoveries`
 * row. `recoverDevice` therefore enters the very object it hands to
 * `store.commit` here, for the time of that call only.
 *
 * `offers` holds the object until it is taken, `tickets` what was taken. An
 * entry is gone at its first use, and neither map leaves this module.
 */
const offers = new WeakMap();
const tickets = new WeakMap();

/** One document as text that can no longer change, with its sequence. */
const stated = (doc) => Object.freeze({ seq: doc.seq, text: canonical(doc) });

/**
 * Take the recovery that `document` is being offered as. Every other object, an
 * equal copy included, gives `null`. The ticket is empty: only
 * `rebuildRecovery` can open it.
 */
export function takeRecovery(document) {
  const recovery = offers.get(document);
  if (recovery === undefined) return null;
  offers.delete(document);
  const ticket = Object.freeze({});
  tickets.set(ticket, recovery);
  return ticket;
}

/**
 * Open a ticket, once, and make the only document it allows again from the one
 * the store `held`, with the coordinator's own steps. This compares nothing and
 * decides nothing. It gives `null` for anything that is not an unopened ticket
 * and for a held document without the device.
 */
export function rebuildRecovery(ticket, held) {
  const recovery = tickets.get(ticket);
  if (recovery === undefined) return null;
  tickets.delete(ticket);
  if (held === null) return null;
  const { deviceId, review, startedFrom, produced } = recovery;
  const from = withDefaults(held);
  const next = structuredClone(from);
  next.seq += 1;
  const device = deviceKey(deviceId);
  if (!mapGet(next.devices, device)) return null;
  recover(next, deviceId, review);
  return Object.freeze({ device, startedFrom, held: stated(from), produced, rebuilt: stated(next) });
}

export function createCoordinator({ store, identities = [] } = {}) {
  if (!store || typeof store.read !== 'function' || typeof store.commit !== 'function') {
    throw new TypeError('createCoordinator requires an openStore(dir) instance with read()/commit()');
  }

  const saved = store.read() ?? emptyDoc();
  requireSafe(saved, true);
  let doc = withDefaults(saved);

  const issued = new Map(); // fallback for injected stores without historical lookup
  const verifiers = new Map(); // deviceId -> verify(payload, proof); in-process only
  /**
   * Transport state is not durable, and a restart cannot know it. What IS
   * durable is the ordered offline queue, so a coordinator that boots with
   * queued edits boots offline: live deliveries queue behind the edits that are
   * already waiting instead of overtaking them, and reconnect() remains the one
   * entry point that goes online and reflushes the queue in order.
   */
  let online = doc.pending.length === 0;
  let writing = false;

  /**
   * Rejection stats for untrusted input: bounded, transient, never durable.
   * Keeping them out of the document is what stops forged traffic from growing
   * the journal; the trade-off is that they do not survive a restart.
   */
  const refusals = [];
  let refusalsDroppedTransient = 0;

  /**
   * Sticky evidence that a revocation could not be made durable (fail closed).
   * Seeded from the document: a device left mid-revocation by a crash or by a
   * failed write re-arms the fail-closed state on every later boot, until a
   * `revokeDevice()` retry finishes the decision.
   */
  let revocationFailure = pendingRevocation(doc);

  function recordRefusal(entry) {
    refusals.push(entry);
    if (refusals.length > MAX_REFUSAL_LOG) {
      refusalsDroppedTransient += refusals.length - MAX_REFUSAL_LOG;
      refusals.splice(0, refusals.length - MAX_REFUSAL_LOG);
    }
  }

  /**
   * Fail closed: while a revocation is not known to be durable the coordinator
   * must not keep serving the device it failed to revoke, nor anything else.
   */
  function failClosed() {
    if (!revocationFailure) return null;
    return noCommit({
      status: 'rejected',
      reason: 'revocation-not-durable',
      deviceId: revocationFailure.deviceId,
      detail: revocationFailure.message,
      ack: null,
    });
  }

  /**
   * Single serialized writer: one durable commit, fail fast on reentrancy.
   * `offer` sees the object the store is about to get. What it enters in
   * `offers` is withdrawn when the store returns or throws.
   */
  function write(mutate, offer = () => {}) {
    if (writing) throw new Error('concurrent write rejected: store has a single writer');
    writing = true;
    try {
      const next = structuredClone(doc);
      next.seq += 1;
      const result = mutate(next);
      // A refusal has no durable effect: discard the clone, consume no slot.
      if (result && typeof result === 'object' && result[NO_COMMIT] === true) return result;
      requireSafe(next, true);
      const document = structuredClone(next);
      offer(document, next);
      let commit;
      try {
        commit = store.commit(document);
      } finally {
        offers.delete(document);
      }
      if (typeof commit !== 'string' || commit.length === 0) {
        throw new Error('store.commit() did not return a durability token');
      }
      doc = next; // in-memory state advances only after the durable commit
      return typeof result === 'function' ? result(commit, next) : result;
    } finally {
      writing = false;
    }
  }

  /**
   * Records a refused delivery as evidence in bounded transient memory. It does
   * NOT change the admission state of the named device (anybody can put a device
   * id on the wire, so a failed proof must never lock a legitimate device out)
   * and it does NOT touch the durable document.
   */
  function refuse(deviceId, reason, delivery) {
    recordRefusal({
      seq: doc.seq,
      deviceId,
      changeId: delivery?.changeId ?? null,
      reason,
      // Untrusted payloads are kept as digests only, never re-stored verbatim.
      payloadDigest: delivery ? digestOf(proofPayload(delivery)) : null,
      deviceStateChanged: false,
      durable: false,
    });
    return noCommit({ status: 'quarantined', reason, deviceId, ack: null });
  }

  function deviceRecord(next, deviceId) {
    return mapGet(next.devices, deviceKey(deviceId));
  }

  /**
   * Admission checks that do not involve the signature: registration, identity
   * scope, revocation and sticky quarantine. `logRefusal: false` keeps
   * unauthenticated traffic from recording anything at all.
   */
  function admitState(next, delivery, { logRefusal = true } = {}) {
    const deviceId = delivery.device;
    const device = deviceRecord(next, deviceId);
    const known = device && verifiers.has(deviceId);
    const deny = (reason) =>
      logRefusal
        ? refuse(deviceId, reason, delivery)
        : noCommit({ status: 'quarantined', reason, deviceId, ack: null });

    if (!known) return deny('unknown-device');
    if (device.status !== 'approved') return deny('revoked-device');
    if (device.quarantined) return noCommit({ status: 'quarantined', reason: 'device-quarantined', deviceId, ack: null });
    // current/legacy scope is per identity: a device may only speak for its own source.
    if (delivery.source !== undefined && delivery.source !== device.source) return deny('source-mismatch');
    return null;
  }

  /** Device authentication is re-verified on every single live delivery. */
  function admit(next, delivery) {
    const stateRefusal = admitState(next, delivery);
    if (stateRefusal) return stateRefusal;
    const verify = verifiers.get(delivery.device);
    let ok = false;
    try {
      ok = verify(proofPayload(delivery), delivery.proof) === true;
    } catch {
      ok = false;
    }
    if (!ok) return refuse(delivery.device, 'bad-proof', delivery);
    return null;
  }

  /** Applies an already-admitted delivery to the entity graph. */
  function land(next, delivery) {
    const key = entityKey(delivery);
    const payloadDigest = digestOf(proofPayload(delivery)); // identifies the exact delivery
    const bodyDigest = digestOf(delivery.body); // identifies the content only
    const prior = mapGet(next.changes, changeKey(delivery.changeId));

    if (prior) {
      // A changeId belongs to the device that first used it.
      if (prior.deviceId !== delivery.device) {
        return refuse(delivery.device, 'cross-device-replay', delivery);
      }
      // Same changeId, different bytes => tampered replay, never applied.
      if (prior.payloadDigest !== payloadDigest) {
        return refuse(delivery.device, 'tampered-replay', delivery);
      }
      const { seq } = prior;
      const commit = store.tokenForSeq ? store.tokenForSeq(seq) : issued.get(seq);
      if (typeof commit !== 'string' || !commit) throw new Error('original receipt unavailable');
      return { ...structuredClone(prior.result), replayed: true, ack: { changeId: delivery.changeId, commit, seq } };
    }

    requireSafe(delivery);
    const entity = mapGet(next.entities, key);
    const head = entity?.head ?? null;
    const currentRevision = head ? head.revision : 0;

    const ensureEntity = () =>
      mapGet(next.entities, key) ??
      mapSet(next.entities, key, {
        key,
        source: delivery.source,
        kind: delivery.kind,
        id: delivery.id,
        head: null,
        retained: [],
        history: [],
      });

    const retain = (target, reason) => {
      const retained = {
        seq: next.seq,
        changeId: delivery.changeId,
        deviceId: delivery.device,
        base: delivery.base,
        body: structuredClone(delivery.body),
        payloadDigest,
        bodyDigest,
        reason,
      };
      target.retained.push(retained);
      next.conflicts.push({ seq: next.seq, key, changeId: delivery.changeId, reason });
      return retained;
    };

    let result;
    if (!head && delivery.base !== 0) {
      // Missing base: there is no head to keep, so the edit itself is the only
      // side that exists — it is retained durably instead of being discarded.
      const target = ensureEntity();
      retain(target, 'missing-base');
      result = {
        status: 'conflict',
        reason: 'missing-base',
        key,
        headRevision: 0,
        retainedChangeId: delivery.changeId,
        retains: 'both',
      };
    } else if (head && delivery.base === currentRevision && head.bodyDigest === bodyDigest) {
      // Unchanged retry: accepted, acked, but no new revision is created.
      result = { status: 'unchanged', key, revision: currentRevision };
    } else if (head && delivery.base !== currentRevision) {
      // Conflict retains both: head is kept, the divergent edit is retained too.
      retain(entity, 'stale-base');
      result = {
        status: 'conflict',
        key,
        headRevision: currentRevision,
        headChangeId: head.changeId,
        retainedChangeId: delivery.changeId,
        retains: 'both',
      };
    } else {
      const target = ensureEntity();
      const revision = delivery.base + 1;
      target.head = {
        revision,
        changeId: delivery.changeId,
        deviceId: delivery.device,
        body: structuredClone(delivery.body),
        payloadDigest,
        bodyDigest,
        seq: next.seq,
      };
      target.history.push({ revision, changeId: delivery.changeId, seq: next.seq });
      result = { status: 'committed', key, revision };
    }

    mapSet(next.changes, changeKey(delivery.changeId), {
      payloadDigest,
      deviceId: delivery.device,
      key,
      seq: next.seq,
      result: structuredClone(result),
    });
    return result;
  }

  function landWithAck(next, delivery) {
    const result = land(next, delivery);
    if (result.status === 'quarantined' || result.replayed) return result;
    // Ack is durable by construction: it carries the commit token of this write.
    return (commit) => {
      if (!store.tokenForSeq) issued.set(next.seq, commit);
      return { ...result, ack: { changeId: delivery.changeId, commit, seq: next.seq } };
    };
  }

  /** Durable queue entry: payload + integrity digest, never the proof itself. */
  function queueEntry(next, delivery, payloadDigest) {
    const { spkiSha256 } = deviceRecord(next, delivery.device);
    return {
      ...structuredClone(proofPayload(delivery)),
      payloadDigest,
      ...(spkiSha256 ? { spkiSha256 } : {}),
      verifiedAtSeq: next.seq,
      queuedAt: next.seq,
    };
  }

  /**
   * Refuses a new edit with a whole number the store cannot keep exactly. The
   * store itself would only throw, and the device would send the edit again and
   * again. An edit that is already saved, queued or held is not new: telling its
   * device that it is refused for good could be wrong, so it keeps its own path.
   */
  function refuseInexact(next, delivery) {
    const payload = proofPayload(delivery);
    if (exactIntegers(payload) || mapGet(next.changes, changeKey(delivery.changeId))) return null;
    const payloadDigest = digestOf(payload);
    if ([...next.pending, ...next.held].some((entry) => entry.payloadDigest === payloadDigest)) return null;
    requireSafe(delivery);
    return noCommit({ status: 'rejected', reason: 'invalid-body', ack: null });
  }

  /** Push: replica -> coordinator. Offline pushes are durably queued, unacked. */
  function apply(delivery) {
    const closed = failClosed();
    if (closed) return closed;

    if (!safeSyncData(delivery, { shapeOnly: true, isProxy: types.isProxy })) {
      return { status: 'rejected', reason: 'invalid-body', ack: null };
    }
    const invalid = validateDelivery(delivery);
    if (invalid) return { status: 'rejected', reason: invalid, ack: null };

    // Unauthenticated input must not reach the store at all: a delivery naming an
    // unregistered device is refused with no commit and no log mutation.
    const unknown = admitState(doc, delivery, { logRefusal: false });
    if (unknown && (unknown.reason === 'unknown-device' || unknown.reason === 'device-quarantined')) {
      return unknown;
    }

    return write((next) => {
      const refused = admit(next, delivery);
      if (refused) return refused;
      if (!online) {
        const payloadDigest = digestOf(proofPayload(delivery));
        const queued = next.pending.find((p) => p.changeId === delivery.changeId);
        if (queued) {
          if (queued.device !== delivery.device) {
            return refuse(delivery.device, 'cross-device-replay', delivery);
          }
          // Same offline id with different bytes is a conflicting duplicate, not a retry.
          if (queued.payloadDigest !== payloadDigest) {
            return refuse(delivery.device, 'duplicate-offline-id', delivery);
          }
          return noCommit({ status: 'queued', changeId: delivery.changeId, duplicate: true, ack: null });
        }
        const committed = mapGet(next.changes, changeKey(delivery.changeId));
        if (committed) {
          if (committed.deviceId !== delivery.device) {
            return refuse(delivery.device, 'cross-device-replay', delivery);
          }
          if (committed.payloadDigest !== payloadDigest) {
            return refuse(delivery.device, 'duplicate-offline-id', delivery);
          }
          return noCommit(land(next, delivery));
        }
        const inexact = refuseInexact(next, delivery);
        if (inexact) return inexact;
        requireSafe(delivery);
        next.pending.push(queueEntry(next, delivery, payloadDigest));
        // No ack while offline: acks are only emitted on a durable commit of the change.
        return { status: 'queued', changeId: delivery.changeId, ack: null };
      }
      const inexact = refuseInexact(next, delivery);
      if (inexact) return inexact;
      const result = landWithAck(next, delivery);
      // Reconnect must still persist removal of a previously held queue entry.
      return result.replayed ? noCommit(result) : result;
    });
  }

  /**
   * Reconnect-time admission for a durably queued edit. The signature was
   * verified before the edit became durable and is deliberately not persisted,
   * so only the admission state and the payload integrity digest are re-checked.
   */
  function admitQueued(next, entry) {
    if (digestOf(proofPayload(entry)) !== entry.payloadDigest) {
      return noCommit({ status: 'quarantined', reason: 'queue-integrity', deviceId: entry.device, ack: null });
    }
    const stateRefusal = admitState(next, entry, { logRefusal: false });
    if (stateRefusal) return stateRefusal;
    if (entry.spkiSha256 !== deviceRecord(next, entry.device).spkiSha256) {
      return noCommit({ status: 'quarantined', reason: 'queue-key-mismatch', deviceId: entry.device, ack: null });
    }
    return null;
  }

  /** Retains a queued edit that cannot land right now. Nothing is discarded. */
  function hold(next, entry, reason) {
    next.held.push({ ...structuredClone(entry), heldAtSeq: next.seq, reason });
  }

  /** Durable approval decision. The verifier is bound only once it is durable. */
  function registerDeviceInternal(identity) {
    validateIdentity(identity, 'registerDevice');
    const closed = failClosed();
    if (closed) return closed;
    const pin = fingerprint(identity);
    checkBinding(Object.values(doc.devices), identity, pin);
    const result = write((next) => {
      const key = deviceKey(identity.deviceId);
      const existing = mapGet(next.devices, key);
      const record = existing
        ? { ...existing, status: 'approved', source: identity.source }
        : { deviceId: identity.deviceId, source: identity.source, status: 'approved', quarantined: false };
      if (pin !== undefined) record.spkiSha256 = pin;
      if (identity.revoked === true) {
        record.status = 'revoked';
        record.quarantined = true;
        record.revokeRequestedAt = record.revokedAt = next.seq;
        next.quarantine.push({
          seq: next.seq, deviceId: identity.deviceId, changeId: null, reason: 'revoked',
          payloadDigest: null, deviceStateChanged: true, durable: true,
        });
      }
      mapSet(next.devices, key, record);
      // Re-approval deliberately does NOT clear an existing quarantine.
      return { deviceId: identity.deviceId, status: record.status, quarantined: !!record.quarantined };
    });
    verifiers.set(identity.deviceId, identity.verify);
    return result;
  }

  /**
   * Boot-time attachment: re-bind the in-memory verifier of an identity that is
   * already durably registered, WITHOUT making an approval decision.
   */
  function attachIdentityInternal(identity) {
    validateIdentity(identity, 'attachIdentity');
    const closed = failClosed();
    if (closed) return closed;
    const existing = deviceRecord(doc, identity.deviceId);
    if (!existing) {
      // Empty/new device: this boot is also its first registration.
      const registered = registerDeviceInternal(identity);
      return { ...registered, attached: ['approved', 'revoked'].includes(registered.status), registered: true };
    }
    checkBinding(Object.values(doc.devices), identity, fingerprint(identity));
    if (existing.source !== identity.source) {
      // Scope is part of the admission decision: boot must not silently change it.
      return {
        status: 'scope-mismatch',
        deviceId: identity.deviceId,
        source: existing.source,
        requested: identity.source,
        attached: false,
        registered: false,
      };
    }
    if (identity.revoked === true && existing.status !== 'revoked') {
      const decision = coordinator.revokeDevice(identity.deviceId);
      if (decision.status !== 'revoked') return { ...decision, attached: false };
      return attachIdentityInternal(identity);
    }
    // Status and quarantine are the durable admission decision and are preserved:
    // a device revoked before the restart stays revoked. No durable write at all.
    verifiers.set(identity.deviceId, identity.verify);
    return {
      deviceId: identity.deviceId,
      status: existing.status,
      quarantined: !!existing.quarantined,
      attached: true,
      registered: false,
    };
  }

  // The internal write marker is not part of the JSON transport.
  const push = delivery => durable(apply(delivery));
  const coordinator = {
    apply: push,
    push,

    /** Inject an authenticated identity. Keys stay in memory, never in the store. */
    registerDevice(identity) {
      return registerDeviceInternal(identity);
    },

    /**
     * Boot path: attach a verified function to an existing device, preserving
     * its status and quarantine, reject a scope change, and register only an
     * empty/new device. Use this instead of registerDevice() at startup;
     * registerDevice() after boot remains the explicit approval decision.
     */
    attachIdentity(identity) {
      return attachIdentityInternal(identity);
    },

    /**
     * Revoke a device in two serialized durable writes, so that an interrupted
     * revocation is still visible to the next coordinator over this document:
     *
     *   1. intent  - `status: 'revoking'`, sticky quarantine, evidence entry.
     *                The device is denied from this write onwards, and the
     *                decision itself is now durable.
     *   2. finish  - `status: 'revoked'`.
     *
     * A retry after a failed or interrupted step 2 re-uses the durable intent
     * instead of logging the decision twice, so revoking is idempotent. Both
     * steps are needed for success: the in-memory fail-closed state is cleared
     * only once no device is left mid-revocation.
     */
    revokeDevice(deviceId, reason = 'revoked') {
      try {
        const intent = write((next) => {
          const device = deviceRecord(next, deviceId);
          if (!device) return noCommit({ status: 'unknown-device', deviceId });
          // An intent that is already durable (a retry) must not be re-logged.
          if (device.status === 'revoking') return noCommit({ status: 'revoking', deviceId });
          device.status = 'revoking';
          device.quarantined = true; // quarantine is sticky across any later approval
          device.revokeRequestedAt = next.seq;
          next.quarantine.push({
            seq: next.seq,
            deviceId,
            changeId: null,
            reason,
            payloadDigest: null,
            deviceStateChanged: true,
            durable: true,
          });
          return { status: 'revoking', deviceId };
        });
        if (intent.status === 'unknown-device') return intent;

        const result = write((next) => {
          const device = deviceRecord(next, deviceId);
          if (!device) return noCommit({ status: 'unknown-device', deviceId });
          device.status = 'revoked';
          device.quarantined = true;
          device.revokedAt = next.seq;
          return { status: 'revoked', deviceId, quarantined: true };
        });
        // A finished revocation clears the fail-closed state - unless another
        // device is still mid-revocation, which keeps the coordinator closed.
        if (result.status === 'revoked') revocationFailure = pendingRevocation(doc);
        return result;
      } catch (err) {
        // Fail closed: the device may still be trusted in the durable document,
        // so nothing may be served until the revocation is retried successfully.
        revocationFailure = { deviceId, message: err?.message ?? String(err) };
        throw err;
      }
    },

    /**
     * The only way out of quarantine: an explicit reviewed recovery. It also
     * releases the device's held edits back into the queue, in their original
     * order, so a reconnect can replay them.
     */
    recoverDevice(deviceId, { reviewedBy, note = '', replayHeld = true } = {}) {
      if (typeof reviewedBy !== 'string' || reviewedBy.length === 0) {
        throw new TypeError('recoverDevice requires an explicit reviewedBy');
      }
      const closed = failClosed();
      if (closed) return closed;
      const decision = { reviewedBy, note, replayHeld: Boolean(replayHeld) };
      let lifts = false;
      return write((next) => {
        const device = deviceRecord(next, deviceId);
        if (!device) return noCommit({ status: 'unknown-device', deviceId });
        if (device.status !== 'approved') {
          return noCommit({ status: 'not-approved', deviceId, quarantined: !!device.quarantined });
        }
        lifts = Boolean(device.quarantined);
        const released = recover(next, deviceId, decision);
        return { status: 'recovered', deviceId, reviewedBy, released };
      }, (document, next) => {
        // Without a quarantine there is no block to lift, and nothing to offer.
        if (!lifts) return;
        offers.set(document, Object.freeze({
          deviceId, review: structuredClone(decision), startedFrom: stated(doc), produced: stated(next),
        }));
      });
    },

    /**
     * Pull: coordinator -> replica. Device is verified for this delivery too.
     * A pull is read-only: it never commits, so neither a refused nor an
     * accepted pull can grow the durable journal.
     */
    pull({ device, proof, since = 0, cursorProof } = {}) {
      const deviceId = device;
      if (typeof deviceId !== 'string' || deviceId.length === 0) {
        return { status: 'rejected', reason: 'bad-device', changes: [] };
      }
      const closed = failClosed();
      if (closed) return { status: closed.status, reason: closed.reason, deviceId, detail: closed.detail, changes: [] };

      // Unauthenticated pulls never touch the store.
      const entry = deviceRecord(doc, deviceId);
      if (!entry || !verifiers.has(deviceId)) {
        return { status: 'quarantined', reason: 'unknown-device', deviceId, changes: [] };
      }
      if (entry.quarantined) {
        return { status: 'quarantined', reason: 'device-quarantined', deviceId, changes: [] };
      }
      if (entry.status !== 'approved') {
        refuse(deviceId, 'revoked-device', null);
        return { status: 'quarantined', reason: 'revoked-device', deviceId, ack: null, changes: [] };
      }

      const verify = verifiers.get(deviceId);
      let ok = false;
      try {
        ok = verify(pullPayload(deviceId, since), cursorProof ?? proof) === true;
      } catch {
        ok = false;
      }
      if (!ok) {
        refuse(deviceId, 'bad-proof', null);
        return { status: 'quarantined', reason: 'bad-proof', deviceId, ack: null, changes: [] };
      }

      const changes = [];
      for (const e of Object.values(doc.entities)) {
        if (e.source !== entry.source) continue; // identity scope: current/legacy
        if (e.head && e.head.seq > since) {
          changes.push({
            key: e.key, source: e.source, kind: e.kind, id: e.id,
            revision: e.head.revision, changeId: e.head.changeId,
            body: structuredClone(e.head.body), seq: e.head.seq,
          });
        }
        for (const r of e.retained) {
          if (r.seq > since) {
            changes.push({
              key: e.key, source: e.source, kind: e.kind, id: e.id,
              revision: null, changeId: r.changeId, retained: true, reason: r.reason ?? null,
              body: structuredClone(r.body), seq: r.seq,
            });
          }
        }
      }
      changes.sort((a, b) => a.seq - b.seq);
      return { status: 'ok', deviceId, cursor: doc.seq, changes };
    },

    isOnline: () => online,
    goOffline() { online = false; return { online }; },

    /**
     * Reconnect and drain the durably queued offline edits in order. Each one
     * lands under its own serialized write, so each ack is independently durable.
     * An edit whose device is revoked or quarantined is retained in `held` (never
     * dropped) and skipped, so one blocked device cannot block the others.
     */
    reconnect() {
      const closed = failClosed();
      if (closed) {
        return { online, flushed: [], heldCount: doc.held.length, status: closed.status, reason: closed.reason };
      }
      online = true;
      const results = [];
      for (;;) {
        const queued = doc.pending[0];
        if (!queued) break;
        const outcome = write((next) => {
          const entry = next.pending.shift();
          const refused = admitQueued(next, entry);
          if (refused) {
            // Retaining the edit IS a durable effect: this write must commit.
            hold(next, entry, refused.reason);
            return { ...durable(refused), held: true, ack: null };
          }
          const landed = landWithAck(next, entry);
          if (typeof landed !== 'function' && landed.status === 'quarantined') {
            // e.g. a queued cross-device/tampered replay: retained, not dropped,
            // and removed from the queue durably so the drain cannot loop.
            hold(next, entry, landed.reason);
            return { ...durable(landed), held: true, ack: null };
          }
          return landed;
        });
        results.push({ changeId: queued.changeId, ...outcome });
      }
      return { online, flushed: results, heldCount: doc.held.length };
    },

    pending: () => structuredClone(doc.pending),

    /** Queued edits retained because their device is not currently admissible. */
    held: () => structuredClone(doc.held),

    /** JSON-serializable view of the committed state. */
    snapshot() {
      return structuredClone({
        version: doc.version,
        seq: doc.seq,
        online,
        entities: Object.values(doc.entities).map((e) => ({
          key: e.key, source: e.source, kind: e.kind, id: e.id,
          revision: e.head ? e.head.revision : 0,
          changeId: e.head ? e.head.changeId : null,
          body: e.head ? e.head.body : null,
          retained: e.retained.map((r) => ({
            changeId: r.changeId, base: r.base, body: r.body, deviceId: r.deviceId, reason: r.reason ?? null,
          })),
          history: e.history,
        })),
        conflicts: doc.conflicts,
        // Durable revocation evidence plus the bounded transient refusal stats.
        quarantine: [...doc.quarantine, ...refusals],
        refusalsDropped: doc.refusalsDropped + refusalsDroppedTransient,
        recoveries: doc.recoveries,
        devices: Object.values(doc.devices),
        pendingCount: doc.pending.length,
        heldCount: doc.held.length,
        changeIds: Object.keys(doc.changes).sort(),
      });
    },
  };

  // Boot: injected identities are attached, never silently re-approved.
  for (const identity of identities) attachIdentityInternal(identity);

  return coordinator;
}

export const __internals = Object.freeze({
  fingerprint, checkBinding, canonical, digestOf, entityKey, proofPayload, pullPayload, validateDelivery, SOURCES, KINDS, DOC_VERSION,
});
