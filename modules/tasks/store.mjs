/**
 * Aigentry single-writer task/note store. Node >=18, ESM, core modules only.
 *
 *   import { openStore } from './modules/tasks/store.mjs';
 *   const store = openStore(dir);
 *   const receipt = store.apply({ changeId, source, id, kind, base, body });
 *   const state = store.snapshot();
 *   const compaction = store.compact();   // retire superseded slots, keep every key
 *   const recovery = store.recover();     // finish an interrupted compaction, reclaim stages
 *
 * Model: an append-only sequence of immutable change slots under an owner-only
 * 0700 directory. Slot `change-N/entry` holds `sha256(json) + json`; a slot is
 * published by renaming a fully fsynced staging directory into the next free
 * slot number. POSIX rename cannot replace a nonempty directory, so two writers
 * racing for the same number produce exactly one winner; the loser re-reads the
 * winner's slot and re-decides. A crash leaves at most an unpublished
 * `.stage-*` directory, never a partially visible change. A receipt is returned
 * only after the entry file, its staging directory and the root directory have
 * all been fsynced, i.e. acknowledgement strictly follows durable commit.
 *
 * Records are keyed by (source, kind, id). `current` and `legacy` are separate
 * namespaces, so #12 in the current queue and #12 in the legacy queue are two
 * records and the original numbers are preserved verbatim - nothing is
 * renumbered, reflowed or merged across sources.
 *
 * Storage encoding: a record that is edited repeatedly would otherwise repeat
 * its whole document in every slot, so the total grows quadratically in the
 * number of edits and a growing coordinator-style document reaches
 * MAX_TOTAL_BYTES after a couple of hundred edits. A successive *applied*
 * version of one record is therefore stored as a recursive delta against the
 * exact slot it supersedes - `delta: { from, op }` instead of `body` - whenever
 * that is actually the smaller of the two encodings. The encoding is internal,
 * lossless and invisible: it changes no public API, receipt, snapshot shape,
 * digest, id rule or byte cap. The op grammar is deliberately tiny:
 *   { set: value }                   replace this value outright
 *   { obj: { key: op }, drop: [k] }  patch named fields of an object, remove keys
 *   { append: [item, ...] }          extend an array whose prefix is unchanged
 * A first version, a conflict and any change whose delta would not be smaller
 * stay full bodies, and a slot written by an older build that carries a full
 * `body` is read exactly as before - the two encodings interleave freely and a
 * delta may be encoded against a full-body predecessor.
 *
 * History compaction: a delta keeps one record's *bytes* bounded, but the slot
 * count itself still grows forever, and every read replays every slot. compact()
 * therefore retires the superseded slots behind one immutable checkpoint:
 *
 *   checkpoint-T/entry   covers change-1 .. change-T, exactly
 *   change-(T+1) ...     the dense run of change slots that follows it
 *
 * The checkpoint carries, for the prefix it covers: the full change ledger (one
 * row per committed changeId, with its source, kind, id, base, head, revision,
 * slot and body digest), the current body of every live record, and a verbatim
 * copy of every conflict slot including its rejected body. So compaction retires
 * *slots*, never facts: every durable idempotence key still resolves to its
 * original receipt - same slot number, same revision, same digest - every
 * conflict copy survives, every (source, kind, id) keeps its own identity and
 * its original number, and snapshot() still reports the same records, conflicts
 * and full per-change history. Nothing is renumbered: the checkpoint occupies no
 * slot number of its own, so change-(T+1) is still the slot the next writer
 * takes, and a slot number that a receipt already names is never reused.
 *
 * Compaction is safe across a crash at every step, because the checkpoint is
 * published first and the slots it replaces are only reclaimed afterwards:
 *   - crash before the rename: nothing changed but an unpublished `.stage-*`;
 *   - crash after it: the covered slots are still on disk, and a reader ignores
 *     every change slot at or below the highest checkpoint's T, so the store
 *     reads exactly the same either way;
 *   - crash during reclamation: any subset of the covered slots may be gone,
 *     which changes nothing a reader looks at, in any deletion order.
 * recover() finishes that reclamation, drops checkpoints that a later checkpoint
 * superseded, and removes abandoned `.stage-*` directories older than
 * STALE_STAGE_MS - the grace period exists so a concurrent writer's live staging
 * directory is never taken away from it. Reads never need recover(): it only
 * reclaims space, and history() still never writes.
 *
 * compact() always leaves the newest change slot stored individually (the
 * checkpoint covers 1..next-2), so a compacted store always still contains at
 * least one `change-N` with N > T. modules/recovery/backup.mjs relies on that:
 * it copies the active checkpoint and every change after it, and refuses a
 * checkpoint with no change after it, so a compacted store can be backed up as
 * it is. A backup needs an offline window without writes, compaction or
 * reclamation. Do not run compact() or recover() while
 * another writer is mid-apply - this is a single-writer store, and reclamation
 * is the one operation whose effects a concurrent in-flight reader can notice
 * (as a refusal, never as wrong data).
 *
 * Identifiers accept two shapes, queue numbers and slug ids, and
 * nothing else:
 *   - queue numbers: `12`, `#12`, dotted follow-ups `42.2`, `7.1`, `12.4.5`,
 *     given either as a JSON number (`42.2`) or as a string (`"42.2"`);
 *   - slug ids: lowercase `[a-z0-9]` segments joined by single hyphens and
 *     containing at least one letter, e.g. `115b`, `syc-05-poc`, `646-x1`,
 *     `sample5-with-several-segments`.
 * Normalization is limited to dropping a leading `#` from a queue number and
 * rendering a numeric id as its shortest decimal string, so `42.2` and
 * `"#42.2"` are one record and no other pair of distinct inputs can ever
 * collapse into one key. Case folding is deliberately NOT performed: an id that
 * is not already canonical is refused rather than rewritten into an alias of a
 * different record. Whitespace, path separators, `..`, leading zeros, empty or
 * all-digit slugs, double or edge hyphens, control characters and ids longer
 * than MAX_ID_CHARS are refused.
 *
 * Fail closed: every path must first be a private regular entry of the expected
 * kind - a directory, or a file with nlink === 1 - so a symlink is refused for
 * what it is rather than for whatever mode bits the host happens to give it;
 * every directory must then be owner-owned mode 0700 and every entry file
 * owner-owned mode 0600; the root and its whole parent chain must equal their
 * own realpath, and that chain is checked before the root is created so a
 * missing root is never written through a symlinked parent; the digest prefix
 * must match the body, slot numbers must be dense and ascending above the
 * checkpoint, and byte caps are enforced on every read. A delta is never trusted
 * as stored: it is reconstructed against the already replayed slot it names -
 * and only that slot, never a path or number of its own choosing - its op keys
 * may not be `__proto__` and are written with defineProperty so no setter or
 * prototype can be reached, and the reconstructed body must reproduce the
 * recorded digest. A checkpoint is never trusted as stored either: its ledger is
 * replayed row by row under the very same rules as the slots it replaces, its
 * records must be exactly the heads that replay produces, its conflict copies
 * must be exactly the conflict rows of that ledger, and every retained body must
 * reproduce its recorded digest - and it is read back from disk, byte for byte,
 * before a single superseded slot may be reclaimed, otherwise it is rolled back.
 * Any violation throws instead of degrading.
 */
import * as fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';

const SOURCES = ['current', 'legacy'];
/**
 * `decision-link` is a third kind, keyed and bodied unlike the other two.
 * It is last so the record order of `task` and `note` is unchanged.
 */
