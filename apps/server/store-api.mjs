/**
 * Durable product API over the task store.
 *
 * The single writer is modules/tasks/store.mjs, opened on <data root>/store.
 * Nothing in this module writes a file itself, nothing reads or mutates the
 * operational queue, and no state is cached: every request replays the committed
 * slots, so a restart, a second handle and a concurrent writer all observe the
 * same store.
 *
 * Conflicts. The store never discards anything: a change whose base does not
 * match the head is committed as an immutable conflict slot, so the committed
 * record and the rejected attempt both survive. GET /api/state therefore lists
 * the conflicts that are still open, while every conflict copy stays on disk as
 * audit. A resolution is itself an ordinary applied change, committed with a
 * server-derived changeId `r<slot>.<client changeId>`; a conflict counts as
 * resolved only when such an applied slot exists for the very same
 * (source, kind, id) and names that conflict slot. The marker is thus part of
 * the durable history - it survives a restart, it keeps the audit trail intact,
 * and it needs no second store and no mutation of the conflict copy. The `r<n>.`
 * prefix is reserved: a plain /api/change may not use it, so a client cannot
 * mark somebody else's conflict resolved. Replaying a resolution is idempotent
 * because the derived changeId is a pure function of the client's own changeId.
 */
import { isDeepStrictEqual, types } from 'node:util';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';

import { openStore, reserveReplicaStore } from '../../modules/tasks/store.mjs';
import { badRequest, conflict, HttpError } from './http.mjs';

// Resolve optional sync before exposing the API. Receive must reserve the
// device synchronously, before any owner callback or await.
let sync;
try {
  const { withFreshPull, isManagedFunction, matchesManagedEditor, matchesOrdinaryDevice } = await import('../../modules/sync/local-device.mjs');
  const client = await import('../../modules/sync/device-client.mjs');
  sync = { withFreshPull, client, isManagedFunction, matchesManagedEditor, matchesOrdinaryDevice };
} catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND' ||
      (error.url && !error.url.startsWith(new URL('../../modules/sync/', import.meta.url).href))) {
    throw new Error('Sync initialization failed');
  }
}

const SOURCES = Object.freeze(['current', 'legacy']);
const KINDS = Object.freeze(['task', 'note']);
const STATUSES = Object.freeze(['todo', 'doing', 'review', 'done']);
const PRIORITIES = Object.freeze(['high', 'mid', 'low']);

const CHANGE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** Server-owned changeId namespace for resolutions: never accepted from a client. */
const RESOLVE_MARKER = /^r(\d+)\./;
const NUMERIC_ID = /^(?:0|[1-9]\d{0,15})(?:\.(?:0|[1-9]\d{0,15})){0,3}$/;
const SLUG_ID = /^(?=[a-z0-9-]*[a-z])[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_ID_CHARS = 64;
const MAX_LINE_CHARS = 512;
const MAX_TEXT_CHARS = 64 * 1024;
const MAX_DEPTH = 32;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const LINE_CONTROL = /[\u0000-\u001f\u007f]/;
const PROTO = '__proto__';

/**
 * Ids that name a reachable property of Object.prototype, plus `prototype` itself.
 *
 * The store keys records in a Map, so such an id aliases nothing there - this is
 * not a repair of an observed collision. It is the same rule the body already
 * follows: a reachable `__proto__` key is refused outright rather than accepted
 * and hoped about, and an id is no safer than a key just because the grammar
 * happens to admit it. `constructor` is the only one of these that the documented
 * slug grammar accepts at all (every other name is camelCase or underscored and
 * is already refused); the set is derived rather than spelled out so it stays a
 * rule instead of one magic word.
 */
const RESERVED_IDS = Object.freeze(new Set([
  ...Object.getOwnPropertyNames(Object.prototype), 'prototype',
]));

const isPlainObject = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

const isNatural = (value) => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);

/** Accepts exactly what the store accepts, without normalizing it here. */
function isAcceptableId(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 && !Object.is(value, -0) && NUMERIC_ID.test(String(value));
  }
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ID_CHARS) return false;
  const bare = value.startsWith('#') && NUMERIC_ID.test(value.slice(1)) ? value.slice(1) : value;
  if (RESERVED_IDS.has(bare)) return false;
  return NUMERIC_ID.test(bare) || SLUG_ID.test(bare);
}

/** A reachable `__proto__` key is refused outright rather than silently dropped. */
function assertSafeShape(value, path, depth = 0) {
  if (depth > MAX_DEPTH) throw badRequest(`${path} is nested too deeply`);
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertSafeShape(item, `${path}[${index}]`, depth + 1));
    return;
  }
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw badRequest(`${path} must be a finite number`);
    return;
  }
  if (!isPlainObject(value)) throw badRequest(`${path} must be plain JSON data`);
  for (const key of Object.keys(value)) {
    if (key === PROTO) throw badRequest(`${path} must not contain a __proto__ key`);
    assertSafeShape(value[key], `${path}.${key}`, depth + 1);
  }
}

/**
 * True if a whole number at any depth lies outside the exact range. JSON.parse may
 * already have rounded it, so nobody can tell which number was sent. The store
 * refuses it in every new change, also in a repeat of a saved one.
 */
function hasInexactInteger(value) {
  if (typeof value === 'number') return Number.isInteger(value) && !Number.isSafeInteger(value);
  return value !== null && typeof value === 'object' && Object.values(value).some((item) => hasInexactInteger(item));
}

function requireLine(body, field, { max = MAX_LINE_CHARS, required = true } = {}) {
  if (!Object.hasOwn(body, field)) {
    if (required) throw badRequest(`body.${field} is required`);
    return;
  }
  const value = body[field];
  if (typeof value !== 'string') throw badRequest(`body.${field} must be a string`);
  if (value.length > max) throw badRequest(`body.${field} must be at most ${max} characters`);
  if (LINE_CONTROL.test(value)) throw badRequest(`body.${field} must not contain control characters`);
}

function requireText(body, field) {
  if (!Object.hasOwn(body, field)) throw badRequest(`body.${field} is required`);
  const value = body[field];
  if (typeof value !== 'string') throw badRequest(`body.${field} must be a string`);
  if (value.length > MAX_TEXT_CHARS) throw badRequest(`body.${field} must be at most ${MAX_TEXT_CHARS} characters`);
  if (CONTROL.test(value)) throw badRequest(`body.${field} must not contain control characters`);
}

function requireEnum(body, field, allowed) {
  if (!Object.hasOwn(body, field)) throw badRequest(`body.${field} is required`);
  if (!allowed.includes(body[field])) throw badRequest(`body.${field} must be one of ${allowed.join(', ')}`);
}

/**
 * Validate the known fields of a record body and leave every other field exactly
 * as it arrived: an unknown field is preserved verbatim, never stripped and
 * never rewritten.
 */
function validateBody(kind, body) {
  if (!isPlainObject(body)) throw badRequest('body must be a JSON object');
  assertSafeShape(body, 'body');
  if (kind === 'task') {
    requireLine(body, 'title');
    if (body.title.trim() === '') throw badRequest('body.title must not be empty');
    requireLine(body, 'project');
    requireEnum(body, 'status', STATUSES);
    requireEnum(body, 'priority', PRIORITIES);
    requireText(body, 'note');
    return body;
  }
  requireLine(body, 'title');
  if (body.title.trim() === '') throw badRequest('body.title must not be empty');
  requireLine(body, 'project');
  requireText(body, 'body');
  requireLine(body, 'tags');
  if (Object.hasOwn(body, 'taskId')) {
    requireLine(body, 'taskId', { max: MAX_ID_CHARS });
    if (!isAcceptableId(body.taskId)) throw badRequest('body.taskId must be a queue number or a slug id');
  }
  return body;
}