const KINDS = ['task', 'note', 'decision-link'];
const LINK_KIND = 'decision-link';
const STATUSES = ['applied', 'conflict'];
const CHANGE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** A queue number: no leading zeros, at most 16 digits per segment, up to 4 segments. */
const NUMERIC_ID = /^(?:0|[1-9]\d{0,15})(?:\.(?:0|[1-9]\d{0,15})){0,3}$/;
/** A slug id: lowercase alphanumeric segments, single hyphens, at least one letter. */
const SLUG_ID = /^(?=[a-z0-9-]*[a-z])[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ID_MESSAGE = 'id must be a queue number (12, #12, 642.2) or a lowercase slug id (115b, syc-05-poc)';
const MAX_ID_CHARS = 64;
const SHA256 = /^[a-f0-9]{64}$/;
const MAX_CHANGE_BYTES = 1024 * 1024;
const MAX_CHECKPOINT_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_RETRIES = 64;
const SLOT_PREFIX = 'change-';
const CHECKPOINT_PREFIX = 'checkpoint-';
const CHECKPOINT_SCHEMA = 1;
const STAGE_PREFIX = '.stage-';
/** How long an abandoned staging directory is left alone, so a live writer keeps its own. */
const STALE_STAGE_MS = 60 * 60 * 1000;
/** Never a delta path segment: canonical bodies cannot own it and a patch must not reach it. */
const PROTO = '__proto__';
/** One retained change, in the ledger's tuple order (see LEDGER_FIELDS). */
const LEDGER_FIELDS = ['changeId', 'source', 'kind', 'id', 'base', 'head', 'revision', 'slot', 'digest'];

const digest = value => createHash('sha256').update(value).digest('hex');

function check(condition, message) {
  if (!condition) throw new Error(message ?? 'Invalid task store state or change');
}

function natural(value) {
  return Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

function plain(value) {
  return Boolean(value) && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

/** The `prefix-<digits>` entries of a directory listing, with their numbers. */
const numbered = (names, prefix) => names
  .filter(name => new RegExp('^' + prefix + '\\d+$').test(name))
  .map(name => ({ name, number: Number(name.slice(prefix.length)) }));

/** True only for an id already in its stored canonical form. */
const canonicalId = id =>
  typeof id === 'string' && id.length > 0 && id.length <= MAX_ID_CHARS &&
  (NUMERIC_ID.test(id) || SLUG_ID.test(id));

/**
 * Canonical record id. Accepts a natural or dotted JSON number and a queue
 * number or slug string; refuses everything else instead of repairing it.
 */
function normalizeId(value) {
  if (typeof value === 'number') {
    check(Number.isFinite(value) && value >= 0 && !Object.is(value, -0), ID_MESSAGE);
    const rendered = String(value);
    // Rejects exponent forms and float artifacts such as 1e+21 or 17-digit tails.
    check(NUMERIC_ID.test(rendered), ID_MESSAGE);
    return rendered;
  }
  check(typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_CHARS, ID_MESSAGE);
  // A leading '#' is display sugar for a queue number only, never for a slug.
  const bare = value.startsWith('#') && NUMERIC_ID.test(value.slice(1)) ? value.slice(1) : value;
  check(canonicalId(bare), ID_MESSAGE);
  return bare;
}

function privateEntry(path, directory) {
  const stat = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  check(stat.uid === process.getuid(), 'Task store path has a foreign owner');
  // Kind before mode: a symlink, device or hard-linked file is refused for what
  // it is. A symlink's own mode bits are a host artifact (0777 masked by the
  // caller's umask, so 0700 under 077 and 0755 under 022), so testing them
  // first would report an unstable reason - or none at all - for a symlink.
  check(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1,
    'Task store path is not a private regular entry');
  check((stat.mode & 0o7777) === (directory ? 0o700 : 0o600), 'Task store path has unsafe permissions');
  return true;
}

function syncDirectory(path, mode) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    if (mode !== undefined) fs.fchmodSync(fd, mode);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

const slotPath = (root, number) => join(root, SLOT_PREFIX + number);
const checkpointPath = (root, through) => join(root, CHECKPOINT_PREFIX + through);

// Process-local exclusion supplements the embedding owner's external custody.
const receiving = new Map();
export function reserveReplicaStore(root, guard) {
  check(typeof guard === 'function' && !receiving.has(root));
  receiving.set(root, guard);
  return () => { if (receiving.get(root) === guard) receiving.delete(root); };
}

/**
 * Publish one immutable directory containing a single fsynced `entry` file, by
 * renaming a fully fsynced staging directory onto its final name. Returns false
 * when another writer already owns that name, in which case the caller must
 * re-read and decide again.
 */
function publish(root, name, bytes, guard, beforePublish) {
  const stage = join(root, STAGE_PREFIX + randomUUID());
  fs.mkdirSync(stage, { mode: 0o700 });
  try {
    const fd = fs.openSync(join(stage, 'entry'), 'wx', 0o600);
    try {
      fs.writeFileSync(fd, bytes);
      fs.fchmodSync(fd, 0o600);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    syncDirectory(stage, 0o700);
    if (beforePublish && !beforePublish()) return false;
    if (receiving.has(root)) check(guard === receiving.get(root) && guard() === true);
    try {
      fs.renameSync(stage, join(root, name));
    } catch (error) {
      if (['ENOTEMPTY', 'EEXIST', 'ENOTDIR'].includes(error.code)) return false;
      throw error;
    }
    syncDirectory(root);
    return true;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

/** Publish one immutable change slot. False means another writer took the number. */
function commit(root, number, bytes, guard, beforePublish) {
  check(Buffer.byteLength(bytes) <= MAX_CHANGE_BYTES, 'Change exceeds the per-change byte limit');
  return publish(root, SLOT_PREFIX + number, bytes, guard, beforePublish);
}

const REPLICA_SKIPPED = Symbol('replica skipped');
const recordKey = entry => JSON.stringify([entry.source, entry.kind, entry.id]);

function receiptOf(entry) {
  return Object.freeze({
    changeId: entry.changeId,
    source: entry.source,
    kind: entry.kind,
    id: entry.id,
    base: entry.base,
    status: entry.status,
    revision: entry.revision,
    head: entry.head,
    slot: entry.number,
    digest: entry.digest,
    durable: true,
    duplicate: false,
  });
}

function fingerprint(entry) {
  return digest(JSON.stringify([entry.source, entry.kind, entry.id, entry.base, entry.digest]));
}

/** Own data property only: never a setter, never the prototype, whatever the key is. */
const define = (target, key, value) =>
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });

/**
 * Smallest op taking `before` to `after`, or undefined when they are already
 * equal. Both sides are canonical, so JSON equality is deep equality. Objects
 * recurse field by field and arrays that only grew are encoded as an append;
 * anything else falls back to carrying the value itself.
 */
function diffValue(before, after) {
  if (JSON.stringify(before) === JSON.stringify(after)) return undefined;
  const objects = plain(before) && plain(after) && !Array.isArray(before) && !Array.isArray(after);
  if (objects) {
    const keys = Object.keys(after);
    // Store objects with an own __proto__ field whole because delta paths forbid that key.
    if (!keys.includes(PROTO) && !Object.keys(before).includes(PROTO)) {
      const obj = {};
      for (const key of keys) {
        const op = Object.hasOwn(before, key) ? diffValue(before[key], after[key]) : { set: after[key] };
        if (op !== undefined) define(obj, key, op);
      }
      const drop = Object.keys(before).filter(key => !Object.hasOwn(after, key));
      return drop.length > 0 ? { obj, drop } : { obj };
    }
  }
  if (Array.isArray(before) && Array.isArray(after) && after.length > before.length &&
    JSON.stringify(after.slice(0, before.length)) === JSON.stringify(before)) {
    return { append: after.slice(before.length) };
  }
  return { set: after };
}

/**
 * Rebuild a value from a stored op. Every shape is matched exactly - an op with
 * an unknown, extra or missing field, a patch against the wrong JSON type or a
 * `__proto__` path is a corrupt slot, not a best effort. The result is still
 * only a candidate: validateEntry re-digests it before anything trusts it.
 */
function patchValue(before, op, depth = 0) {
  check(depth <= 32, 'Task store delta is nested too deeply');
  check(plain(op) && !Array.isArray(op), 'Task store delta op is malformed');
  const shape = Object.keys(op).sort().join(',');
  if (shape === 'set') return op.set;
  if (shape === 'append') {
    check(Array.isArray(before) && Array.isArray(op.append), 'Task store delta appends to a non-array');
    return [...before, ...op.append];
  }
  check(shape === 'obj' || shape === 'drop,obj', 'Task store delta op is malformed');
  check(plain(before) && !Array.isArray(before), 'Task store delta patches a non-object');
  check(plain(op.obj) && !Array.isArray(op.obj), 'Task store delta op is malformed');
  const drop = op.drop ?? [];
  check(Array.isArray(drop) && drop.every(key => typeof key === 'string' && key !== PROTO),
    'Task store delta op is malformed');
  const removed = new Set(drop);
  const result = {};
  for (const key of Object.keys(before)) {
    if (!removed.has(key)) define(result, key, before[key]);
  }
  for (const key of Object.keys(op.obj)) {
    check(key !== PROTO && !removed.has(key), 'Task store delta op is malformed');
    const current = Object.hasOwn(result, key) ? result[key] : undefined;
    define(result, key, patchValue(current, op.obj[key], depth + 1));
  }
  return result;
}

/**
 * Give a slot its body. A full-body slot keeps the body it stores; a delta slot
 * is reconstructed against the replayed head it names, which must be the exact
 * applied slot it supersedes, so a delta can never reach sideways into another
 * record, forwards into a later slot or outwards into a path. The head may come
 * from a checkpoint rather than from a slot that is still on disk: a delta
 * resolves against replayed state, never against a path.
 */
function materializeBody(entry, previous, stored) {
  if (Object.hasOwn(entry, 'delta')) {
    check(!Object.hasOwn(entry, 'body'), 'Task store slot carries both a body and a delta');
    check(entry.status === 'applied', 'Only an applied slot may be delta encoded');
    const delta = entry.delta;
    check(plain(delta) && Object.keys(delta).sort().join(',') === 'from,op' && natural(delta.from),
      'Task store slot has a malformed delta');
    check(previous !== undefined && delta.from === previous.number && delta.from < entry.number,
      'Task store delta does not resolve to the slot it was encoded against');
    entry.body = canonical(patchValue(previous.body, delta.op), 0, stored);
    delete entry.delta;
  }
  check(plain(entry.body) && !Array.isArray(entry.body), 'Task store slot body must be a plain JSON object');
}

/**
 * Everything one committed change claims about itself apart from its body. The
 * checks are identical for a slot on disk and for a row of a checkpoint ledger -
 * a retired change is held to exactly the rules it was admitted under.
 */
function validateIdentity(entry, label) {
  check(CHANGE_ID.test(entry.changeId ?? ''), label + ' has an invalid changeId');
  check(SOURCES.includes(entry.source) && KINDS.includes(entry.kind), label + ' has an unknown namespace');
  check(canonicalId(entry.id), label + ' has an invalid id');
  check(natural(entry.base) && natural(entry.head), label + ' has an invalid base');
  check(STATUSES.includes(entry.status), label + ' has an unknown status');
  check(entry.status === 'conflict' ? entry.revision === null : entry.revision === entry.base + 1,
    label + ' has an inconsistent revision');
  check(SHA256.test(entry.digest ?? ''), label + ' has an invalid body digest');
}

// The seal covers canonical content, the local slot and the exact predecessor.
function evidenceSeal(entry, previous, { direction, binding, seq, parentSeq, creationDigest }) {
  const parent = previous ? [previous.number, previous.changeId, previous.digest,
    previous.editorIntent?.seal] : null;
  return digest(JSON.stringify(['editor.v2', direction, binding, seq, parentSeq,
    entry.number, entry.source, entry.kind, entry.id, entry.changeId, entry.base, entry.digest, parent,
    ...(creationDigest === undefined ? [] : [creationDigest])]));
}

// Keep replay evidence private and isolate the ledger from inspection callbacks.
function inspectionCopy(entry) {
  const { editorIntent, ...record } = entry;
  if (typeof editorIntent === 'string') record.editorIntent = editorIntent;
  return structuredClone(record);
}

function validateIntent(entry, previous, stored = false) {
  if (!Object.hasOwn(entry, 'editorIntent')) return;
  const marker = entry.editorIntent;
  if (plain(marker)) {
    const { direction, binding, seq, parentSeq } = marker;
    const hasDigest = Object.hasOwn(marker, 'creationDigest');
    // Experimental push creations lack the original grant-dependent digest.
    // Refuse them during replay, before any append or checkpoint replacement.
    const creation = direction === 'push' && entry.base === 0;
    check(!creation || hasDigest, 'Missing editor intent digest. Preserve the original store for recovery');
    check(marker.version === 2 && Object.keys(marker).length === (hasDigest ? 7 : 6) &&
      hasDigest === creation &&
      (!hasDigest || (typeof marker.creationDigest === 'string' && SHA256.test(marker.creationDigest))) &&
      typeof entry.changeId === 'string' &&
      ['pull', 'push'].includes(direction) && typeof binding === 'string' && SHA256.test(binding) &&
      natural(seq) && (direction === 'pull' ? seq > 0 : seq === 0) && natural(parentSeq) &&
      entry.source === 'current' && entry.status === 'applied' && entry.base === entry.head &&
      (entry.base === 0 ? !previous && parentSeq === 0 :
        entry.base === 1 && previous?.revision === 1 && previous.digest !== entry.digest &&
        previous.editorIntent?.version === 2 && previous.editorIntent.direction !== direction &&
        parentSeq > 0 && (direction === 'pull' ? seq > parentSeq : previous.editorIntent.seq === parentSeq)) &&
      plain(entry.body) && digest(JSON.stringify(canonical(entry.body, 0, stored))) === entry.digest &&
      marker.seal === evidenceSeal(entry, previous, marker), 'Invalid ordinary editor evidence');
    return;
  }
  check(typeof entry.editorIntent === 'string' && SHA256.test(entry.editorIntent) &&
    entry.status === 'applied' && entry.head === 0 && entry.base === 0 &&
    plain(entry.body) && digest(JSON.stringify(canonical(entry.body, 0, stored))) === entry.digest,
    'Task store has an invalid editor intent');
}

function validateEntry(entry, number, records, exact) {
  check(plain(entry) && entry.number === number, 'Task store slot is out of sequence');
  validateIdentity(entry, 'Task store slot');
  const previous = records.get(recordKey(entry));
  // Paired evidence always carries the original full body on disk.
  if (plain(entry.editorIntent)) check(!Object.hasOwn(entry, 'delta'), 'Invalid ordinary editor evidence');
  const stored = exact && entry.kind !== LINK_KIND;
  materializeBody(entry, previous, stored);
  validateIntent(entry, previous, stored);
  check(entry.digest === digest(JSON.stringify(canonical(entry.body, 0, stored))),
    'Task store slot body does not match its digest');
  return entry;
}

/** Deterministic shape for hashing and storage: sorted keys, no holes, no host types. */
function canonical(value, depth = 0, stored = false) {
  check(depth <= 32, 'Change body nested too deeply');
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    check(Number.isFinite(value), 'Change body numbers must be finite');
    // An integer beyond ±(2^53 - 1), the exact integer range, can be
    // rounded the moment it is parsed as a JSON number, so storing it could
    // publish a value that is not the one sent and digest the rounded form.
    // A new change that carries one is refused *before* publication: send the
    // exact value as a decimal string. A fractional number is not affected.
    // `stored` is set only for a task or note already on disk. An earlier
    // version could save such an integer there, and it is read back only if its
    // slot or checkpoint text is reproduced exactly (see `readEntry`). It is
    // also set for a sync journal, where `checkJournal` then decides.
    check(stored || !Number.isInteger(value) || Number.isSafeInteger(value),
      'Change body integers must be exactly representable');
    return value;
  }
  if (Array.isArray(value)) {
    check(Object.keys(value).length === value.length, 'Change body arrays must be dense');
    return value.map(item => canonical(item, depth + 1, stored));
  }
  check(plain(value), 'Change body must be plain JSON data');
  check(Object.getOwnPropertySymbols(value).length === 0, 'Change body must not carry symbols');
  const result = {};
  for (const key of Object.keys(value).sort()) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    check(Object.hasOwn(descriptor, 'value'), 'Change body must not use accessors');
    check(descriptor.value !== undefined, 'Change body must not contain undefined');
    define(result, key, canonical(descriptor.value, depth + 1, stored));
  }
  return result;
}

/**
 * Read one published `entry` file: private 0600 regular file, under the running
 * total byte cap, prefixed by the sha256 of its own JSON. Returns the running
 * total, the raw bytes, the parsed value (still only a candidate) and `exact`:
 * whether that value gives the very same text when it is written again.
 */
function readEntry(directory, total) {
  const path = join(directory, 'entry');
  check(privateEntry(path, false), 'Task store slot is missing its entry file');
  const running = total + fs.statSync(path).size;
  check(running <= MAX_TOTAL_BYTES, 'Task store exceeds its total byte limit');
  const bytes = fs.readFileSync(path, 'utf8');
  check(bytes.length > 64 && SHA256.test(bytes.slice(0, 64)), 'Task store slot is truncated');
  check(bytes.slice(0, 64) === digest(bytes.slice(64)), 'Task store slot failed its digest check');
  const value = JSON.parse(bytes.slice(64));
  return { total: running, bytes, value, exact: JSON.stringify(value) === bytes.slice(64) };
}

const ledgerTuple = entry =>
  [entry.changeId, entry.source, entry.kind, entry.id, entry.base, entry.head, entry.revision,
    entry.number, entry.digest, ...(entry.editorIntent ? [entry.editorIntent, entry.body] : [])];

/** One ledger tuple as the entry shape the rest of the module speaks. */
function ledgerRow(tuple) {
  check(Array.isArray(tuple) && [LEDGER_FIELDS.length, LEDGER_FIELDS.length + 2].includes(tuple.length),
    'Task store checkpoint ledger row is malformed');
  const [changeId, source, kind, id, base, head, revision, slot, bodyDigest] = tuple;
  return {
    number: slot,
    changeId,
    source,
    kind,
    id,
    base,
    head,
    status: revision === null ? 'conflict' : 'applied',
    revision,
    digest: bodyDigest,
    ...(tuple.length > LEDGER_FIELDS.length ? { editorIntent: tuple[9], body: tuple[10] } : {}),
  };
}

/**
 * Read one checkpoint into the state it stands for. The ledger is replayed row
 * by row under the same rules as the slots it replaces - ascending slot numbers
 * inside the covered range, unique changeIds, heads that agree with the replay,
 * applied rows that build on the live head - and the stored state is then held
 * against that replay: the records must be exactly the heads it produces, in the
 * canonical record order, and the conflict copies exactly its conflict rows, in
 * slot order. Every retained body must reproduce its recorded digest, so a
 * checkpoint cannot quietly rewrite, drop or invent a change, a record or a
 * rejected attempt.
 */
function readCheckpoint(value, through, exact) {
  check(plain(value) && Object.keys(value).sort().join(',') === 'checkpoint,number' && value.number === through,
    'Task store checkpoint is malformed');
  const state = value.checkpoint;
  check(plain(state) && Object.keys(state).sort().join(',') === 'changes,conflicts,records,schema',
    'Task store checkpoint is malformed');
  check(state.schema === CHECKPOINT_SCHEMA, 'Task store checkpoint has an unsupported schema version');
  check(Array.isArray(state.changes) && Array.isArray(state.records) && Array.isArray(state.conflicts),
    'Task store checkpoint is malformed');

  const changes = new Map();
  const heads = new Map();
  const slots = [];
  const conflicts = [];
  for (const tuple of state.changes) {
    const entry = ledgerRow(tuple);
    // Dense and ascending, exactly like the slots it replaces: row k is slot k,
    // so a forged checkpoint cannot quietly leave a covered change out.
    check(entry.number === slots.length + 1 && entry.number <= through,
      'Task store checkpoint ledger is out of sequence');
    validateIdentity(entry, 'Task store checkpoint ledger');
    const key = recordKey(entry);
    const previous = heads.get(key);
    validateIntent(entry, previous, exact && entry.kind !== LINK_KIND);
    const head = previous?.revision ?? 0;
    check(entry.head === head, 'Task store checkpoint ledger disagrees with its replayed head');
    check(!changes.has(entry.changeId), 'Task store checkpoint contains a duplicate changeId');
    changes.set(entry.changeId, { receipt: receiptOf(entry), fingerprint: fingerprint(entry) });
    slots.push(entry);
    if (entry.status === 'applied') {
      check(entry.base === head, 'Task store checkpoint ledger applies to a stale base');
      heads.set(key, entry);
    } else {
      conflicts.push(entry);
    }
  }

  check(slots.length === through, 'Task store checkpoint ledger does not cover every slot it claims');

  const records = new Map();
  let order;
  for (const record of state.records) {
    check(plain(record) &&
      Object.keys(record).sort().join(',') === 'body,changeId,digest,id,kind,revision,slot,source',
      'Task store checkpoint record is malformed');
    const key = recordKey(record);
    const head = heads.get(key);
    check(head !== undefined, 'Task store checkpoint record is not in its ledger');
    check(!records.has(key), 'Task store checkpoint holds one record twice');
    check(record.changeId === head.changeId && record.slot === head.number &&
      record.revision === head.revision && record.digest === head.digest,
      'Task store checkpoint record does not match its ledger');
    check(order === undefined || compareRecords(order, record) < 0,
      'Task store checkpoint records are out of order');
    order = record;
    const body = canonical(record.body, 0, exact && record.kind !== LINK_KIND);
    check(plain(body) && !Array.isArray(body), 'Task store checkpoint record body must be a plain JSON object');
    check(record.digest === digest(JSON.stringify(body)),
      'Task store checkpoint record body does not match its digest');
    records.set(key, { ...head, body });
  }
  check(records.size === heads.size, 'Task store checkpoint is missing a record its ledger applied');

  check(state.conflicts.length === conflicts.length, 'Task store checkpoint does not retain every conflict copy');
  state.conflicts.forEach((copy, index) => {
    const entry = conflicts[index];
    check(plain(copy) &&
      Object.keys(copy).sort().join(',') === 'base,body,changeId,digest,head,id,kind,slot,source',
      'Task store checkpoint conflict copy is malformed');
    check(copy.slot === entry.number && copy.changeId === entry.changeId && copy.source === entry.source &&
      copy.kind === entry.kind && copy.id === entry.id && copy.base === entry.base &&
      copy.head === entry.head && copy.digest === entry.digest,
      'Task store checkpoint conflict copy does not match its ledger');
    const body = canonical(copy.body, 0, exact && copy.kind !== LINK_KIND);
    check(plain(body) && !Array.isArray(body), 'Task store checkpoint conflict body must be a plain JSON object');
    check(copy.digest === digest(JSON.stringify(body)),
      'Task store checkpoint conflict copy does not match its digest');
    entry.body = body;
  });
  return { changes, records, slots, conflicts };
}

/**
 * Read the active checkpoint, if any, and the committed slots above it, then
 * rebuild state. Never writes; refuses gaps. The highest `checkpoint-T` wins:
 * every change slot at or below its T is superseded and ignored (an interrupted
 * reclamation leaves some of them behind, in no particular order), and the run
 * from T+1 upwards must be dense and ascending exactly as before.
 */
function history(root, inspectRecord) {
  const names = fs.readdirSync(root);
  const through = numbered(names, CHECKPOINT_PREFIX).reduce((high, point) => Math.max(high, point.number), 0);
  const changes = new Map();
  const records = new Map();
  const slots = [];
  const conflicts = [];
  let total = 0;
  let number = 1;
  if (through > 0) {
    check(privateEntry(checkpointPath(root, through), true), 'Task store checkpoint is missing its directory');
    const read = readEntry(checkpointPath(root, through), total);
    total = read.total;
    const base = readCheckpoint(read.value, through, read.exact);
    // A later slot can replace the checkpoint head. Inspect it first.
    if (inspectRecord) {
      for (const record of base.records.values()) inspectRecord(inspectionCopy(record));
      for (const conflict of base.conflicts) inspectRecord(inspectionCopy(conflict));
    }
    for (const [changeId, known] of base.changes) changes.set(changeId, known);
    for (const [key, entry] of base.records) records.set(key, entry);
    slots.push(...base.slots);
    conflicts.push(...base.conflicts);
    number = through + 1;
  }
  const seed = { records: new Map(records), conflicts: [...conflicts] };
  while (privateEntry(slotPath(root, number), true)) {
    const read = readEntry(slotPath(root, number), total);
    total = read.total;
    // The entry is reconstructed and re-digested against the state replayed so
    // far, so a delta is resolved before the slot is believed at all.
    const entry = validateEntry(read.value, number, records, read.exact);
    inspectRecord?.(inspectionCopy(entry));
    const key = recordKey(entry);
    const head = records.get(key);
    check(entry.head === (head?.revision ?? 0), 'Task store slot disagrees with the replayed head');
    check(!changes.has(entry.changeId), 'Task store contains a duplicate changeId');
    const receipt = receiptOf(entry);
    changes.set(entry.changeId, { receipt, fingerprint: fingerprint(entry) });
    slots.push(entry);
    if (entry.status === 'applied') {
      check(entry.base === (head?.revision ?? 0), 'Task store slot applies to a stale base');
      records.set(key, { ...entry, revision: entry.base + 1 });
    } else {
      conflicts.push(entry);
    }
    number++;
  }
  const live = numbered(names, SLOT_PREFIX).filter(slot => slot.number > through);
  check(live.length <= number - 1 - through && live.every(slot => slot.number < number),
    'Task store has a missing or non-dense change slot');
  return { changes, records, slots, conflicts, seed, checkpoint: through, next: number, bytes: total };
}

function normalize(change, stored = false) {
  check(plain(change), 'Change must be a plain object');
  const fields = ['changeId', 'source', 'id', 'kind', 'base', 'body'];
  for (const key of Reflect.ownKeys(change)) {
    check(typeof key === 'string' && fields.includes(key), 'Change has an unknown field');
  }
  check(typeof change.changeId === 'string' && CHANGE_ID.test(change.changeId), 'Invalid changeId');
  check(SOURCES.includes(change.source), 'source must be current or legacy');
  check(KINDS.includes(change.kind), `kind must be one of ${KINDS.join(', ')}`);
  const id = change.kind === LINK_KIND ? linkId(change.id) : normalizeId(change.id);
  check(natural(change.base), 'base must be a natural number, 0 for creation');
  const body = canonical(change.body, 0, stored);
  check(plain(body) && !Array.isArray(body), 'body must be a plain JSON object');
  if (change.kind === LINK_KIND) checkDecisionLink(body, id);
  return { changeId: change.changeId, source: change.source, kind: change.kind, id, base: change.base, body };
}

// ── decision links ────────────────────────────────────────────────────────────────────────

/** The key of a decision link: all three of result, target and revision. */
const linkKey = (resultRef, revision, target) =>
  digest(JSON.stringify([resultRef, revision, target.project, target.task]));
/** A link id is that key. A joined string is not used: any separator byte chosen
 * for a join can also occur inside a result reference. */
const linkId = value => {
  check(typeof value === 'string' && SHA256.test(value),
    'a decision link id is the sha256 of (result_ref, revision, target); use decisionLink()');
  return value;
};
const RESULT_REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PARTICIPANT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const MAX_SUMMARY_CHARS = 280;
const MAX_PARTICIPANTS = 64;

/**
 * The whole shape of a decision link, and nothing besides it.
 *
 * The row is a link: a result revision, a target, grounds as digests and dissent as
 * a summary the writer already redacted. Every field is listed here, and an
 * unlisted one is refused — which is how `transcript`, `raw`, `messages`, `secret`,
 * `token`, `api_key`, `password` and `credential` stay out without this file having
 * to know their names. It also names no commit and no task run: the link is not
 * `brain_link_decision_to_commit` and must never be read as one, so there is no
 * field it could be keyed or joined by.
 */
function checkDecisionLink(body, id) {
  const fields = (value, allowed, what) => {
    check(plain(value) && !Array.isArray(value), `a decision link ${what} must be an object`);
    for (const key of Object.keys(value)) {
      check(allowed.includes(key), `a decision link ${what} has no field '${key}'`);
    }
    for (const key of allowed) {
      check(Object.hasOwn(value, key), `a decision link ${what} is missing '${key}'`);
    }
  };
  fields(body, ['result_ref', 'revision', 'target', 'grounds', 'dissent'], 'body');
  check(typeof body.result_ref === 'string' && RESULT_REF.test(body.result_ref),
    'a decision link result_ref must be a reference, exact bytes preserved');
  check(natural(body.revision), 'a decision link revision must be a natural number');
  fields(body.target, ['project', 'task'], 'target');
  check(typeof body.target.project === 'string' && SLUG_ID.test(body.target.project),
    'a decision link target project must be a slug');
  check(typeof body.target.task === 'string' && body.target.task.length > 0
    && body.target.task.length <= MAX_ID_CHARS && canonicalId(body.target.task),
    'a decision link target task must be a queue number or slug id');
  check(Array.isArray(body.grounds) && body.grounds.length > 0
    && body.grounds.length <= MAX_PARTICIPANTS, 'a decision link needs grounds');
  for (const ground of body.grounds) {
    fields(ground, ['participant', 'grounds_digest'], 'ground');
    check(typeof ground.participant === 'string' && PARTICIPANT.test(ground.participant),
      'a decision link ground needs a participant');
    check(typeof ground.grounds_digest === 'string' && SHA256.test(ground.grounds_digest),
      'a decision link ground is a sha256 digest, never the grounds themselves');
  }
  check(Array.isArray(body.dissent) && body.dissent.length <= MAX_PARTICIPANTS,
    'a decision link dissent must be a list');
  for (const entry of body.dissent) {
    fields(entry, ['participant', 'summary'], 'dissent');
    check(typeof entry.participant === 'string' && PARTICIPANT.test(entry.participant),
      'a decision link dissent needs a participant');
    check(typeof entry.summary === 'string' && entry.summary.length > 0
      && entry.summary.length <= MAX_SUMMARY_CHARS,
      'a decision link dissent is a short summary, never a transcript');
  }
  check(id === linkKey(body.result_ref, body.revision, body.target),
    'a decision link id must be the key of its own body');
}

/**
 * Build the change for one decision link. The id is the key, and the `changeId` is
 * the key together with the grounds, so the same link written twice is one row
 * while a different body on the same key reaches the store as a conflict
 * and is preserved with its rejected body.
 *
 * @param {object} link `{ result_ref, revision, target, grounds, dissent }`
 * @param {object} [options] `{ source, base }` — `base` is the revision of the row
 *   this change is written against, 0 for the first write.
 */
export function decisionLink(link, { source = 'current', base = 0 } = {}) {
  check(plain(link) && !Array.isArray(link), 'a decision link must be a plain object');
  const body = canonical(link);
  const id = plain(body.target) && !Array.isArray(body.target)
    && typeof body.result_ref === 'string' && natural(body.revision)
    ? linkKey(body.result_ref, body.revision, body.target)
    // Not keyable: `checkDecisionLink` below says which field is wrong.
    : '';
  const change = { changeId: '', source, kind: LINK_KIND, id, base, body };
  checkDecisionLink(body, linkId(id));
  change.changeId = 'dl-' + digest(JSON.stringify([
    id, body.grounds.map(g => [g.participant, g.grounds_digest]),
    body.dissent.map(d => [d.participant, d.summary]),
  ]));
  return change;
}

// ── sync journal ──────────────────────────────────────────────────────────────────────────

/** The one record a sync journal keeps in its folder, see ../sync/journal.mjs. */
const JOURNAL_KEY = recordKey({ source: 'current', kind: 'note', id: '1' });
const journalBody = body => plain(body?.doc) && Object.keys(body).sort().join(',') === 'doc,layout,seq' &&
  [1, 2].includes(body.layout) && natural(body.seq) && body.seq === body.doc.seq;

/** Whether a value is or contains an integer beyond ±(2^53 - 1). */
const inexact = value => value !== null && typeof value === 'object'
  ? Object.values(value).some(inexact)
  : Number.isInteger(value) && !Number.isSafeInteger(value);

/**
 * Whether every such integer in the next sync document is part of something
 * the saved document already holds at the same place: the id of a record, its
 * head, a retained conflict, a pending edit or a held edit. An edit must be
 * equal as a whole, with its change id, digests and body, and its record must
 * keep its identity. An edit that moved is not at the same place.
 */
function keepsSaved({ doc, ...frame }, { doc: saved }) {
  const same = (next, old) => JSON.stringify(next) === JSON.stringify(old);
  const kept = (edits, old) => !inexact(edits) || (Array.isArray(edits) && Array.isArray(old) &&
    edits.every((edit, index) => !inexact(edit) || same(edit, old[index])));
  const { entities, pending, held, ...rest } = doc;
  if (inexact(frame) || inexact(rest) || !kept(pending, saved.pending) || !kept(held, saved.held)) return false;
  if (!inexact(entities)) return true;
  return plain(entities) && plain(saved.entities) && Object.entries(entities).every(([key, entity]) => {
    if (!inexact(entity)) return true;
    if (!plain(entity) || !Object.hasOwn(saved.entities, key) || !plain(saved.entities[key])) return false;
    const { head, retained, history: revisions, ...record } = entity;
    const { head: oldHead, retained: oldRetained, history: oldRevisions, ...oldRecord } = saved.entities[key];
    return !inexact(revisions) && same(record, oldRecord) &&
      kept([head], [oldHead]) && kept(retained, oldRetained);
  });
}

/** Admit only the next revision of the sync journal in this folder, judged against the replayed head. */
function checkJournal(change, state) {
  const saved = state.records.get(JOURNAL_KEY);
  check(recordKey(change) === JOURNAL_KEY && state.records.size === 1 && saved !== undefined &&
    journalBody(saved.body) && journalBody(change.body), 'Task store holds no sync journal for this change');
  check(change.base === saved.revision, 'Sync journal head moved, nothing was written');
  check(keepsSaved(change.body, saved.body),
    'Change body integers must be exactly representable, except in a saved edit that stays as it is');
}

/**
 * Apply one change. Idempotent per changeId: a replay of the identical change
 * returns the stored receipt without writing. The exception is a body with an
 * integer beyond ±(2^53 - 1): it is refused before the lookup, even if an
 * earlier version saved this very change, because the value may have been
 * rounded when it was parsed and cannot be compared. A replay of the same
 * changeId with different content is rejected. A base that does not match the current
 * head is not an error that loses data - it is recorded as an immutable
 * conflict slot so both the committed record and the rejected attempt survive,
 * and the returned receipt reports status 'conflict' with the real head.
 *
 * A duplicate is only ever reported from a slot that is already committed and
 * digest-checked on disk, and it never appends a slot of its own, so a
 * `duplicate: true` receipt can never be a premature success. Compaction does
 * not weaken that: a retired changeId still resolves, from the checkpoint's
 * ledger, to the very same receipt the original slot returned.
 */
function apply(root, input, inspectRecord, approveCreation, replica, managed, ordinary, journal) {
  check(!receiving.has(root) || receiving.get(root) === replica?.guard);
  if (replica) {
    check(typeof replica.guard === 'function', 'Replica creation requires a guard');
    replica.checkRoot();
    // Snapshot own data fields once so validation and publication agree.
    check(plain(input), 'Change must be a plain object');
    const fields = Object.getOwnPropertyDescriptors(input);
    check(Reflect.ownKeys(fields).length === 6 &&
      ['source', 'kind', 'id', 'changeId', 'base', 'body'].every(key =>
        Object.hasOwn(fields, key) && Object.hasOwn(fields[key], 'value')), 'Invalid replica change');
    input = Object.defineProperties(Object.create(null), fields);
    check(input.base === 0 || (ordinary && input.base === 1), 'Replica changes must be creations');
  }
  const change = normalize(input, journal !== undefined);
  if (managed) check(change.base === 0 && change.id === input.id);
  const bodyJson = JSON.stringify(change.body);
  // The cap is on the body itself, not on its encoded size: a delta makes a
  // long-lived record affordable, it does not raise what one version may be.
  check(Buffer.byteLength(bodyJson) <= MAX_CHANGE_BYTES - 4096, 'Change body exceeds the per-change byte limit');
  const bodyDigest = digest(bodyJson);
  for (let retry = 0; retry < MAX_RETRIES; retry++) {
    if (managed) managed.checkRoot();
    replica?.checkRoot();
    const state = history(root, inspectRecord);
    replica?.checkRoot();
    journal?.(change, state);
    const known = state.changes.get(change.changeId);
    if (known) {
      const matches = known.fingerprint === fingerprint({ ...change, digest: bodyDigest });
      if (replica?.observed) {
        // A prior rename may have become visible before the root fsync failed.
        // Flush the validated journal before relying on it, even for collisions.
        syncDirectory(root);
        replica.checkRoot();
        if (!matches || known.receipt.status === 'conflict') return REPLICA_SKIPPED;
        if (ordinary) {
          const saved = state.slots[known.receipt.slot - 1];
          if (state.records.get(recordKey(change))?.number !== saved.number ||
              state.conflicts.some(row => recordKey(row) === recordKey(change)) ||
              !ordinary.matches(saved, state.slots)) return REPLICA_SKIPPED;
        }
      }
      check(matches,
        'Replay of changeId ' + change.changeId + ' does not match the committed change');
      if (managed) {
        const entry = state.slots[known.receipt.slot - 1];
        check(typeof entry.editorIntent === 'string' && known.receipt.status === 'applied');
        managed.checkRoot();
        syncDirectory(root);
      }
      return Object.freeze({ ...known.receipt, duplicate: true });
    }
    const previous = state.records.get(recordKey(change));
    const clean = !state.conflicts.some(copy => recordKey(copy) === recordKey(change));
    const proof = ordinary && clean && change.base === (previous?.revision ?? 0)
      ? ordinary.prove(structuredClone(change), state.next, previous) : undefined;
    if (replica) {
      const occupied = ordinary ? !proof : previous || !clean;
      if (occupied && replica.observed) {
        syncDirectory(root);
        replica.checkRoot();
        return REPLICA_SKIPPED;
      }
      check(!occupied, 'Replica target is occupied or conflicted');
    }
    const head = previous?.revision ?? 0;
    const applied = change.base === head;
    const entry = {
      number: state.next,
      changeId: change.changeId,
      source: change.source,
      kind: change.kind,
      id: change.id,
      base: change.base,
      head,
      status: applied ? 'applied' : 'conflict',
      revision: applied ? change.base + 1 : null,
      digest: bodyDigest,
    };
    const full = { ...entry, body: change.body };
    if (proof) {
      const { direction, binding, seq, parentSeq, creationDigest } = proof;
      full.editorIntent = { version: 2, direction, binding, seq, parentSeq,
        seal: evidenceSeal(entry, previous, proof) };
      if (creationDigest !== undefined) full.editorIntent.creationDigest = creationDigest;
      validateIntent(full, previous);
    }
    if (approveCreation && applied && head === 0 &&
        !state.conflicts.some(copy => recordKey(copy) === recordKey(change))) {
      const marker = approveCreation(structuredClone(change), entry.number);
      if (typeof marker === 'string' && SHA256.test(marker)) full.editorIntent = marker;
    }
    if (managed) check(full.editorIntent && applied && !previous);
    let payload = full;
    // Only a successive applied version of this very record may be a delta, and
    // only when the delta really is the smaller encoding. An identical body is
    // the empty object patch, which is smaller than repeating the document.
    if (applied && previous !== undefined && !proof) {
      const op = diffValue(previous.body, change.body) ?? { obj: {} };
      const candidate = { ...entry, delta: { from: previous.number, op } };
      if (JSON.stringify(candidate).length < JSON.stringify(full).length) payload = candidate;
    }
    const json = JSON.stringify(payload);
    check(state.bytes + 64 + Buffer.byteLength(json) <= MAX_TOTAL_BYTES, 'Task store exceeds its total byte limit');
    const bytes = digest(json) + json;
    if (replica) {
      inspectRecord?.(proof ? inspectionCopy(full) : JSON.parse(json));
      replica.checkRoot();
      const { guard } = replica;
      const allowed = guard() === true;
      if (!allowed && replica.observed) {
        // A denial can coincide with damage during the owner callback.
        replica.checkRoot();
        history(root, inspectRecord);
        replica.checkRoot();
        return REPLICA_SKIPPED;
      }
      check(allowed, 'Replica creation denied');
      replica.checkRoot();
      // A callback may append and even compact away the proposed slot.
      // Replay without callbacks and retry authorization on a changed journal.
      const current = history(root);
      if (current.next !== state.next || current.checkpoint !== state.checkpoint) continue;
      check(!current.changes.has(change.changeId) &&
        (proof ? ordinary.intact(current.records.get(recordKey(change)), previous) : !current.records.has(recordKey(change))) &&
        !current.conflicts.some(copy => recordKey(copy) === recordKey(change)),
        'Replica target changed during authorization');
      check(current.bytes + Buffer.byteLength(bytes) <= MAX_TOTAL_BYTES, 'Task store exceeds its total byte limit');
      replica.checkRoot();
    }
    // A grant can re-enter the store, including while the slot is staged.
    // Never publish a decision against a different head or retired slot.
    let withdrawn = false;
    const beforePublish = proof ? () => {
      ordinary.checkRoot();
      if (!ordinary.live()) {
        withdrawn = true;
        return false;
      }
      const current = history(root);
      ordinary.checkRoot();
      return current.next === state.next && current.checkpoint === state.checkpoint &&
        !current.changes.has(change.changeId) && current.bytes + Buffer.byteLength(bytes) <= MAX_TOTAL_BYTES &&
        !current.conflicts.some(row => recordKey(row) === recordKey(change)) &&
        ordinary.intact(current.records.get(recordKey(change)), previous);
    } : managed && (() => {
      managed.checkRoot();
      check(approveCreation(structuredClone(change), entry.number) === full.editorIntent);
      managed.checkRoot();
      const current = history(root);
      if (current.next !== state.next || current.checkpoint !== state.checkpoint) return false;
      check(!receiving.has(root) && !current.changes.has(change.changeId) &&
        !current.records.has(recordKey(change)) &&
        !current.conflicts.some(copy => recordKey(copy) === recordKey(change)) &&
        current.bytes + Buffer.byteLength(bytes) <= MAX_TOTAL_BYTES);
      return true;
    });
    // Judge a sync journal once more with its slot staged. A head that moved
    // is an error here, so a late write never becomes a conflict copy.
    const beforeJournal = journal && (() => {
      const current = history(root);
      journal(change, current);
      return current.next === state.next && current.checkpoint === state.checkpoint;
    });
    if (commit(root, state.next, bytes, replica?.guard, beforePublish ?? beforeJournal)) return receiptOf(entry);
    if (withdrawn) {
      ordinary.checkRoot();
      history(root);
      ordinary.checkRoot();
      if (replica) return REPLICA_SKIPPED;
      ordinary = undefined; // Preserve the local save without renewing a withdrawn grant.
    }
  }
  throw new Error('Task store busy: another writer kept winning the next change slot');
}

/**
 * The replayed state as of slot `through`: the ledger of every change up to it,
 * the live record heads and every conflict copy. Slots the active checkpoint
 * already covers are taken from it rather than replayed again, so this is the
 * same state a reader sees - just cut at an earlier point.
 */
function stateAt(state, through) {
  const records = new Map(state.seed.records);
  const conflicts = [...state.seed.conflicts];
  const ledger = [];
  for (const entry of state.slots) {
    if (entry.number > through) break;
    ledger.push(entry);
    if (entry.number <= state.checkpoint) continue;
    if (entry.status === 'applied') records.set(recordKey(entry), entry);
    else conflicts.push(entry);
  }
  return { ledger, records: [...records.values()].sort(compareRecords), conflicts };
}

/** The checkpoint document for a cut state: ledger, live bodies, conflict copies. */
function checkpointPayload(at, through) {
  return {
    checkpoint: {
      changes: at.ledger.map(ledgerTuple),
      conflicts: at.conflicts.map(entry => ({
        base: entry.base,
        body: entry.body,
        changeId: entry.changeId,
        digest: entry.digest,
        head: entry.head,
        id: entry.id,
        kind: entry.kind,
        slot: entry.number,
        source: entry.source,
      })),
      records: at.records.map(entry => ({
        body: entry.body,
        changeId: entry.changeId,
        digest: entry.digest,
        id: entry.id,
        kind: entry.kind,
        revision: entry.revision,
        slot: entry.number,
        source: entry.source,
      })),
      schema: CHECKPOINT_SCHEMA,
    },
    number: through,
  };
}

/**
 * Prove a just-published checkpoint before anything it supersedes is reclaimed:
 * it must be on disk byte for byte, it must be the checkpoint the store now
 * reads from, and the whole store - checkpoint plus the slots above it - must
 * still replay. A checkpoint that fails is removed again, which restores the
 * store exactly, because no slot has been touched yet.
 */
function adopt(root, through, bytes, inspectRecord) {
  try {
    const read = readEntry(checkpointPath(root, through), 0);
    check(read.bytes === bytes, 'Task store checkpoint was not stored byte for byte');
    const state = history(root, inspectRecord);
    check(state.checkpoint === through, 'Task store did not adopt the checkpoint it just published');
    return state;
  } catch (error) {
    fs.rmSync(checkpointPath(root, through), { recursive: true, force: true });
    syncDirectory(root);
    throw error;
  }
}

/**
 * Remove what the active checkpoint made redundant: the change slots it covers,
 * the checkpoints it superseded, and staging directories abandoned longer ago
 * than STALE_STAGE_MS. Only owner-only private entries are removed - anything
 * else in slot or checkpoint name space is refused rather than deleted - and a
 * live writer's fresh staging directory is deliberately left alone. Safe to
 * interrupt and safe to repeat: a reader ignores every one of these entries.
 */
function reclaim(root, through) {
  const names = fs.readdirSync(root);
  let slots = 0;
  for (const slot of numbered(names, SLOT_PREFIX)) {
    if (slot.number > through || !privateEntry(join(root, slot.name), true)) continue;
    fs.rmSync(join(root, slot.name), { recursive: true, force: true });
    slots++;
  }
  let checkpoints = 0;
  for (const point of numbered(names, CHECKPOINT_PREFIX)) {
    if (point.number >= through || !privateEntry(join(root, point.name), true)) continue;
    fs.rmSync(join(root, point.name), { recursive: true, force: true });
    checkpoints++;
  }
  let stages = 0;
  const cutoff = Date.now() - STALE_STAGE_MS;
  for (const name of names.filter(entry => entry.startsWith(STAGE_PREFIX))) {
    const stat = fs.lstatSync(join(root, name), { throwIfNoEntry: false });
    if (!stat || !stat.isDirectory() || stat.uid !== process.getuid() || stat.mtimeMs > cutoff) continue;
    fs.rmSync(join(root, name), { recursive: true, force: true });
    stages++;
  }
  if (slots + checkpoints + stages > 0) syncDirectory(root);
  return Object.freeze({ slots, checkpoints, stages });
}

/** What a compaction or recovery call reports about the store it just read. */
const summary = state => ({
  checkpoint: state.checkpoint > 0 ? state.checkpoint : null,
  slots: state.next - 1,
  retained: state.next - 1 - state.checkpoint,
  records: state.records.size,
  conflicts: state.conflicts.length,
  bytes: state.bytes,
});

/**
 * Retire every superseded change slot behind one checkpoint, preserving every
 * durable idempotence key, conflict copy, record identity and slot number.
 *
 * The checkpoint covers slots 1..next-2, so the newest change keeps a slot of
 * its own; a store with nothing new to retire is reported as `compacted: false`
 * and writes nothing, which makes a second call a no-op. The checkpoint is
 * validated in memory, published by rename, read back byte for byte and replayed
 * before a single covered slot is reclaimed, and rolled back if any of that
 * fails. Run it while no other writer is mid-apply.
 */
function compactStore(root, inspectRecord) {
  check(!receiving.has(root));
  const before = history(root, inspectRecord);
  const through = before.next - 2;
  let state = before;
  let compacted = false;
  if (through > before.checkpoint) {
    const json = JSON.stringify(checkpointPayload(stateAt(before, through), through));
    const bytes = digest(json) + json;
    check(Buffer.byteLength(bytes) <= MAX_CHECKPOINT_BYTES, 'Task store checkpoint exceeds its byte limit');
    check(Buffer.byteLength(bytes) + before.bytes <= MAX_TOTAL_BYTES, 'Task store exceeds its total byte limit');
    // Read as a checkpoint before it may shadow anything: a document this module
    // would refuse on reopen is never published in the first place.
    readCheckpoint(JSON.parse(json), through, true);
    compacted = publish(root, CHECKPOINT_PREFIX + through, bytes);
    state = compacted ? adopt(root, through, bytes, inspectRecord) : history(root, inspectRecord);
  }
  return Object.freeze({
    ...summary(state),
    compacted,
    reclaimed: reclaim(root, state.checkpoint),
    verified: true,
    durable: true,
  });
}

/**
 * Finish whatever a crash or a kill left half done and report the live store:
 * reclaim the slots the active checkpoint covers, drop superseded checkpoints
 * and abandoned staging directories. Reads never depend on this - the store
 * replays identically before and after - so recovery only ever frees space, and
 * it refuses rather than deletes if it meets anything it does not own.
 */
function recoverStore(root, inspectRecord) {
  check(!receiving.has(root));
  const state = history(root, inspectRecord);
  return Object.freeze({
    ...summary(state),
    reclaimed: reclaim(root, state.checkpoint),
    durable: true,
  });
}

/**
 * Total order over canonical ids: queue numbers first, segment by segment, then
 * slug ids by code unit. Mixed shapes never produce a NaN comparison.
 */
function compareIds(left, right) {
  const leftNumeric = NUMERIC_ID.test(left);
  const rightNumeric = NUMERIC_ID.test(right);
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
  if (!leftNumeric) return left < right ? -1 : left > right ? 1 : 0;
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const delta = (a[index] ?? -1) - (b[index] ?? -1);
    if (delta !== 0) return delta;
  }
  return 0;
}

function compareRecords(a, b) {
  return SOURCES.indexOf(a.source) - SOURCES.indexOf(b.source) ||
    KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) ||
    compareIds(a.id, b.id);
}

/**
 * Current state plus the full retained history, in a stable order. A compacted
 * store reports the same records, conflicts and per-change history as before it
 * was compacted; `checkpoint` names the slot number through which that history
 * is held in a checkpoint rather than in individual slots, and is null until a
 * store is compacted.
 */
function snapshot(root, inspectRecord) {
  const state = history(root, inspectRecord);
  const records = [...state.records.values()].sort(compareRecords).map(entry => ({
    source: entry.source,
    kind: entry.kind,
    id: entry.id,
    revision: entry.revision,
    changeId: entry.changeId,
    slot: entry.number,
    digest: entry.digest,
    body: entry.body,
  }));
  return {
    schemaVersion: 1,
    slots: state.next - 1,
    checkpoint: state.checkpoint > 0 ? state.checkpoint : null,
    bytes: state.bytes,
    sources: SOURCES,
    records,
    conflicts: state.conflicts.map(entry => ({
      slot: entry.number,
      changeId: entry.changeId,
      source: entry.source,
      kind: entry.kind,
      id: entry.id,
      base: entry.base,
      head: entry.head,
      digest: entry.digest,
      body: entry.body,
    })),
    history: state.slots.map(entry => ({
      slot: entry.number,
      changeId: entry.changeId,
      status: entry.status,
      source: entry.source,
      kind: entry.kind,
      id: entry.id,
      base: entry.base,
      head: entry.head,
      revision: entry.revision,
      digest: entry.digest,
    })),
  };
}