/**
 * Validate one change request. `extra` names the additional top-level field a
 * resolve request carries, so a stray field is still refused on both routes.
 * `exact: false` is for holding a saved or synced edit to the editor rules, never for a request.
 */
export function validateChange(input, { extra = [], exact = true } = {}) {
  const allowed = ['changeId', 'source', 'kind', 'id', 'base', 'body', ...extra];
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) throw badRequest(`unknown field ${key}`);
  }
  if (typeof input.changeId !== 'string' || !CHANGE_ID.test(input.changeId)) {
    throw badRequest('changeId must be a short opaque token, e.g. crypto.randomUUID()');
  }
  if (!SOURCES.includes(input.source)) throw badRequest('source must be current or legacy');
  if (!KINDS.includes(input.kind)) throw badRequest('kind must be task or note');
  if (!isAcceptableId(input.id)) {
    throw badRequest('id must be a queue number (12, #12, 642.2) or a lowercase slug id (115b, syc-05-poc)');
  }
  if (!isNatural(input.base)) throw badRequest('base must be a revision number, 0 for a new record');
  const body = validateBody(input.kind, input.body);
  if (exact && hasInexactInteger(body)) {
    throw badRequest('body must not contain whole numbers below -(2^53 - 1) or above 2^53 - 1: '
      + 'they cannot be kept exactly. Send them as text');
  }
  return { changeId: input.changeId, source: input.source, kind: input.kind, id: input.id, base: input.base, body };
}

/** Private, owner-only data root. Created when absent, never reached via a symlink. */
function prepareRoot(dataRoot) {
  if (typeof dataRoot !== 'string' || dataRoot.trim() === '') {
    throw new Error('--data <directory> is required');
  }
  const root = resolve(dataRoot);
  const created = fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  // mkdir applies the umask, so a freshly created root is tightened explicitly.
  if (created !== undefined) fs.chmodSync(root, 0o700);
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!stat || !stat.isDirectory()) throw new Error(`data root is not a directory: ${root}`);
  if (stat.uid !== process.getuid()) throw new Error(`data root has a foreign owner: ${root}`);
  if ((stat.mode & 0o077) !== 0) throw new Error(`data root must be private, chmod 700 it: ${root}`);
  if (fs.realpathSync.native(root) !== root) {
    throw new Error(`data root must not be reached through a symlink: ${root}`);
  }
  return root;
}

const editors = new WeakMap();
const pairings = new WeakMap();

// One-use rendezvous between the real store and the server's private editor.
// A caller cannot substitute an adapter, obtain the writer or pass a ticket via HTTP.
export async function bindOrdinaryEditor(origin, editorIntent, replicaImport) {
  const original = editors.get(origin);
  if (!original || original.store !== origin.store || original.bridge) throw new Error('Invalid editor');
  const ticket = Object.freeze({});
  pairings.set(ticket, { original, editorIntent, replicaImport });
  try {
    const { attachOrdinaryStore } = await import('../../modules/tasks/store.mjs');
    await attachOrdinaryStore(original.store, ticket);
  } finally { pairings.delete(ticket); }
}

export function acceptOrdinaryStore(store, ticket, bridge) {
  const pending = pairings.get(ticket);
  if (!pending || pending.original.store !== store || pending.original.bridge) throw new Error('Invalid pairing');
  pairings.delete(ticket);
  const { original, editorIntent, replicaImport } = pending;
  Object.assign(original, { bridge, editorIntent, replicaImport });
}

function originStoreId(directory) {
  return createHash('sha256').update(`aigentry.web-api.v1\n${directory}`).digest('hex').slice(0, 32);
}

/**
 * Open the one store this server ever writes: <data root>/store. The storeId is
 * a stable, path-derived label - identical across restarts for one root,
 * different for another - and reveals no path.
 */
export function openDataStore(dataRoot, { existing = false } = {}) {
  const root = existing ? resolve(dataRoot) : prepareRoot(dataRoot);
  if (existing) requireEditor(dataRoot.trim() && directoryIdentity(root));
  const store = openStore(join(root, 'store'), { openMode: existing ? 'existing' : 'create' });
  const storeId = originStoreId(store.dir);
  const editor = { root, store, storeId };
  const rootStat = fs.lstatSync(root, { bigint: true });
  // Ordinary creation writes inside the store. Its private parent only needs owner search.
  const id = directoryIdentity(root, !existing, rootStat);
  const rootId = (rootStat.mode & 0o7777n) === 0o700n ? id : undefined;
  const ordinaryRootId = existing ? undefined : id;
  editors.set(editor, { root, store, storeId, rootId, ordinaryRootId,
    storePin: directoryIdentity(store.dir) });
  return editor;
}

/**
 * Conflict slots already superseded by an applied resolution of the same record,
 * mapped to the changeId of the resolution that closed them. The changeId is
 * kept so that a retry of the very same resolution can be recognised and handed
 * to the store, which answers it idempotently, instead of being refused as a
 * second resolution of an already closed conflict.
 */
function resolvedConflictSlots(snapshot) {
  const bySlot = new Map(snapshot.conflicts.map((entry) => [entry.slot, entry]));
  const resolved = new Map();
  for (const entry of snapshot.history) {
    if (entry.status !== 'applied') continue;
    const match = RESOLVE_MARKER.exec(entry.changeId);
    if (!match) continue;
    const target = bySlot.get(Number(match[1]));
    if (!target || target.slot >= entry.slot) continue;
    if (target.source === entry.source && target.kind === entry.kind && target.id === entry.id) {
      if (!resolved.has(target.slot)) resolved.set(target.slot, entry.changeId);
    }
  }
  return resolved;
}

const publicRecord = (record) => ({
  source: record.source,
  kind: record.kind,
  id: record.id,
  revision: record.revision,
  body: record.body,
});

const publicConflict = (entry) => ({
  slot: entry.slot,
  changeId: entry.changeId,
  source: entry.source,
  id: entry.id,
  kind: entry.kind,
  base: entry.base,
  head: entry.head,
  body: entry.body,
});

/**
 * The shared GET /api/state document. `sessions`, `hosts`, `devices` and
 * `capabilities` are whatever the session bridge actually reports - empty and
 * `sessions: false` when no verified session provider is installed.
 */
export function buildState({ store, storeId }, sessionView) {
  const snapshot = store.snapshot();
  const resolved = resolvedConflictSlots(snapshot);
  return {
    schemaVersion: 1,
    slots: snapshot.slots,
    records: snapshot.records.map(publicRecord),
    conflicts: snapshot.conflicts.filter((entry) => !resolved.has(entry.slot)).map(publicConflict),
    sessions: sessionView.sessions,
    hosts: sessionView.hosts,
    devices: sessionView.devices,
    capabilities: sessionView.capabilities,
    storeId,
  };
}

/**
 * Hand a validated change to the store. A replay of a changeId with different
 * content is the client's conflict to fix (409); a store failure that is not
 * about this request is reported as a server error with the store's own reason,
 * which is the only way the operator learns that the store is corrupt.
 */