/**
 * Open an owner-only store directory. By default create it if absent. The returned handle
 * holds no cached state: every apply(), snapshot(), compact() and recover()
 * re-reads the committed slots, so a second handle, a reconnect or a restart
 * observes the same store.
 */
export function openStore(directory, { inspectRecord, openMode = 'create' } = {}) {
  check(typeof directory === 'string' && directory.length > 0, 'openStore requires a directory path');
  const root = resolve(directory);
  // The parent chain is validated BEFORE mkdir: mkdirSync() follows a symlinked
  // parent, so checking the root's realpath only afterwards would already have
  // created the directory behind the link. A rejected root writes nothing.
  const parent = dirname(root);
  check(fs.realpathSync.native(parent) === parent, 'Task store root must not be reached through a symlink');
  check(['create', 'exclusive', 'existing'].includes(openMode), 'Invalid task store open mode');
  if (openMode !== 'existing') {
    try {
      fs.mkdirSync(root, { mode: 0o700 });
      syncDirectory(root, 0o700);
    } catch (error) {
      if (openMode === 'exclusive' || error.code !== 'EEXIST') throw error;
    }
  }
  check(privateEntry(root, true), 'Task store root is not an owner-only 0700 directory');
  check(fs.realpathSync.native(root) === root, 'Task store root must not be reached through a symlink');
  const identity = fs.lstatSync(root, { bigint: true });
  function checkRoot() {
    const now = fs.lstatSync(root, { bigint: true });
    check(now.dev === identity.dev && now.ino === identity.ino && now.birthtimeNs === identity.birthtimeNs &&
      privateEntry(root, true) && fs.realpathSync.native(root) === root, 'Replica store root changed');
  }
  // Only the paired server adapter keeps this closure. Public replica and
  // managed methods below retain their creation-only contracts.
  const bridge = Object.freeze({
    intents() {
      checkRoot();
      const rows = history(root, inspectRecord).slots
        .filter(entry => Object.hasOwn(entry, 'editorIntent') &&
          (typeof entry.editorIntent === 'string' || entry.editorIntent.direction === 'push'))
        .map(({ number, editorIntent, changeId, source, kind, id, base, body }) => ({
          slot: number, marker: editorIntent, change: { changeId, source, kind, id, base, body },
        }));
      checkRoot();
      return rows;
    },
    read() {
      checkRoot();
      const state = history(root);
      syncDirectory(root);
      checkRoot();
      return state.slots;
    },
    write(change, plan, guard) {
      const replica = guard ? { guard, checkRoot, observed: true } : undefined;
      const result = apply(root, change, inspectRecord, undefined, replica, undefined, {
        ...plan, checkRoot,
        intact(now, prior) {
          return !prior ? !now : now?.number === prior.number && now.digest === prior.digest &&
            now.changeId === prior.changeId && now.editorIntent?.seal === prior.editorIntent?.seal;
        },
      });
      checkRoot();
      if (!guard) return result;
      if (result === REPLICA_SKIPPED) return 'skipped';
      check(result.durable && result.status === 'applied' && result.base === change.base &&
        result.head === change.base && result.revision === change.base + 1);
      return 'applied';
    },
  });
  const handle = Object.freeze({
    dir: root,
    // Only the verified pull observer accounts for refusals as completed work.
    applyVerifiedReplica(change, guard) {
      const result = apply(root, change, inspectRecord, undefined, { guard, checkRoot, observed: true });
      checkRoot();
      return result === REPLICA_SKIPPED || (result.durable === true && result.status === 'applied' &&
        result.base === 0 && result.head === 0 && result.revision === 1);
    },
    applyReplica: (change, guard) => apply(root, change, inspectRecord, undefined, { guard, checkRoot }),
    apply: change => apply(root, change, inspectRecord),
    applyEditor: (change, approve) => apply(root, change, inspectRecord, approve),
    applyManagedEditor: (change, approve) =>
      apply(root, change, inspectRecord, approve, undefined, { checkRoot }),
    // Validate the retained marker against the actual live head in one replay.
    managedIntents(flush = false) {
      checkRoot();
      check(!receiving.has(root));
      const state = history(root, inspectRecord);
      const intents = [];
      for (const entry of state.slots) {
        if (!entry.editorIntent) continue;
        check(typeof entry.editorIntent === 'string');
        const key = recordKey(entry);
        const head = state.records.get(key);
        check(head?.number === entry.number && head.digest === entry.digest &&
          head.changeId === entry.changeId && head.revision === 1 &&
          !state.conflicts.some(copy => recordKey(copy) === key));
        intents.push({ slot: entry.number, marker: entry.editorIntent, digest: entry.digest,
          change: normalize({ changeId: entry.changeId, source: entry.source, kind: entry.kind,
            id: entry.id, base: entry.base, body: entry.body }) });
      }
      checkRoot();
      if (flush) syncDirectory(root);
      return intents;
    },
    editorIntents: () => history(root, inspectRecord).slots
      .filter(entry => Object.hasOwn(entry, 'editorIntent') && typeof entry.editorIntent === 'string')
      .map(({ number, editorIntent, changeId, source, kind, id, base, body }) => ({
        slot: number,
        marker: editorIntent,
        change: { changeId, source, kind, id, base, body },
      })),
    snapshot: () => snapshot(root, inspectRecord),
    compact: () => compactStore(root, inspectRecord),
    recover: () => recoverStore(root, inspectRecord),
  });
  ordinaryStores.set(handle, bridge);
  journals.set(handle, input => {
    const change = normalize(input, true);
    checkJournal(change, history(root, inspectRecord));
    return () => apply(root, change, inspectRecord, undefined, undefined, undefined, undefined, checkJournal);
  });
  return handle;
}

const journals = new WeakMap();
/**
 * Prepare the next revision of a sync journal that still holds integers beyond
 * ±(2^53 - 1) from an earlier version. They may only stay in saved edits that
 * do not change; a new one is refused as everywhere else. The change is checked
 * now, and again against the head on disk when the returned function saves it.
 */
export function reviseJournal(handle, change) {
  const prepare = journals.get(handle);
  check(prepare, 'reviseJournal requires an open task store');
  return prepare(change);
}

// Resolve the optional adapter only on explicit pairing, after module startup.
// Neither public store handles nor callers of this function receive the writer.
const ordinaryStores = new WeakMap();
export async function attachOrdinaryStore(handle, ticket) {
  const bridge = ordinaryStores.get(handle);
  check(bridge);
  const { acceptOrdinaryStore } = await import('../../apps/server/store-api.mjs');
  acceptOrdinaryStore(handle, ticket, bridge);
}