function commitChange(store, change, approve, write) {
  let receipt;
  try {
    receipt = write ? write() : approve ? store.applyEditor(change, approve) : store.apply(change);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith('Replay of changeId')) throw conflict(message);
    if (message.startsWith('Task store busy')) throw new HttpError(503, message);
    throw new HttpError(500, `task store refused the change: ${message}`);
  }
  return { receipt, conflict: receipt.status === 'conflict' };
}

/** POST /api/change. */
export function applyChange({ store, editor }, input) {
  const change = validateChange(input);
  if (RESOLVE_MARKER.test(change.changeId)) {
    throw badRequest('changeId must not use the reserved r<slot>. resolution prefix');
  }
  return editor ? editor.save(change) : commitChange(store, change);
}

// wr2 binds both reviewed versions and the selected payload. Sort object keys
// recursively, preserving array order and all extension fields.
function resolutionMaterial(nonce, proposal, head, body) {
  return JSON.stringify(['wr2', nonce, proposal.slot, proposal.source, proposal.kind,
    String(proposal.id), proposal.changeId, proposal.base, proposal.head, proposal.body,
    head.revision, head.body, body], (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value);
}
const guardedResolution = /^wr2\.([0-9a-f-]{36})\.([0-9a-f]{64})$/;

/**
 * POST /api/resolve. The named slot must be an open conflict of this very
 * record; the conflict copy itself is never touched, and the resolution is
 * committed as a normal applied change carrying the resolution marker.
 */
export function applyResolve({ store, editor }, input) {
  if (managedEditors.has(editor)) throw refusedEditor();
  const change = validateChange(input, { extra: ['slot'] });
  if (!Object.hasOwn(input, 'slot')) throw badRequest('slot is required to resolve a conflict');
  if (!isNatural(input.slot) || input.slot < 1) throw badRequest('slot must be a conflict slot number');
  if (RESOLVE_MARKER.test(change.changeId)) {
    throw badRequest('changeId must not use the reserved r<slot>. resolution prefix');
  }
  const marked = `r${input.slot}.${change.changeId}`;
  if (!CHANGE_ID.test(marked)) throw badRequest('changeId is too long to carry a resolution marker');
  const snapshot = store.snapshot();
  const target = snapshot.conflicts.find((entry) => entry.slot === input.slot);
  if (!target) throw conflict(`slot ${input.slot} is not a conflict slot`);
  if (target.source !== change.source || target.kind !== change.kind || String(target.id) !== String(change.id)) {
    // The id is compared as stored; a non-canonical spelling is refused rather
    // than guessed, so a resolution can never land on a different record.
    throw conflict(`slot ${input.slot} belongs to a different record`);
  }
  // Let the store compare the full replay fingerprint even after later edits.
  // This assumes a single writer and a stable root throughout snapshot/apply.
  if (snapshot.history.some(entry => entry.changeId === marked)) {
    return commitChange(store, { ...change, changeId: marked });
  }
  const closedBy = resolvedConflictSlots(snapshot).get(input.slot);
  if (closedBy !== undefined) throw conflict(`slot ${input.slot} is already resolved`);
  const head = snapshot.records.find(row => row.source === target.source &&
    row.kind === target.kind && row.id === target.id);
  const guarded = change.changeId.startsWith('wr2.');
  // Only legacy resolutions can create a missing record at revision zero.
  if (head ? head.revision !== change.base : guarded || change.base !== 0) {
    throw conflict('resolution revision changed');
  }
  if (guarded) {
    const guard = guardedResolution.exec(change.changeId);
    if (!guard) throw badRequest('invalid resolution guard');
    const material = resolutionMaterial(guard[1], target, head, change.body);
    if (createHash('sha256').update(material, 'utf16le').digest('hex') !== guard[2]) {
      throw conflict('reviewed versions changed');
    }
  }
  return commitChange(store, { ...change, changeId: marked });
}

export const __internals = Object.freeze({ resolvedConflictSlots, validateChange, RESOLVE_MARKER });

// The caller owns the lease and pins. This service borrows only an offline
// snapshot and enqueue pair. No HTTP field can construct this capability.
function frozenFields(value, names) {
  if (!value || typeof value !== 'object' || types.isProxy(value) ||
      Object.getPrototypeOf(value) !== Object.prototype || !Object.isFrozen(value) ||
      Reflect.ownKeys(value).length !== names.length) return false;
  return names.every(name => {
    const field = Object.getOwnPropertyDescriptor(value, name);
    return field?.enumerable && Object.hasOwn(field, 'value');
  });
}

const bindingFields = ['user', 'task', 'session', 'attempt', 'purpose', 'originStoreId',
  'deviceId', 'source', 'serverId', 'storeId', 'generation'];

function validGrant(grant, storeId) {
  if (!frozenFields(grant, ['scope', 'device', 'authorize'])) return false;
  const { device } = grant;
  return frozenFields(device, ['snapshot', 'enqueue']) &&
    [device.snapshot, device.enqueue].every(fn => typeof fn === 'function' && !types.isProxy(fn)) &&
    validBinding(grant, storeId, 'offline-pending-only');
}

function validBinding({ scope, authorize }, storeId, purpose) {
  const token = value => typeof value === 'string' && /^[\w][\w.:-]{0,127}$/.test(value);
  const positive = value => Number.isSafeInteger(value) && value > 0;
  return frozenFields(scope, bindingFields) &&
    typeof authorize === 'function' && !types.isProxy(authorize) &&
    !types.isAsyncFunction(authorize) && scope.originStoreId === storeId &&
    scope.purpose === purpose && scope.source === 'current' &&
    positive(scope.attempt) && positive(scope.generation) &&
    ['user', 'task', 'session', 'deviceId', 'serverId', 'storeId'].every(key => token(scope[key]));
}

// Restrict this first slice to short plain-text editor fields. An exact
// content grant is still mandatory even for values passing these checks.
function eligible(change, scope) {
  return change.base === 0 && ordinaryFields(change, scope);
}

function ordinaryFields(change, scope) {
  const { body, kind, id, changeId } = change;
  if (change.source !== scope.source || RESOLVE_MARKER.test(changeId) ||
      validateChange(change, { exact: false }).id !== id) return false;
  const fields = kind === 'task' ? 'note,priority,project,status,title' : 'body,project,tags,title';
  if (Object.keys(body).sort().join(',') !== fields) return false;
  // Only the record kind prefix can overlap sk-. Scan the entire suffix,
  // including any further key prefix, and keep all other fields unchanged.
  const slug = typeof id === 'string' && id.startsWith(kind + '-') ? id.slice(kind.length) : id;
  return [slug, changeId, ...Object.values(body)].every(text =>
    typeof text === 'string' && text.length <= 1024 && /^[\p{L}\p{N} .,_-]*$/u.test(text) &&
    !/(?:secret|password|passwd|passphrase|credential|authorization|bearer|token|api[ ._-]*key|private[ ._-]*key|canary|sk-|gh[pousr]_|github_pat_|AKIA|AIza|xox[baprs]-|[a-z0-9]{24})/i.test(text));
}

// Capture the editor directories before startup yields. The public storeId
// identifies a path and cannot by itself detect replacement at that path.
function directoryIdentity(path, ordinaryRoot = false, stat = fs.lstatSync(path, { bigint: true })) {
  const mode = stat.mode & 0o7777n;
  const eligible = ordinaryRoot ? (mode & 0o177n) === 0o100n : mode === 0o700n;
  if (!stat.isDirectory() || stat.uid !== BigInt(process.getuid()) ||
      !eligible || fs.realpathSync.native(path) !== path) return;
  return [stat.dev, stat.ino, stat.birthtimeNs].join('/');
}

function replicaCreation(side, scope, safeSyncData, fitsJournalBody) {
  return replicaBody(side, scope, safeSyncData, fitsJournalBody, 1);
}

function replicaBody(side, scope, safeSyncData, fitsJournalBody, revision) {
  if (!frozenFields(side, ['key', 'source', 'kind', 'id', 'revision', 'changeId', 'body', 'seq']) ||
      side.revision !== revision || !Number.isSafeInteger(side.seq) || side.seq < 1 ||
      side.source !== scope.source || !KINDS.includes(side.kind) || typeof side.id !== 'string' ||
      side.id.startsWith('#') || side.key !== `current/${side.kind}/s:${side.id}`) return;
  const { source, kind, id, changeId, body } = side;
  const fields = kind === 'task' ? ['title', 'project', 'status', 'priority', 'note']
    : ['title', 'project', 'body', 'tags'];
  if (!frozenFields(body, fields) || !fields.every(field => typeof body[field] === 'string') ||
      !safeSyncData(side, { isProxy: types.isProxy })) return;
  const change = { source, kind, id, changeId, body, base: revision - 1 };
  if (ordinaryFields(change, scope) && fitsJournalBody(body, true, { device: scope.deviceId, ...change })) {
    return change;
  }
}

function requireWindow(ok) {
  if (!ok) throw new Error('Receive unavailable');
}

// The trusted embedding owner binds this exact grant to the original editor,
// keys and Linux lease. It owns durable single use and external exclusion.
export async function receiveApprovedWindow(editor, grant) {
  try {
    if (!frozenFields(grant, ['device', 'scope', 'window', 'owner'])) return false;
    if (!sync) return false;
    return await sync.withFreshPull(grant.device, () => prepareWindow(editor, grant, sync.client));
  } catch {
    throw new Error('Receive unavailable');
  }
}

function prepareWindow(editor, grant, { safeSyncData, fitsJournalBody }) {
  const original = editors.get(editor);
  const { root, store, storeId, rootId, storePin } = original;
  const { scope, window, owner } = grant;
  requireWindow(frozenFields(owner, ['claim', 'live', 'runIfCurrent']) &&
    Object.values(owner).every(fn => typeof fn === 'function' && !types.isProxy(fn) &&
      !types.isAsyncFunction(fn) && !types.isGeneratorFunction(fn)) &&
    validBinding({ scope, authorize: owner.live }, storeId, 'approved-pull-only') &&
    frozenFields(window, ['operationId', 'expiresAt', 'since', 'cursor', 'changes']) &&
    safeSyncData(window, { isProxy: types.isProxy, wire: true }));
  const { changes, operationId, expiresAt } = window;
  requireWindow(typeof operationId === 'string' && /^[\w][\w.:-]{0,127}$/.test(operationId) &&
    Number.isSafeInteger(expiresAt) && window.since === 0 && window.cursor === 4 &&
    Array.isArray(changes) && Object.isFrozen(changes) && changes.length === 2);
  const approved = changes.map((side, index) => {
    const change = replicaCreation(side, scope, safeSyncData, fitsJournalBody);
    requireWindow(change && side.seq === index + 3);
    return change;
  });
  requireWindow(changes[0].key !== changes[1].key && changes[0].changeId !== changes[1].changeId);

  let inside = false, publicationGuard;
  function live() {
    if (!inside) requireWindow(call(owner.live) === true);
    requireWindow(Date.now() < expiresAt && rootId && storePin &&
      ['root', 'store', 'storeId'].every(key =>
        Object.getOwnPropertyDescriptor(editor, key)?.value === original[key]) &&
      directoryIdentity(root) === rootId && directoryIdentity(store.dir) === storePin);
    return true;
  }
  function call(fn, ...args) {
    const result = fn.call(owner, grant, ...args);
    if (types.isPromise(result)) Promise.prototype.catch.call(result, () => {});
    return result;
  }
  function publish(effect, guard) {
    let open = true, calls = 0, done = false;
    try {
      requireWindow(call(owner.runIfCurrent, () => {
        requireWindow(open && ++calls === 1);
        inside = true;
        try {
          guard();
          effect(guard);
          guard();
          done = true;
          return true;
        } finally { inside = false; }
      }) === true && done && calls === 1);
    } finally { open = false; }
    guard();
  }

  function verify(count) {
    live();
    const snapshot = store.snapshot();
    requireWindow(isDeepStrictEqual(fs.readdirSync(root), ['store']));
    requireWindow(snapshot.slots === count && snapshot.checkpoint === null &&
      snapshot.records.length === count && snapshot.history.length === count &&
      !snapshot.conflicts.length && !store.editorIntents().length &&
      fs.readdirSync(store.dir).length === count);
    for (let i = 0; i < count; i++) {
      const { body, base, ...identity } = approved[i];
      const row = snapshot.history[i];
      const head = snapshot.records.find(item => item.slot === i + 1);
      const expected = { ...identity, slot: i + 1, revision: 1, digest: row.digest };
      requireWindow(isDeepStrictEqual(row, { ...expected, status: 'applied', base, head: 0 }) &&
        isDeepStrictEqual(head, { ...expected, body }));
    }
    live();
  }

  const guard = () => publicationGuard?.() === true;
  function apply(side, index, current) {
    verify(index);
    const change = replicaCreation(side, scope, safeSyncData, fitsJournalBody);
    requireWindow(isDeepStrictEqual(change, approved[index]));
    publicationGuard = current;
    try {
      const receipt = store.applyReplica(change, guard);
      const { body, ...identity } = change;
      requireWindow(isDeepStrictEqual(receipt, { ...identity, slot: index + 1, revision: 1,
        head: 0, status: 'applied', durable: true, duplicate: false,
        digest: store.snapshot().history[index].digest }));
    } finally { publicationGuard = undefined; }
  }

  const release = reserveReplicaStore(store.dir, guard);
  try {
    requireWindow(Date.now() < expiresAt && call(owner.claim) === true);
    live();
    return { root, scope, changes, live, verify, publish, apply, release };
  } catch (error) {
    release();
    throw error;
  }
}

// The owner controls transport. This subscription only borrows a verified
// side for the duration of the synchronous callback.
function bridgeBinding(scope, direction, rootId, storePin, devicePin) {
  const purpose = direction === 'push' ? 'offline-pending-only' : 'approved-pull-only';
  return createHash('sha256').update(JSON.stringify(['editor.v2', rootId, storePin, devicePin,
    bindingFields.map(key => key === 'purpose' ? purpose : scope[key])])).digest('hex');
}

function creationSide(entry, seq) {
  const { source, kind, id, body, changeId } = entry;
  return { source, kind, id, body, changeId, key: source + '/' + kind + '/s:' + id, revision: 1, seq };
}

function validReplicaGrant(grant, storeId) {
  return frozenFields(grant, ['scope', 'device', 'authorize']) &&
    validBinding(grant, storeId, 'approved-pull-only') &&
    frozenFields(grant.device, ['snapshot', 'enqueue', 'changes', 'reconnect', 'start', 'stop', 'close']);
}

// Recheck the original directory pins and the live device across async setup.
// Authorization for individual changes remains with the existing callbacks.
export function checkPairedStartup(origin) {
  const pin = editors.get(origin);
  if (!pin?.bridge || pin.store !== origin.store || pin.storeId !== origin.storeId ||
      pin.root !== origin.root || !pin.rootId || !pin.storePin ||
      directoryIdentity(pin.root) !== pin.rootId || directoryIdentity(pin.store.dir) !== pin.storePin) {
    throw new Error('Invalid paired store');
  }
  const { editorIntent, replicaImport } = pin;
  const grant = editorIntent ?? replicaImport;
  const valid = editorIntent !== undefined
    ? replicaImport === undefined && validGrant(editorIntent, pin.storeId)
    : validReplicaGrant(replicaImport, pin.storeId);
  if (!valid || managedCandidate(grant) || types.isGeneratorFunction(grant.authorize) ||
      !sync.matchesOrdinaryDevice(grant.device, grant.scope)) throw new Error('Invalid paired grant');
}

export function prepareReplicaImport(origin, options) {
  const { root, store, storeId } = origin;
  const original = editors.get(origin);
  if (types.isProxy(options)) return;
  const field = Object.getOwnPropertyDescriptor(options, 'replicaImport');
  if (!field || !Object.hasOwn(field, 'value')) return;
  const grant = field.value;
  if (!validReplicaGrant(grant, storeId) || typeof store.applyVerifiedReplica !== 'function') return;
  const { device, scope, authorize } = grant;
  const rootId = directoryIdentity(root);
  const storePin = directoryIdentity(store.dir);
  if (!rootId || !storePin) return;

  return async function subscribe(server) {
    const { subscribeEditorPull, subscribeVerifiedPull } = await import('../../modules/sync/local-device.mjs');
    const observe = original?.replicaImport === grant ? subscribeEditorPull : subscribeVerifiedPull;
    const { safeSyncData, fitsJournalBody } = await import('../../modules/sync/device-client.mjs');
    let active = false;
    function pinned() {
      return directoryIdentity(root) === rootId && directoryIdentity(store.dir) === storePin;
    }
    function current(live) {
      if (!pinned()) throw new Error();
      if (!active || !server.listening) return false;
      const valid = live();
      if (typeof valid !== 'boolean') throw new Error();
      return valid;
    }
    if (original?.replicaImport === grant) checkPairedStartup(origin);
    const unsubscribe = observe(device, scope, (side, live, devicePin, parent) => {
      try {
        // The device separately checks ownership and write health before
        // accounting for a stopped or detached observer.
        if (!current(live)) return true;
        let change;
        try {
          if (parent && !replicaCreation(parent, scope, safeSyncData, fitsJournalBody)) return true;
          change = replicaBody(side, scope, safeSyncData, fitsJournalBody, parent ? 2 : 1);
        } catch (error) {
          if (error instanceof HttpError && error.status === 400) return true;
          throw error;
        }
        if (!change) return true;
        const guard = () => {
          if (!current(live)) return false;
          let allowed;
          try {
            allowed = authorize(scope, side);
            if (types.isPromise(allowed)) Promise.prototype.catch.call(allowed, () => {});
          } catch {
            return false;
          }
          return allowed === true && current(live);
        };
        if (!devicePin) return store.applyVerifiedReplica(change, guard) === true && pinned();
        if (original?.store !== store || original.rootId !== rootId || original.storePin !== storePin ||
            original.storeId !== storeId) return false;
        const binding = bridgeBinding(scope, 'pull', rootId, storePin, devicePin);
        const sender = bridgeBinding(scope, 'push', rootId, storePin, devicePin);
        function proven(previous) {
          return !parent ? !previous : previous?.editorIntent?.direction === 'push' &&
            previous.editorIntent.binding === sender && previous.revision === 1 &&
            isDeepStrictEqual(creationSide(previous, parent.seq), parent);
        }
        const outcome = original.bridge.write(change, {
          prove(operation, slot, previous) {
            if (proven(previous)) return { direction: 'pull', binding, seq: side.seq, parentSeq: parent?.seq ?? 0 };
          },
          matches(entry, slots) {
            const marker = entry.editorIntent;
            return marker?.direction === 'pull' && marker.binding === binding && marker.seq === side.seq &&
              marker.parentSeq === (parent?.seq ?? 0) && (!parent ||
                proven(slots.find(row => row.changeId === parent.changeId)));
          },
          live: () => parent ? guard() : current(live),
        }, guard);
        return (outcome === 'applied' || outcome === 'skipped') && pinned();
      } catch {
        // Operational and uncertain outcomes must leave the batch retryable.
        return false;
      }
    }, () => active && server.listening);
    if (typeof unsubscribe !== 'function') return;
    let stopped = false;
    return {
      activate() { active = !stopped; },
      stop() {
        if (stopped) return;
        stopped = true;
        active = false;
        unsubscribe();
      },
    };
  };
}

const managedEditors = new WeakSet();
const refusedEditor = () => new HttpError(503, 'managed editor unavailable');
function requireEditor(ok) {
  if (!ok) throw refusedEditor();
}

// Classify before any optional-editor fallback. Never invoke grant accessors.
function ownValue(object, key) {
  if (object == null) return;
  requireEditor(!types.isProxy(object));
  const field = Object.getOwnPropertyDescriptor(object, key);
  requireEditor(field ? Object.hasOwn(field, 'value') : !Reflect.has(Object(object), key));
  return field?.value;
}

export function managedCandidate(grant) {
  if (grant == null) return false;
  requireEditor(!types.isProxy(grant));
  if (Reflect.has(Object(grant), 'managed')) return true;
  const device = ownValue(grant, 'device');
  const pair = [ownValue(device, 'snapshot'), ownValue(device, 'enqueue')];
  if (!pair.some(fn => typeof fn === 'function')) return false;
  requireEditor(typeof sync?.isManagedFunction === 'function' && !pair.some(types.isProxy));
  return pair.some(sync.isManagedFunction);
}

// Verify the original offline pair and enrollment before opening the store.
// Return the same absolute root even if an owner callback changes cwd.
export function preflightManagedEditor(dataRoot, grant) {
  requireEditor(typeof dataRoot === 'string' && dataRoot.trim());
  const root = resolve(dataRoot);
  const expected = originStoreId(join(root, 'store'));
  const flagged = Object.hasOwn(grant, 'managed');
  const names = ['scope', 'device', 'authorize'];
  if (flagged) names.push('managed');
  requireEditor(frozenFields(grant, names) &&
    (flagged ? grant.managed === true : !('managed' in grant)) &&
    validBinding(grant, expected, 'offline-pending-only') &&
    frozenFields(grant.device, ['snapshot', 'enqueue']) && !types.isGeneratorFunction(grant.authorize));
  const { device, scope } = grant;
  requireEditor(typeof sync?.matchesManagedEditor === 'function' &&
    sync.matchesManagedEditor(device.snapshot, scope, device.enqueue, undefined) === true);
  return root;
}

function managedService(origin, grant) {
  const pin = editors.get(origin);
  requireEditor(pin?.rootId && pin.storePin);
  preflightManagedEditor(pin.root, grant);
  requireEditor(grant.scope.originStoreId === pin.storeId);
  const { store } = pin;
  const { device, scope, authorize } = grant;
  const binding = bindingFields.map(key => scope[key]);
  const { fitsJournalBody, safeSyncData } = sync.client;
  let ready = false, stopped = false;
  let confirmedRows; // Compared with signed storage on every response.
  let tail = Promise.resolve();

  function pinned() {
    return !stopped && ownValue(origin, 'root') === pin.root && ownValue(origin, 'store') === store &&
      ownValue(origin, 'storeId') === pin.storeId && directoryIdentity(pin.root) === pin.rootId &&
      directoryIdentity(store.dir) === pin.storePin;
  }

  function live(rows) {
    try {
      requireEditor(pinned() && sync.matchesManagedEditor(device.snapshot, scope, device.enqueue, rows) &&
        pinned());
    } catch {
      stopped = true;
      throw refusedEditor();
    }
  }

  function serial(work, validateInput) {
    const result = tail.then(async () => {
      live();
      // Only pure input rejection is recoverable. live() fences itself.
      try {
        validateInput?.();
      } catch {
        throw refusedEditor();
      }
      try {
        return await work();
      } catch {
        stopped = true;
        throw refusedEditor();
      }
    });
    tail = result.catch(() => {});
    return result;
  }

  function approval(change, slot, rows, expected) {
    live(rows);
    requireEditor(eligible(change, scope) && typeof change.id === 'string' && !change.id.startsWith('#'));
    const delivery = Object.freeze({ device: scope.deviceId, ...change, body: Object.freeze(change.body) });
    requireEditor(fitsJournalBody(delivery.body, true, delivery));
    const marker = createHash('sha256').update(JSON.stringify([binding, slot, delivery])).digest('hex');
    requireEditor(expected === undefined || expected === marker);
    const allowed = authorize(scope, delivery);
    if (types.isPromise(allowed)) Promise.prototype.catch.call(allowed, () => {});
    requireEditor(allowed === true);
    live(rows);
    return { marker, delivery };
  }

  // Every row must correspond to a current, authorized creation. Only replay
  // or the caller's new slot may account for a gap in the pending queue.
  function verify(intents, rows, recover, receipt) {
    live(rows);
    const pending = new Map(rows.map(row => [row.delivery.changeId, row]));
    requireEditor(pending.size === rows.length);
    const missing = [];
    let confirmed = !receipt;
    for (const item of intents) {
      const { change, slot, marker, digest } = item;
      const { delivery } = approval(change, slot, rows, marker);
      const row = pending.get(change.changeId);
      if (row) {
        requireEditor(isDeepStrictEqual(row, { status: 'pending', delivery }));
        pending.delete(change.changeId);
      } else {
        requireEditor(recover === true || recover === slot);
        missing.push(delivery);
      }
      if (receipt && receipt.slot === slot) {
        requireEditor(receipt.changeId === change.changeId && receipt.digest === digest &&
          receipt.durable === true && receipt.status === 'applied' && receipt.base === 0);
        confirmed = true;
      }
    }
    live(rows);
    requireEditor(confirmed && pending.size === 0 && isDeepStrictEqual(store.managedIntents(), intents));
    return missing;
  }

  async function readRows() {
    live();
    const doc = await device.snapshot();
    requireEditor(safeSyncData(doc, { isProxy: types.isProxy }) && Array.isArray(doc.edits));
    live(doc.edits);
    return doc.edits;
  }

  async function reconcile(recover, receipt) {
    let rows = await readRows();
    live(rows);
    const intents = store.managedIntents(recover === true);
    const missing = verify(intents, rows, recover, receipt);
    for (const delivery of missing) {
      const authorize = () => verify(intents, rows, recover, receipt).some(row =>
        isDeepStrictEqual(row, delivery));
      requireEditor(await device.enqueue(delivery, { rows, authorize }) === 'pending');
      const next = await readRows();
      requireEditor(isDeepStrictEqual(next, [...rows, { status: 'pending', delivery }]));
      rows = next;
      verify(intents, rows, delivery === missing.at(-1) ? false : recover, receipt);
    }
    confirmedRows = rows;
    return rows;
  }

  live();
  const editor = Object.freeze({
    resume: () => serial(async () => {
      await reconcile(true);
      live(confirmedRows);
      ready = true;
    }),
    save(change) {
      requireEditor(ready && !stopped && safeSyncData(change, { isProxy: types.isProxy }));
      const input = structuredClone(change);
      return serial(async () => {
        const rows = await reconcile(false);
        live(rows);
        const prior = store.managedIntents();
        verify(prior, rows, false);
        const receipt = store.applyManagedEditor(input, (operation, slot) => {
          requireEditor(!rows.some(({ delivery }) => delivery.changeId === operation.changeId ||
            (delivery.kind === operation.kind && delivery.id === operation.id)));
          const { marker } = approval(operation, slot, rows);
          requireEditor(isDeepStrictEqual(prior, store.managedIntents()));
          return marker;
        });
        await reconcile(receipt.duplicate ? false : receipt.slot, receipt);
        verify(store.managedIntents(), confirmedRows, false, receipt);
        return { receipt, conflict: false };
      }, () => requireEditor(eligible(input, scope)));
    },
    active() {
      requireEditor(ready);
      live(confirmedRows);
    },
    check(receipt) {
      try {
        requireEditor(ready);
        live(confirmedRows);
        verify(store.managedIntents(), confirmedRows, false, receipt);
      } catch {
        stopped = true;
        throw refusedEditor();
      }
    },
    stop() {
      stopped = true;
      return tail;
    },
  });
  managedEditors.add(editor);
  return editor;
}

export async function editorService(origin, grant, desktopLive) {
  if (managedCandidate(grant)) {
    try { return managedService(origin, grant); }
    catch { throw refusedEditor(); }
  }
  const { store, storeId } = origin;
  if (!validGrant(grant, storeId)) return;
  const { fitsJournalBody, safeSyncData } = await import('../../modules/sync/device-client.mjs');
  const { matchesOfflineLease, ordinaryLease } = await import('../../modules/sync/local-device.mjs');
  const { scope, device, authorize } = grant;
  const original = editors.get(origin);
  const paired = original?.editorIntent === grant && original.bridge;
  if (desktopLive && !paired) throw refusedEditor();
  const snapshots = new WeakMap();
  function ownerLive() {
    if (desktopLive() !== true || editors.get(origin) !== original ||
        original.bridge !== paired || original.editorIntent !== grant) return false;
    checkPairedStartup(origin);
    return true;
  }
  const liveLease = () => (!desktopLive || (!stopping && ownerLive() && !stopping)) &&
    original?.store === store && original.storeId === storeId &&
    original.storePin && (original.bridge || !original.ordinaryRootId
      ? original.rootId && directoryIdentity(original.root) === original.rootId
      : directoryIdentity(original.root, true) === original.ordinaryRootId) &&
    directoryIdentity(store.dir) === original.storePin && matchesOfflineLease(device.snapshot, scope, device.enqueue);
  const bound = (direction, pin) => bridgeBinding(scope, direction, original.rootId, original.storePin, pin);
  const binding = bindingFields.map(key => scope[key]);
  let stopping = false;
  let tail = Promise.resolve();

  function serial(work) {
    if (stopping) throw new HttpError(503, 'server stopping');
    const result = tail.then(work);
    tail = result.catch(() => {});
    return result;
  }

  async function queue(base, retryId) {
    if ((!paired && base !== 0) || !liveLease()) return;
    const proof = desktopLive && ordinaryLease(device, scope);
    const doc = await device.snapshot();
    if (desktopLive) {
      if (!proof?.live()) return;
      snapshots.set(doc, proof);
    }
    if (!safeSyncData(doc, { isProxy: types.isProxy }) || doc.version !== 1 ||
        doc.deviceId !== scope.deviceId || doc.source !== scope.source ||
        doc.blocked !== false || !Array.isArray(doc.edits)) return;
    // A creation past cursor zero can only confirm its own committed receipt.
    const recovery = desktopLive && base === 0 && doc.since > 0 &&
      doc.edits.some(row => row.status === 'committed' && row.delivery.changeId === retryId);
    if (base === 0 ? doc.since !== 0 && !recovery : !(doc.since > 0)) return;
    const ids = new Set();
    const records = new Set();
    for (const row of doc.edits) {
      const committed = paired && (base === 1 || recovery) && row.status === 'committed';
      if (Object.keys(row).sort().join(',') !== (committed ? 'ack,delivery,status' : 'delivery,status')) return;
      const edit = row.delivery;
      if (Object.keys(edit).sort().join(',') !== 'base,body,changeId,device,id,kind,source' ||
          edit.base !== base || !ordinaryFields({ changeId: edit.changeId, source: edit.source, kind: edit.kind,
            id: edit.id, base: edit.base, body: edit.body }, scope)) return;
      const key = JSON.stringify([edit.kind, edit.id]);
      if ((!committed && row.status !== 'pending') ||
          edit.device !== scope.deviceId || edit.source !== scope.source ||
          ids.has(edit.changeId) || records.has(key)) return;
      ids.add(edit.changeId);
      records.add(key);
    }
    return doc;
  }

  function sameKey(left, right) {
    return left.source === right.source && left.kind === right.kind && left.id === right.id;
  }

  function imported(entry, pin) {
    if (entry?.revision !== 1 || entry.editorIntent?.direction !== 'pull' ||
        entry.editorIntent.binding !== bound('pull', pin)) return;
    const side = creationSide(entry, entry.editorIntent.seq);
    Object.freeze(side.body);
    if (replicaCreation(Object.freeze(side), scope, safeSyncData, fitsJournalBody)) return side;
  }

  function currentEdit(slots, delivery, pin, expected) {
    const group = slots.filter(entry => sameKey(entry, delivery));
    if (group.length !== 2) return;
    const [first, head] = group;
    const marker = head.editorIntent;
    if (head.revision !== 2 || marker?.direction !== 'push' || marker.binding !== bound('push', pin) ||
        head.changeId !== delivery.changeId || !isDeepStrictEqual(head.body, delivery.body) ||
        (expected && marker.seal !== expected.seal)) return;
    return imported(first, pin);
  }

  function approve(change, slot, doc, expected, previous) {
    try {
      if (stopping || !doc || !liveLease() || !ordinaryFields(change, scope) || doc.edits.some(({ delivery }) =>
        delivery.changeId === change.changeId ||
        (delivery.kind === change.kind && delivery.id === change.id))) return;
      const delivery = Object.freeze({ device: scope.deviceId, ...change, body: Object.freeze(change.body) });
      if (!fitsJournalBody(delivery.body, true, delivery)) return;
      const creationDigest = change.base === 0
        ? createHash('sha256').update(JSON.stringify([binding, slot, delivery])).digest('hex') : undefined;
      if (!paired) {
        const marker = creationDigest;
        if (change.base !== 0 || (expected !== undefined && expected !== marker)) return;
        const allowed = authorize(scope, delivery);
        if (types.isPromise(allowed)) Promise.prototype.catch.call(allowed, () => {});
        if (allowed === true && !stopping && liveLease()) return { marker, delivery };
        return;
      }
      if (desktopLive && (!snapshots.get(doc)?.live() ||
          (expected && expected.direction !== 'push'))) return;
      let proof = ordinaryLease(device, scope);
      if (!proof) return;
      const { pin } = proof;
      const marker = { direction: 'push', binding: bound('push', pin), seq: 0, parentSeq: 0 };
      if (change.base === 0) marker.creationDigest = creationDigest;
      if (typeof expected === 'string') {
        if (change.base !== 0 || expected !== marker.creationDigest) return;
      } else if (expected && (expected.direction !== 'push' || expected.binding !== marker.binding ||
          expected.creationDigest !== marker.creationDigest)) return;
      let clear = () => true;
      if (change.base === 1) {
        const slots = original.bridge.read();
        const parent = expected ? currentEdit(slots, delivery, pin, expected) : imported(previous, pin);
        if (!parent) return;
        marker.parentSeq = parent.seq;
        // Only replay of an already marked update may cross a committed sibling.
        if (!expected && doc.edits.some(row => row.status === 'committed')) return;
        const parents = doc.edits.map(row => currentEdit(slots, row.delivery, pin));
        if (parents.some(side => !side)) return;
        proof = ordinaryLease(device, scope, doc, delivery, parent, parents);
        if (!proof) return;
        clear = () => {
          const latest = original.bridge.read();
          if (expected && !currentEdit(latest, delivery, pin, expected)) return false;
          if (!expected && (latest.length + 1 !== slot ||
              latest[previous.number - 1]?.editorIntent?.seal !== previous.editorIntent.seal)) return false;
          return doc.edits.every((row, i) =>
            isDeepStrictEqual(currentEdit(latest, row.delivery, pin), parents[i]));
        };
        if (!clear()) return;
      } else if (change.base !== 0) return;
      const allowed = authorize(scope, delivery);
      if (types.isPromise(allowed)) Promise.prototype.catch.call(allowed, () => {});
      const live = () => !stopping && liveLease() && proof.live() && clear() &&
        (!desktopLive || (snapshots.get(doc)?.live() &&
          (!expected || intact(slot, expected, change, pin))));
      function renew() {
        try {
          const answer = authorize(scope, delivery);
          if (types.isPromise(answer)) Promise.prototype.catch.call(answer, () => {});
          return answer === true && live();
        } catch { return false; }
      }
      if (allowed === true && live()) return { marker, delivery, proof, live, renew };
    } catch {
      // Invalid or unavailable authorization leaves the local save independent.
    }
  }

  async function replay(slot, seal) {
    try {
      // Public digests cannot stand in for directory-bound replay evidence.
      const intents = paired ? paired.intents() : store.editorIntents();
      for (const item of intents) {
        if (stopping) return;
        if (slot !== undefined && item.slot !== slot) continue;
        if (seal && item.marker.seal !== seal) return;
        const doc = await queue(item.change.base);
        if (!doc) continue;
        const approved = approve(item.change, item.slot, doc, item.marker);
        if (!approved) continue;
        const clear = () => {
          const snapshot = store.snapshot();
          const resolved = resolvedConflictSlots(snapshot);
          const { source, kind, id } = approved.delivery;
          return !snapshot.conflicts.some(entry => entry.source === source && entry.kind === kind &&
            entry.id === id && !resolved.has(entry.slot));
        };
        if (!clear()) continue;
        // Repeat after the device's serialized read, including any synchronous
        // ledger change made by the final authorization callback.
        const authorize = () => liveLease() &&
          !!approve(item.change, item.slot, doc, item.marker) && clear();
        const guard = { rows: doc.edits, authorize };
        if (item.change.base === 1) guard.proof = approved.proof;
        if (await device.enqueue(approved.delivery, guard) !== 'pending') return;
        if (slot !== undefined) return true;
      }
    } catch {
      // Publication may be uncertain. Keep the original marker for restart.
    }
  }

  function intact(slot, marker, change, pin, slots = paired.read()) {
    const entry = slots[slot - 1];
    if (change.base === 0 && entry) {
      const { changeId, source, kind, id, base, body } = entry;
      const delivery = { device: scope.deviceId, changeId, source, kind, id, base, body };
      const digest = createHash('sha256').update(JSON.stringify([binding, slot, delivery])).digest('hex');
      if (marker?.creationDigest !== digest) return false;
    }
    return marker?.direction === 'push' && marker.binding === bound('push', pin) &&
      entry?.editorIntent?.seal === marker.seal && entry.changeId === change.changeId &&
      sameKey(entry, change) && entry.base === change.base && isDeepStrictEqual(entry.body, change.body) &&
      !slots.slice(slot).some(other => sameKey(other, change)) &&
      (change.base === 0 || !!currentEdit(slots, change, pin, marker));
  }

  // A revision lease for enqueue deliberately rejects an occupied key. For a
  // receipt, pin the signed device state across the read and the owner callback
  // and require an exact queue row instead of obtaining another append proof.
  function confirmRow(item, doc, committed = false) {
    const { change, slot, marker } = item;
    const proof = snapshots.get(doc);
    if (!proof?.live() || !ordinaryFields(change, scope)) return false;
    const delivery = Object.freeze({ device: scope.deviceId, ...change, body: Object.freeze(change.body) });
    const row = doc.edits.find(row => isDeepStrictEqual(row.delivery, delivery));
    if (!row || !fitsJournalBody(delivery.body, true, delivery)) return false;
    if (committed) {
      const { ack } = row;
      if (row.status !== 'committed' || ack?.changeId !== change.changeId ||
          Object.keys(ack).sort().join(',') !== 'changeId,commit,seq' ||
          typeof ack.commit !== 'string' || !ack.commit || !Number.isSafeInteger(doc.since) ||
          !Number.isSafeInteger(ack.seq) || ack.seq <= marker.parentSeq || ack.seq > doc.since) return false;
    } else if (row.status !== 'pending') return false;
    const valid = () => {
      if (!liveLease() || !proof.live()) return false;
      const slots = paired.read();
      return intact(slot, marker, change, proof.pin, slots) &&
        (change.base === 0 || doc.edits.every(row => currentEdit(slots, row.delivery, proof.pin)));
    };
    if (!valid()) return false;
    const answer = authorize(scope, delivery);
    if (types.isPromise(answer)) Promise.prototype.catch.call(answer, () => {});
    return answer === true && valid();
  }

  async function saveDesktop(change, doc) {
    if (!doc || !liveLease() || !snapshots.get(doc)?.live()) throw refusedEditor();
    let approved, slot, prior, queued;
    const status = paired.write(change, {
      prove(operation, number, previous) {
        if (change.base === 0 && doc.since !== 0) return;
        slot = number;
        approved = operation.id === change.id && approve(operation, number, doc, undefined, previous);
        return approved?.marker;
      },
      matches(saved) {
        // The observed writer already checked fingerprint, head and conflicts.
        slot = saved.number;
        const marker = saved.editorIntent;
        if (saved.id !== change.id || marker?.direction !== 'push') return false;
        prior = { slot, marker, change: { ...change, body: saved.body } };
        queued = doc.edits.find(row => row.delivery.changeId === change.changeId);
        return queued ? confirmRow(prior, doc, queued.status === 'committed')
          : !!approve(prior.change, slot, doc, marker);
      },
      live: () => approved.renew(),
    }, () => approved.renew());
    if (status !== 'applied') throw refusedEditor();
    const row = store.snapshot().history[slot - 1];
    const entry = paired.read()[slot - 1];
    const marker = prior?.marker ?? entry?.editorIntent;
    if (row?.changeId !== change.changeId || row.digest !== entry?.digest ||
        !intact(slot, marker, change, snapshots.get(doc).pin)) throw refusedEditor();
    if (queued?.status === 'committed') {
      if (!confirmRow(prior, doc, true)) throw refusedEditor();
      return { conflict: false, delivery: 'local',
        receipt: Object.freeze({ ...row, durable: true, duplicate: true }) };
    }
    const item = prior ?? { slot, marker, change: { ...change, body: entry.body } };
    let confirmed = false;
    try {
      if (!queued) await replay(slot, marker.seal);
      confirmed = confirmRow(item, await queue(change.base));
    } catch {
      // An interrupted enqueue can leave either device state on disk.
    }
    if (!confirmed && (prior || desktopLive() !== true || origin.store !== store ||
        origin.root !== original.root || directoryIdentity(original.root) !== original.rootId ||
        !intact(slot, marker, change, snapshots.get(doc).pin))) {
      throw refusedEditor();
    }
    return { conflict: false, delivery: confirmed ? 'pending' : 'uncertain',
      receipt: Object.freeze({ ...row, durable: true, duplicate: !!prior }) };
  }

  // Read-only even after stop. The caller must retain the original capability.
  async function inspectDeliveries(candidate) {
    function checkOwner() {
      if (candidate !== grant || !ownerLive()) throw refusedEditor();
    }
    checkOwner();
    await tail;
    checkOwner();
    const proof = ordinaryLease(device, scope);
    if (!proof) throw refusedEditor();
    const doc = await device.snapshot();
    checkOwner();
    if (!proof.live()) throw refusedEditor();
    const slots = paired.read();
    const results = [];
    for (const entry of slots) {
      const marker = entry.editorIntent;
      if (marker?.direction !== 'push' || marker.binding !== bound('push', proof.pin)) continue;
      const { changeId, source, kind, id, base, body } = entry;
      const delivery = { device: scope.deviceId, changeId, source, kind, id, base, body };
      if (!ordinaryFields({ changeId, source, kind, id, base, body }, scope)) continue;
      const row = doc.edits.find(r => r.delivery.changeId === changeId || sameKey(r.delivery, delivery));
      const exact = row && isDeepStrictEqual(row.delivery, delivery);
      if (exact && row.status === 'committed') continue;
      let state = 'uncertain';
      if (!doc.blocked && intact(entry.number, marker, delivery, proof.pin, slots)) {
        if (!row) state = 'local';
        else if (exact && row.status === 'pending') state = 'pending';
      }
      results.push({ changeId, delivery: state });
    }
    return results;
  }

  return {
    ...(desktopLive ? { inspectDeliveries } : {}),
    resume: () => serial(() => replay()),
    save: change => serial(async () => {
      let doc, approved;
      if (change.base <= 1) {
        try { doc = await queue(change.base, desktopLive && change.changeId); } catch { /* Local-only save. */ }
      }
      if (desktopLive) return saveDesktop(change, doc);
      const legacy = !paired && ((operation, slot) =>
        operation.id === change.id ? approve(operation, slot, doc)?.marker : undefined);
      const result = commitChange(store, change, legacy, paired && doc && (() => paired.write(change, {
        prove(operation, slot, previous) {
          approved = operation.id === change.id && approve(operation, slot, doc, undefined, previous);
          return approved?.marker;
        },
        live: () => approved.live() && (change.base === 0 || approved.renew()),
      })));
      if (!result.conflict && result.receipt.base <= 1) await replay(result.receipt.slot);
      return result;
    }),
    stop() {
      stopping = true;
      return tail;
    },
  };
}
