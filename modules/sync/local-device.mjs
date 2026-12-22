import { evidence, initialization, receiptName } from './journal-lease.mjs';
import * as fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { KeyObject, createHash, createPublicKey, randomUUID, sign, verify } from 'node:crypto';
import { isDeepStrictEqual, types } from 'node:util';
import { createDeviceClient, safeSyncData } from './device-client.mjs';
import { createPeerClient } from './peer-channel.mjs';

const refused = () => new Error('Local device unavailable');
function check(ok) {
  if (!ok) throw refused();
}

function inspect(value) {
  check(safeSyncData(value, { isProxy: types.isProxy }));
}

const { O_RDONLY, O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK } = fs.constants;
const stat = path => fs.lstatSync(path, { bigint: true });
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
function privateFile(path) {
  const file = stat(path);
  check(file.isFile() && file.nlink === 1n && file.uid === BigInt(process.geteuid()) &&
    (file.mode & 0o7777n) === 0o600n);
  return file;
}

function rootInfo(root) {
  check(O_NOFOLLOW && O_DIRECTORY && root !== '/' && resolve(root) === root &&
    fs.realpathSync.native(root) === root);
  const info = stat(root);
  const uid = BigInt(process.geteuid());
  check(info.isDirectory() && info.uid === uid && (info.mode & 0o7777n) === 0o700n);
  for (let path = dirname(root); ; path = dirname(path)) {
    const parent = stat(path);
    check(parent.isDirectory() && (parent.uid === uid || parent.uid === 0n) &&
      (!(parent.mode & 0o022n) || (parent.mode & 0o1000n)));
    if (path === dirname(path)) return info;
  }
}

// Publish before scanning. A later contender always sees the live owner's
// unique entry. Never unlink a shared lock name based on a stale PID check.
function claim(root, directoryId, initialize) {
  const info = rootInfo(root);
  check(directoryId === String(info.dev) + ':' + String(info.ino));
  const name = '.writer-' + process.pid + '-' + randomUUID();
  const path = join(root, name);
  const dir = fs.openSync(root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  let marker, closed = false;
  function owned() {
    check(!closed && same(info, rootInfo(root)) && same(info, fs.fstatSync(dir, { bigint: true })));
    if (marker !== undefined) {
      const entry = privateFile(path);
      check(entry.size === 0n && same(entry, fs.fstatSync(marker, { bigint: true })));
    }
  }
  function close() {
    if (closed) return;
    try {
      if (marker !== undefined) {
        owned();
        fs.unlinkSync(path);
        fs.fsyncSync(dir);
      }
    } finally {
      closed = true;
      try { if (marker !== undefined) fs.closeSync(marker); }
      finally { fs.closeSync(dir); }
    }
  }
  try {
    owned();
    marker = fs.openSync(path, 'wx', 0o600);
    owned();
    const files = new Set();
    for (const entry of fs.readdirSync(root)) {
      if (entry === name) continue;
      // An unknown writer remains a fence regardless of PID or age.
      check(['state.json', '.next', '.initialized'].includes(entry) ||
        (initialize && entry === receiptName));
      privateFile(join(root, entry));
      files.add(entry);
    }
    owned();
    return { owned, close, files, info, name, flush: () => fs.fsyncSync(dir) };
  } catch {
    close();
    throw refused();
  }
}

function read(path) {
  const entry = privateFile(path);
  const fd = fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    check(same(entry, fs.fstatSync(fd, { bigint: true })));
    const bytes = fs.readFileSync(fd);
    check(BigInt(bytes.length) === entry.size && same(entry, privateFile(path)));
    return bytes;
  } finally { fs.closeSync(fd); }
}

function create(path, data) {
  const fd = fs.openSync(path, 'wx', 0o600);
  try {
    check(same(privateFile(path), fs.fstatSync(fd, { bigint: true })));
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function codec(binding, privateKey) {
  const message = data => Buffer.from('local-device.v1\0' + binding + '\0' + JSON.stringify(data));
  function encode(next) {
    inspect(next);
    const signature = sign(null, message(next), privateKey).toString('base64');
    return Buffer.from(JSON.stringify({ signature, data: next }));
  }

  function decode(bytes) {
    const record = JSON.parse(bytes.toString());
    check(bytes.equals(Buffer.from(JSON.stringify(record))) &&
      typeof record.signature === 'string' && record.signature.length === 88 &&
      Object.keys(record).length === 2);
    const signature = Buffer.from(record.signature, 'base64');
    check(signature.toString('base64') === record.signature &&
      verify(null, message(record.data), createPublicKey(privateKey), signature));
    inspect(record.data);
    return record.data;
  }
  return { encode, decode };
}

// Stable signed order, independent of the supervisor's property order.
const editorFields = ['user', 'task', 'session', 'attempt', 'purpose', 'originStoreId',
  'deviceId', 'source', 'serverId', 'storeId', 'generation'];
const token = value => typeof value === 'string' && /^[\w][\w.:-]{0,127}$/.test(value);

function frozenRecord(value, fields) {
  return value && typeof value === 'object' && !types.isProxy(value) &&
    Object.getPrototypeOf(value) === Object.prototype && Object.isFrozen(value) &&
    Reflect.ownKeys(value).length === fields.length && fields.every(key => {
      const field = Object.getOwnPropertyDescriptor(value, key);
      return field?.enumerable && Object.hasOwn(field, 'value');
    });
}

function editorTuple(scope) {
  check(frozenRecord(scope, editorFields) && scope.purpose === 'offline-pending-only' &&
    scope.source === 'current' && typeof scope.originStoreId === 'string' &&
    /^[0-9a-f]{32}$/.test(scope.originStoreId) &&
    Number.isSafeInteger(scope.attempt) && scope.attempt > 0 &&
    Number.isSafeInteger(scope.generation) && scope.generation > 0 &&
    ['user', 'task', 'session', 'deviceId', 'serverId', 'storeId'].every(key => token(scope[key])));
  return Object.freeze(editorFields.map(key => scope[key]));
}

// Only a pre-provisioned supervisor can supply this capability. It must
// exclude other writers and protect the recovery root across restarts.
function managedStorage(root, directoryId, owner, identity, privateKey, generation,
  initialize, restore, acquire, onFailure, offline) {
  const fields = ['directory', 'directoryId', 'scopeId', 'active'];
  check(owner && typeof owner === 'object' && !types.isProxy(owner));
  let enrollment;
  if (Object.hasOwn(owner, 'editorScope')) {
    fields.push('editorScope');
    check(offline && frozenRecord(owner, fields) && typeof owner.directoryId === 'string');
    const scope = owner.editorScope;
    enrollment = editorTuple(scope);
    const [deviceId, source, serverId, storeId] = identity;
    check(scope.deviceId === deviceId && scope.source === source && scope.serverId === serverId &&
      scope.storeId === storeId && scope.generation === generation);
  } else {
    // An inherited attestation must never select the general device domain.
    for (let proto = Object.getPrototypeOf(owner); proto; proto = Object.getPrototypeOf(proto)) {
      check(!types.isProxy(proto) && !Object.hasOwn(proto, 'editorScope'));
    }
    check(Reflect.ownKeys(owner).length === fields.length &&
      fields.every(k => Object.hasOwn(Object.getOwnPropertyDescriptor(owner, k) ?? {}, 'value')));
  }
  const { directory: vault, directoryId: vaultId, scopeId, active } = owner;
  check(token(scopeId) &&
    typeof active === 'function' && !types.isProxy(active) &&
    !types.isAsyncFunction(active) && !types.isGeneratorFunction(active));
  check(typeof root === 'string' && typeof vault === 'string' && root !== vault &&
    !root.startsWith(vault + '/') && !vault.startsWith(root + '/') && directoryId !== vaultId);
  const publicKey = createPublicKey(privateKey);
  const keyId = digest(publicKey.export({ format: 'der', type: 'spki' }));
  const authority = [vault, vaultId, scopeId, active];
  if (enrollment) authority.push(owner.editorScope);
  let failed = false, checking = false, lease;
  function authorize() {
    check(!failed && !checking);
    checking = true;
    try {
      check(fields.every((k, i) => Object.getOwnPropertyDescriptor(owner, k)?.value ===
        authority[i]) && Reflect.apply(active, owner, []) === true && !failed);
    } finally { checking = false; }
  }
  function pin(path, id) {
    const info = rootInfo(path);
    check(id === String(info.dev) + ':' + String(info.ino));
    return [path, id, String(info.birthtimeNs)];
  }
  authorize();
  const roots = () => [pin(root, directoryId), pin(vault, vaultId)];
  const original = roots();
  // Keep general v2 evidence separate. Never retry a different domain on restore.
  const binding = digest(JSON.stringify(enrollment
    ? ['managed-editor.v1', original, scopeId, identity, generation, keyId, enrollment]
    : ['managed-device.v2', original, scopeId, identity, generation, keyId]));
  const { encode, decode } = codec(binding, privateKey);
  const flag = join(root, '.initialized');
  const path = join(root, 'state.json');
  const temp = join(root, '.next');
  const head = join(vault, 'head');
  const pending = join(vault, '.pending');
  const fence = join(vault, '.publishing');
  const entry = n => join(vault, 'entry-' + n);
  function guard() {
    authorize();
    check(isDeepStrictEqual(original, roots()));
    lease?.owned();
  }
  function flushVault() {
    guard();
    const fd = fs.openSync(vault, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    try {
      check(same(rootInfo(vault), fs.fstatSync(fd, { bigint: true })));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  }
  function deviceMatches(bytes, staged) {
    guard();
    const names = new Set(fs.readdirSync(root));
    if (lease) check(names.delete(lease.name));
    if (bytes || staged) check(names.delete('.initialized') && read(flag).equals(Buffer.from(binding)));
    if (bytes) check(names.delete('state.json') && read(path).equals(bytes));
    if (staged) check(names.delete('.next') && read(temp).equals(staged));
    check(!names.size);
  }

  // Each immutable entry contains a signed chain link and the exact device
  // envelope. Only the separately published head commits the prepared link.
  const linkMessage = link => Buffer.from('managed-history.v1\0' + binding + '\0' + JSON.stringify(link));
  const header = (link, signature) => Buffer.from(JSON.stringify([link, signature]) + '\n');
  let count = 0, tip = null, latest, lastEntry, data;
  // Pin verified immutable entries for this lease. Recheck metadata in
  // linear time without hashing the whole growing payload history per save.
  const stamps = [];
  function stamp(i) {
    const { dev, ino, size, ctimeNs, mtimeNs } = privateFile(entry(i));
    return [dev, ino, size, ctimeNs, mtimeNs].join(':');
  }
  const previous = () => tip ? digest(tip) : null;
  function committed(prepared, stagedHead, outstanding) {
    guard();
    const names = new Set(fs.readdirSync(vault));
    if (count) {
      check(names.delete('head') && read(head).equals(tip));
      check(read(entry(count)).equals(lastEntry));
    }
    for (let i = 1; i <= count; i++) {
      check(names.delete('entry-' + i) && stamp(i) === stamps[i]);
    }
    if (prepared) check(names.delete('entry-' + (count + 1)) &&
      read(entry(count + 1)).equals(prepared));
    if (stagedHead) check(names.delete('.pending') && read(pending).equals(stagedHead));
    if (outstanding) check(names.delete('.publishing') &&
      same(outstanding, privateFile(fence)) && read(fence).equals(stagedHead ?? tip));
    check(!names.size);
  }
  function recoverHistory(candidate) {
    const names = fs.readdirSync(vault);
    check(!names.includes('.publishing'));
    const size = names.length - 1;
    check(size >= 1);
    const known = new Set();
    let found = false;
    for (let i = 1; i <= size; i++) {
      guard();
      stamps[i] = stamp(i);
      const bytes = read(entry(i));
      const split = bytes.indexOf(10);
      check(split > 0);
      const line = bytes.subarray(0, split + 1);
      const [link, signature] = JSON.parse(line.toString());
      const payload = bytes.subarray(split + 1);
      const hash = digest(payload);
      check(Array.isArray(link) && link.length === 4 && link[0] === i &&
        link[1] === previous() && link[2] === hash &&
        (link[3] === null || (known.has(link[3]) && latest?.equals(payload))) &&
        typeof signature === 'string' && line.equals(header(link, signature)));
      const raw = Buffer.from(signature, 'base64');
      check(raw.toString('base64') === signature && verify(null, linkMessage(link), publicKey, raw));
      known.add(hash);
      if (candidate.equals(payload)) found = true;
      tip = line;
      latest = payload;
      lastEntry = bytes;
      count = i;
    }
    committed();
    check(found && (restore || latest.equals(candidate)));
    decode(candidate);
    data = decode(latest);
  }

  let transaction;
  function current() {
    try {
      deviceMatches(latest, transaction?.staged);
      committed(transaction?.prepared);
      return data;
    } catch {
      failed = true;
      throw onFailure(!!transaction);
    }
  }
  function publish(bytes, next, prior, beforeRename) {
    let preparedWrite = false;
    try {
      check(!transaction);
      deviceMatches(prior);
      committed();
      // A repair references the displaced envelope retained in the chain.
      const link = [count + 1, previous(), digest(bytes), restore ? digest(prior) : null];
      const line = header(link, sign(null, linkMessage(link), privateKey).toString('base64'));
      const prepared = Buffer.concat([line, bytes]);
      transaction = { prepared };
      guard();
      preparedWrite = true;
      create(entry(count + 1), prepared);
      flushVault();
      committed(prepared);
      deviceMatches(prior);
      if (!prior) {
        create(flag, binding);
        guard();
      }
      create(temp, bytes);
      transaction.staged = bytes;
      lease.flush();
      deviceMatches(prior, bytes);
      beforeRename?.();
      committed(prepared);
      deviceMatches(prior, bytes);
      fs.renameSync(temp, path);
      lease.flush();
      deviceMatches(bytes);
      committed(prepared);
      create(pending, line);
      // The extra entry already blocks recovery until head advances. Persist
      // a separate fence before rename consumes the pending name.
      create(fence, line);
      const outstanding = privateFile(fence);
      flushVault();
      deviceMatches(bytes);
      committed(prepared, line, outstanding);
      fs.renameSync(pending, head);
      flushVault();
      count++;
      stamps[count] = stamp(count);
      tip = line;
      lastEntry = prepared;
      latest = bytes;
      // Head is durable now. Only clear our verified fence on the success
      // path. If cleanup sync fails, a surviving fence still blocks recovery,
      // and its absence exposes only the already durable commit.
      deviceMatches(bytes);
      committed(undefined, undefined, outstanding);
      fs.unlinkSync(fence);
      flushVault();
      transaction = undefined;
      data = next;
      current();
    } catch {
      failed = true;
      throw onFailure(preparedWrite);
    }
  }

  // Refuse stale/unknown evidence before even publishing a writer marker.
  guard();
  const candidate = initialize ? undefined : read(path);
  deviceMatches(candidate);
  if (initialize) committed();
  else recoverHistory(candidate);
  guard();
  if (restore && latest.equals(candidate)) {
    deviceMatches(candidate);
    return true;
  }
  lease = acquire();
  deviceMatches(candidate);
  committed();
  if (restore) {
    publish(latest, data, candidate);
    return true;
  }
  function save(next, initial, beforeRename) {
    publish(encode(next), next, latest, beforeRename);
  }
  if (initialize) save({ doc: null, sides: [] });
  current();
  return { current, save, enrollment };
}

function storage(root, lease, identity, privateKey, initialize, onFailure, generation) {
  const path = join(root, 'state.json');
  const temp = join(root, '.next');
  const flag = join(root, '.initialized');
  const binding = digest(JSON.stringify([identity, String(lease.info.dev), String(lease.info.ino)]));
  const { encode, decode } = codec(binding, privateKey);
  let data, expected, failed = false;

  function current() {
    check(!failed);
    lease.owned();
    check(read(flag).equals(Buffer.from(binding)) && digest(read(path)) === expected);
    return data;
  }

  function save(next, initial, beforeRename) {
    const bytes = encode(next);
    if (expected !== undefined) current();
    lease.owned();
    failed = !beforeRename;
    let published = false;
    try {
      if (!initial?.staged) create(temp, bytes);
      if (initial) {
        initial.validate(true);
        check(!fs.lstatSync(path, { throwIfNoEntry: false }));
      }
      lease.owned();
      if (beforeRename) {
        check(read(temp).equals(bytes));
        beforeRename();
        failed = true;
      }
      fs.renameSync(temp, path);
      published = true;
      lease.flush();
      expected = digest(bytes);
      data = next;
      failed = false;
      current();
    } catch (error) {
      if (!published && error.code === 'EIO') initial?.interrupted(true);
      failed = true;
      // A signed replacement may already be visible. Never roll it back.
      throw onFailure(published);
    }
  }

  if (!initialize) {
    check(lease.files.has('state.json') && lease.files.has('.initialized'));
    const bytes = read(path);
    data = decode(bytes);
    expected = digest(bytes);
    current();
    // A crash before rename leaves the previous signed snapshot authoritative.
    if (lease.files.has('.next')) fs.unlinkSync(temp);
  } else {
    const empty = { doc: null, sides: [] };
    const retry = lease.files.has(receiptName);
    const staged = lease.files.has('.next');
    check(retry || lease.files.size === 0);
    const transaction = initialization(root, lease.owned, privateKey, ['local', identity, generation]);
    function validate(withTemp) {
      lease.owned();
      const names = new Set(fs.readdirSync(root));
      for (const name of [lease.name, '.initialized', ...(retry ? [receiptName] : []),
        ...(withTemp ? ['.next'] : [])]) check(names.delete(name));
      check(!names.size && privateFile(flag).size === 64n && read(flag).equals(Buffer.from(binding)));
      if (withTemp) {
        const bytes = encode(empty);
        check(privateFile(temp).size === BigInt(bytes.length) && read(temp).equals(bytes));
      }
      return [evidence(flag), withTemp ? evidence(temp) : null];
    }
    function interrupted(withTemp) {
      const prefix = validate(withTemp);
      if (retry && staged === withTemp) return;
      finish?.();
      transaction.record(prefix);
    }
    let finish;
    if (retry) {
      finish = transaction.resume(validate(staged));
      // The first sync of the binding may itself have failed.
      for (const file of staged ? [flag, temp] : [flag]) {
        const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
        try {
          check(same(privateFile(file), fs.fstatSync(fd, { bigint: true })));
          fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
      }
      transaction.flush();
    } else {
      try { create(flag, binding); }
      catch (error) {
        if (error.code === 'EIO') interrupted(false);
        throw error;
      }
    }
    save(empty, { staged, validate, interrupted });
    finish?.();
  }
  return { current, save };
}

const optionNames = new Set(['directory', 'directoryId', 'initialize', 'deviceId', 'source',
  'serverId', 'storeId', 'generation', 'privateKey', 'serverKey', 'exchange', 'intervalMs']);

// Only this module can register the original snapshot function. Keep lease
// identity and liveness out of both the device document and its public API.
const offlineLeases = new WeakMap();
const revisionGuards = new WeakMap();

// Compare a proposed predecessor without exporting the offline side history.
export function ordinaryLease(device, scope, doc, edit, parent, parents) {
  const lease = offlineLeases.get(device.snapshot);
  if (lease?.enqueue !== device.enqueue) return;
  return lease?.prove?.(scope, doc, edit, parent, parents);
}
// Recognition survives close, revocation, and registration of connected devices.
// Only an intact offline pair can additionally prove current signed state.
const managedFunctions = new WeakSet();
export const isManagedFunction = fn => managedFunctions.has(fn);

export function matchesManagedEditor(snapshot, scope, enqueue, rows) {
  try {
    const lease = offlineLeases.get(snapshot);
    return lease?.enqueue === enqueue && lease?.editor?.(scope, rows) === true;
  } catch {
    return false;
  }
}

export function matchesOfflineLease(snapshot, scope, writer) {
  try {
    const entry = offlineLeases.get(snapshot);
    return !!entry && (arguments.length === 2 || entry.enqueue === writer) && entry.live(scope);
  } catch {
    return false;
  }
}

// Only connected handles created here can supply authenticated pulls. Neither
// the public snapshot nor an independent createDeviceClient can publish one.
const connected = new WeakMap();
const ordinaryDevices = new WeakMap();

// Startup needs a non-consuming check, including stop and blocked state.
// Offline grants borrow a pair of functions. Pulls require the exact handle.
export function matchesOrdinaryDevice(device, scope) {
  const offline = scope.purpose === 'offline-pending-only';
  if (offline && !matchesOfflineLease(device.snapshot, scope, device.enqueue)) return false;
  return ordinaryDevices.get(offline ? device.snapshot : device)?.(scope) === true;
}

const unused = new WeakMap();

// Reserve synchronously before any owner callback or async handoff.
export async function withFreshPull(device, prepare) {
  const reserve = unused.get(device);
  if (!reserve) return false;
  unused.delete(device);
  let plan;
  try {
    const run = reserve();
    plan = prepare();
    return await run(plan);
  } catch {
    return false;
  } finally {
    try { device.close(); }
    finally { plan?.release(); }
  }
}
const scopeFields = ['deviceId', 'source', 'serverId', 'storeId', 'generation',
  'user', 'task', 'session', 'attempt', 'originStoreId', 'purpose'];

export function subscribeVerifiedPull(device, scope, onSide) {
  return subscribePull(device, scope, onSide, false);
}

export function subscribeEditorPull(device, scope, onSide, ready = () => true) {
  return subscribePull(device, scope, onSide, true, ready);
}

function subscribePull(device, scope, onSide, ordinary, ready) {
  try {
    const subscribe = connected.get(device);
    check(subscribe && typeof onSide === 'function' && !types.isProxy(onSide) &&
      !types.isAsyncFunction(onSide) && !types.isGeneratorFunction(onSide));
    inspect(scope);
    check(scope && Object.getPrototypeOf(scope) === Object.prototype && Object.isFrozen(scope) &&
      Object.keys(scope).length === scopeFields.length && scopeFields.every(k => Object.hasOwn(scope, k)) &&
      scope.purpose === 'approved-pull-only' && scope.source === 'current' &&
      [scope.attempt, scope.generation].every(n => Number.isSafeInteger(n) && n > 0) &&
      typeof scope.originStoreId === 'string' && /^[a-f0-9]{32}$/.test(scope.originStoreId) &&
      ['user', 'task', 'session', 'deviceId', 'serverId', 'storeId'].every(k =>
        typeof scope[k] === 'string' && /^[\w][\w.:-]{0,127}$/.test(scope[k])));
    return subscribe(scope, onSide, ordinary, ready);
  } catch { throw refused(); }
}

function freezeTree(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezeTree(child);
    Object.freeze(value);
  }
  return value;
}

// Both histories are ordered. Every row above the durable cursor must be
// the exact prefix of the fresh pull, including any retained conflict fields.
function matchedSuffix(sides, since, changes) {
  let start = sides.length;
  while (start && sides[start - 1].seq > since) start--;
  const count = sides.length - start;
  check(count <= changes.length);
  for (let i = 0; i < count; i++) {
    check(isDeepStrictEqual(sides[start + i], changes[i]));
  }
  return count;
}

function cleanSide({ doc, sides }, side, since, cursor) {
  if (!doc || doc.blocked !== false || doc.since !== since ||
      side.seq <= since || side.seq > cursor) return false;
  // Include retained history from earlier pulls, even if this response has
  // only a head. Local deliveries also fence echoes and changeId collisions.
  if (doc.edits.some(({ delivery }) => delivery.changeId === side.changeId ||
      (delivery.kind === side.kind && delivery.id === side.id))) return false;
  const group = sides.filter(row => row.key === side.key || row.changeId === side.changeId ||
    row.seq === side.seq);
  return group.length === 1 && isDeepStrictEqual(group[0], side);
}

function predecessor({ doc, sides }, side, since, cursor) {
  if (!doc || doc.blocked !== false || doc.since !== since || side.seq <= since || side.seq > cursor) return;
  const group = sides.filter(row => row.key === side.key);
  const [parent, next] = group;
  if (group.length !== 2 || parent.revision !== 1 || parent.seq > since ||
      !isDeepStrictEqual(next, side) || parent.changeId === side.changeId ||
      isDeepStrictEqual(parent.body, side.body) || sides.some(row => row !== parent && row !== next &&
        [parent, next].some(item => row.seq === item.seq || row.changeId === item.changeId))) return;
  const rows = doc.edits.filter(({ delivery, ack }) => delivery.changeId === side.changeId ||
    delivery.changeId === parent.changeId || (delivery.kind === side.kind && delivery.id === side.id) ||
    ack?.seq === parent.seq || ack?.seq === side.seq);
  if (rows.length !== 1) return;
  const { source, kind, id, body, changeId, seq } = parent;
  const { status, ack, delivery } = rows[0];
  if (status !== 'committed' || ack?.changeId !== changeId || ack.seq !== seq ||
      typeof ack.commit !== 'string' || !ack.commit ||
      !isDeepStrictEqual(delivery, { device: doc.deviceId, source, kind, id, body, changeId, base: 0 })) return;
  return parent;
}

export function openLocalDevice(options, fence = undefined) {
  return openDevice(options, undefined, fence);
}

export function openManagedLocalDevice(options, owner) {
  return openDevice(options, { owner, restore: false });
}

export function restoreManagedLocalDevice(options, owner) {
  return openDevice(options, { owner, restore: true });
}

function openDevice(options, managed, fence) {
  let lease, client, publicationError;
  let closed = false, writeFailed = false;
  function onFailure(published) {
    writeFailed = true;
    // Cancel timer-driven wakes too. They bypass the public start wrapper.
    client?.stop();
    if (!published) return refused();
    publicationError = Object.assign(refused(), { code: 'LOCAL_PUBLICATION_UNCERTAIN' });
    return publicationError;
  }
  try {
    check(options && typeof options === 'object' && !types.isProxy(options) &&
      [Object.prototype, null].includes(Object.getPrototypeOf(options)) &&
      Reflect.ownKeys(options).every(name => optionNames.has(name) &&
        Object.hasOwn(Object.getOwnPropertyDescriptor(options, name), 'value')));
    check(Object.hasOwn(options, 'directoryId'));
    const initialize = Object.hasOwn(options, 'initialize') ? options.initialize : false;
    check(typeof initialize === 'boolean');
    const { directory, directoryId, deviceId, source = 'current', serverId, storeId, generation,
      privateKey, serverKey, exchange, intervalMs } = options;
    check(exchange === undefined || typeof exchange === 'function');
    if (fence !== undefined) {
      check(!managed && !initialize && exchange && typeof fence === 'function');
    }
    // Bind the verifier to the very same SPKI bytes used by signed storage.
    check(serverKey instanceof KeyObject && !types.isProxy(serverKey) && serverKey.type === 'public');
    const spki = serverKey.export({ format: 'der', type: 'spki' });
    const pinned = createPublicKey({ key: spki, format: 'der', type: 'spki' });
    check(pinned.equals(serverKey));
    const peer = createPeerClient({ deviceId, serverId, storeId, generation, privateKey, serverKey: pinned,
      exchange: exchange ?? (() => { throw refused(); }) });
    check(source === 'current' || source === 'legacy');
    inspect([deviceId, serverId, storeId, generation]);
    const pin = digest(pinned.export({ format: 'der', type: 'spki' }));
    const identity = [deviceId, source, serverId, storeId, pin];
    const acquire = () => (lease = claim(directory, directoryId, initialize));
    if (managed) {
      check(!(managed.restore && initialize));
      check(intervalMs === undefined || (Number.isSafeInteger(intervalMs) &&
        intervalMs > 0 && intervalMs <= 2147483647));
    }
    const store = managed
      ? managedStorage(directory, directoryId, managed.owner, identity, privateKey, generation,
        initialize, managed.restore, acquire, onFailure, exchange === undefined)
      : storage(directory, acquire(), identity, privateKey, initialize, onFailure, generation);
    if (managed?.restore) {
      lease?.close();
      return true;
    }
    const { current } = store;
    // Optional synchronous veto for a connected pass. Only authenticated
    // responses reach the predicate. Recheck authority at atomic publication.
    function allowed(...args) {
      const answer = fence(...args);
      if (types.isPromise(answer)) Promise.prototype.catch.call(answer, () => {});
      check(answer === true);
    }
    const save = fence === undefined ? store.save : (next, initial, guard) => {
      const verify = () => {
        guard?.();
        allowed();
      };
      verify();
      store.save(next, initial, verify);
      verify();
    };

    let pinDigest;
    function ordinaryPin() {
      return pinDigest ??= digest(JSON.stringify(['ordinary.v2', identity, generation,
        directory, directoryId, String(lease.info.birthtimeNs),
        digest(createPublicKey(privateKey).export({ format: 'der', type: 'spki' }))]));
    }
    let observer, strict, pendingGuard;
    let stopped = false;
    // Detaching an editor must not silently switch its next pull to base
    // consumption. A stopped editor needs a freshly opened device.
    let editorPull = false;
    const editorUnavailable = () => editorPull && (stopped || !observer);
    // Neither an escaped callback nor a second invocation can repeat a save.
    function publishStrict(effect, active) {
      let open = true, used = false, done = false;
      const guard = () => {
        check(open && active() && strict.current());
        return true;
      };
      try {
        guard();
        strict.plan.publish(() => {
          check(!used && guard());
          used = true;
          effect(guard);
          done = true;
        }, guard);
        check(done && guard());
      } finally { open = false; }
    }

    function strictCommit(doc, result, active) {
      const { plan, initial } = strict;
      const { changes, cursor } = result;
      check(current() === initial && isDeepStrictEqual(result, {
        status: 'ok', deviceId, changes: plan.changes, cursor: 4,
      }));
      check(matchedSuffix(initial.sides, doc.since, changes) === 0);
      const staged = { doc, sides: freezeTree(changes) };
      inspect(staged);
      check(changes.every(side => cleanSide(staged, side, 0, cursor)));
      plan.verify(0);

      const publish = effect => publishStrict(effect, active);
      publish(guard => save(staged, undefined, guard));
      for (const [index, side] of changes.entries()) {
        publish(guard => plan.apply(side, index, guard));
        plan.verify(index + 1);
      }
      const complete = { ...staged, doc: { ...doc, since: cursor } };
      publish(guard => {
        plan.verify(2);
        save(complete, undefined, guard);
      });
      check(current() === complete);
      strict.complete = complete;
      return true;
    }
    const appending = new Set();
    function beginPull(since) {
      // Timer wakes bypass the public methods.
      check(!editorUnavailable());
      const target = observer;
      if (!target) {
        if (!(current().sides.at(-1)?.seq > since)) return;
        return { validate(changes) { matchedSuffix(current().sides, since, changes); } };
      }
      // Each ordinary registration must activate independently, even on a running device.
      if (target.ordinary) check(target.ready());
      let used = false;
      return { commit(doc, result, active) {
        check(!used && active() && !closed && !writeFailed);
        // Ownership may change during transport. Once staged, keep the
        // existing accounting rules for a stop inside the callback.
        if (target.ordinary) check(target.ready() && !stopped && observer === target);
        used = true;
        if (strict) {
          check(target === strict && since === 0 && strict.current());
          return strictCommit(doc, result, active);
        }
        const saved = current();
        check(saved.doc === null ? since === 0 : isDeepStrictEqual(saved.doc, doc));
        const { changes, cursor } = result;
        const matched = matchedSuffix(saved.sides, since, changes);
        if (cursor === since) return true;

        // Keep S durable until every fresh candidate is accounted for. Never
        // deliver a cached object, even when its signed contents match.
        const staged = { doc, sides: saved.sides.concat(structuredClone(changes.slice(matched))) };
        save(staged);
        let invalid = false;
        function intact() {
          try {
            if (!invalid && !closed && !writeFailed && current() === staged) return true;
          } catch { /* latch a failed lease or signed-state check */ }
          invalid = true;
          return false;
        }
        if (Object.keys(result).length === 4 &&
            ['status', 'deviceId', 'cursor', 'changes'].every(k => Object.hasOwn(result, k))) {
          for (const side of changes) {
            if (observer !== target || !active()) break;
            const returning = target.ordinary && side.revision === 2;
            if ((!returning && side.revision !== 1) || Object.keys(side).length !== 8 ||
                !['key', 'source', 'kind', 'id', 'changeId', 'body', 'seq', 'revision']
                  .every(k => Object.hasOwn(side, k))) continue;
            const parent = returning && predecessor(staged, side, since, cursor);
            if (returning && !parent) continue;
            let open = true;
            function live() {
              if (!open || (target.ordinary && stopped) || observer !== target || !active() || !intact()) return false;
              for (const edit of appending) {
                if (edit.changeId === side.changeId || edit.changeId === parent?.changeId ||
                    (edit.kind === side.kind && edit.id === side.id)) return false;
              }
              return returning ? predecessor(staged, side, since, cursor) === parent :
                cleanSide(staged, side, since, cursor);
            }
            try {
              freezeTree(side);
              if (live()) {
                const outcome = target(side, live, parent ? freezeTree(structuredClone(parent)) : undefined);
                if (types.isPromise(outcome)) Promise.prototype.catch.call(outcome, () => {});
                check(outcome === true);
              }
              check(!invalid);
            } finally { open = false; }
          }
        }
        // Stop or unsubscribe fences further publication. Only the still-open
        // owner may finish accounting for this already staged response.
        check(intact());
        save({ ...staged, doc: { ...doc, since: cursor } });
        return true;
      } };
    }

    // Only the device client's validated status transition can promote a
    // transient authenticated ACK to a durable receipt.
    let receipt;
    client = createDeviceClient({
      deviceId, source, intervalMs,
      sign: bytes => sign(null, bytes, privateKey).toString('base64'),
      async transport(request, active, pass) {
        if (strict) {
          check(!strict.sent && request.op === 'pull' && request.query.device === deviceId &&
            request.query.since === 0 && strict.current());
          strict.sent = true;
        }
        const response = await peer(request, () => {
          if (strict) {
            check(active() && strict.current());
            strict.plan.verify(0);
            return active() && strict.current();
          }
          if (!active()) return false;
          current();
          return true;
        }, pass);
        if (strict) check(active() && strict.current());
        else if (pass) check(active());
        receipt = undefined;
        inspect(response);
        if (fence !== undefined) {
          check(active());
          allowed(freezeTree(request), freezeTree(response));
          check(active());
        }
        if (request.op === 'push' && response?.ack &&
            response.ack.changeId === request.delivery.changeId) {
          const { changeId, seq, commit } = response.ack;
          receipt = { changeId, seq, commit };
        }
        return response;
      },
      state: {
        read: () => current().doc,
        write(doc) {
          const saved = current();
          if (strict) {
            // Only an authenticated quarantine may bypass the normal batch.
            check(doc.blocked === true && strict.current());
            publishStrict(guard => save({ ...saved, doc }, undefined, guard), () => !stopped);
            return;
          }
          if (receipt) {
            const row = doc.edits.find(item => item.delivery.changeId === receipt.changeId);
            if (row && !row.ack && ['committed', 'unchanged', 'conflict'].includes(row.status)) {
              row.ack = receipt;
              receipt = undefined;
            }
          }
          const guard = pendingGuard;
          pendingGuard = undefined;
          guard?.();
          save({ ...saved, doc }, undefined, guard);
        },
      },
      consume(side) {
        const saved = current();
        const last = saved.sides.at(-1);
        // A crash can separate consume from the subsequent cursor write.
        if (last && last.seq >= side.seq) {
          const prior = saved.sides.find(row => row.seq === side.seq);
          check(isDeepStrictEqual(prior, side));
          return;
        }
        save({ ...saved, sides: [...saved.sides, side] });
      },
    }, beginPull, () => !strict && exchange !== undefined);

    const safe = fn => async (...args) => {
      try {
        const result = await fn(...args);
        if (managed) current();
        return result;
      } catch (error) {
        if (publicationError && error === publicationError) throw publicationError;
        throw refused();
      }
    };
    // stop() can turn a failed save into a stopped flight.
    const outcome = status => {
      if (managed && !writeFailed) {
        try { current(); } catch { return 'retry'; }
      }
      return publicationError ? 'uncertain' : writeFailed ? 'retry' : status;
    };
    const snapshot = safe(client.snapshot);
    const enqueue = safe((edit, guard) => {
      check(!strict);
      unused.delete(handle);
      inspect(edit);
      if (exchange !== undefined) {
        // Cover synchronous enqueue during authorization, before state.write.
        const pending = { kind: edit.kind, id: edit.id, changeId: edit.changeId };
        appending.add(pending);
        return append(edit, guard).finally(() => appending.delete(pending));
      }
      return append(edit, guard);
    });
    async function append(edit, guard) {
      if (guard === undefined) return client.enqueue(edit);
      const { rows, authorize } = guard;
      const revision = revisionGuards.get(guard.proof);
      if (revision) {
        revisionGuards.delete(guard.proof);
        check(!managed && exchange === undefined && revision.enqueue === enqueue &&
          isDeepStrictEqual(edit, revision.edit));
        return client.enqueue(edit, () => {
          const recheck = () => check(revision.live() && authorize() === true && revision.live());
          recheck();
          pendingGuard = recheck;
          queueMicrotask(() => { if (pendingGuard === recheck) pendingGuard = undefined; });
          return true;
        });
      }
      inspect(rows);
      return client.enqueue(edit, () => {
        const { doc } = current();
        if (doc !== null && (doc.blocked !== false || doc.since !== 0)) return false;
        if (!isDeepStrictEqual(doc === null ? [] : doc.edits, rows) || authorize() !== true) return false;
        if (managed && exchange === undefined) {
          // The serialized client invokes state.write in this same turn.
          // Expire the guard even if validation aborts before the write.
          const recheck = () => check(!closed && !stopped && authorize() === true);
          pendingGuard = recheck;
          queueMicrotask(() => { if (pendingGuard === recheck) pendingGuard = undefined; });
        }
        return true;
      });
    }
    if (exchange === undefined) {
      function matches(scope) {
        if (closed || writeFailed || scope.deviceId !== deviceId || scope.source !== source ||
            scope.serverId !== serverId || scope.storeId !== storeId || scope.generation !== generation) return false;
        return true;
      }
      function live(scope) {
        if (!matches(scope)) return false;
        current(); // Revalidate ownership and the persisted signed state.
        return true;
      }
      // Even an empty queue requires the independently enrolled editor.
      function editor(scope, rows) {
        if (!managed || stopped || !store.enrollment ||
            !isDeepStrictEqual(store.enrollment, editorTuple(scope)) || !matches(scope)) return false;
        if (rows !== undefined) {
          check(Array.isArray(rows));
          inspect(rows);
        }
        const { doc, sides } = current();
        const expected = rows === undefined || (doc === null ? rows.length === 0 :
          isDeepStrictEqual(doc, { version: 1, deviceId, source, since: 0, blocked: false, edits: rows }));
        return expected && sides.length === 0 && !closed && !writeFailed && !stopped;
      }
      function prove(scope, doc, edit, parent, parents) {
        if (managed || stopped || !live(scope)) return;
        const saved = current();
        const valid = () => !stopped && live(scope) && current() === saved;
        if (!parent) return { pin: ordinaryPin(), live: valid };
        inspect([doc, edit, parent, parents]);
        if (!Array.isArray(parents) || parents.length !== doc.edits.length) return;
        if (!isDeepStrictEqual(saved.doc, doc) || doc.blocked !== false || parent.revision !== 1 ||
            parent.seq > doc.since || saved.sides.at(-1)?.seq > doc.since ||
            edit.base !== 1 || edit.device !== deviceId || edit.source !== source ||
            edit.kind !== parent.kind || edit.id !== parent.id || edit.changeId === parent.changeId ||
            isDeepStrictEqual(edit.body, parent.body) ||
            doc.edits.some(({ delivery }) => delivery.changeId === parent.changeId ||
              delivery.changeId === edit.changeId || (delivery.kind === edit.kind && delivery.id === edit.id))) return;
        for (const [i, { delivery, status, ack }] of doc.edits.entries()) {
          const prior = parents[i];
          if (delivery.base !== 1 || delivery.device !== deviceId || delivery.source !== source ||
              prior.revision !== 1 || prior.seq > doc.since || prior.kind !== delivery.kind ||
              prior.id !== delivery.id || prior.changeId === delivery.changeId ||
              isDeepStrictEqual(prior.body, delivery.body)) return;
          // A committed sibling is accounted for only after its exact echo
          // and signed receipt agree within the durable pull cursor.
          const group = saved.sides.filter(row => row.key === prior.key || row.seq === prior.seq ||
            row.changeId === prior.changeId || row.changeId === delivery.changeId || row.seq === ack?.seq);
          if (!isDeepStrictEqual(group[0], prior)) return;
          if (status === 'pending') {
            if (ack !== undefined || group.length !== 1) return;
            continue;
          }
          if (status !== 'committed' || group.length !== 2 || ack?.changeId !== delivery.changeId ||
              Object.keys(ack).sort().join(',') !== 'changeId,commit,seq' ||
              !Number.isSafeInteger(ack.seq) || ack.seq <= prior.seq || ack.seq > doc.since ||
              typeof ack.commit !== 'string' || !ack.commit ||
              !isDeepStrictEqual(group[1], { ...prior, revision: 2, seq: ack.seq,
                changeId: delivery.changeId, body: delivery.body })) return;
        }
        const group = saved.sides.filter(row => row.key === parent.key || row.seq === parent.seq ||
          row.changeId === parent.changeId || row.changeId === edit.changeId);
        if (group.length !== 1 || !isDeepStrictEqual(group[0], parent)) return;
        const proof = Object.freeze({ pin: ordinaryPin(), live: valid });
        revisionGuards.set(proof, { enqueue, edit: structuredClone(edit), live: valid });
        return proof;
      }
      offlineLeases.set(snapshot, { enqueue, live, editor, prove });
    }
    if (managed) {
      managedFunctions.add(snapshot);
      managedFunctions.add(enqueue);
    }
    const handle = Object.freeze({
      enqueue,
      snapshot,
      changes: safe(() => structuredClone(current().sides)),
      reconnect() {
        unused.delete(handle);
        if (closed || strict) return Promise.resolve('retry');
        if (writeFailed) return Promise.resolve(outcome('retry'));
        if (editorUnavailable()) return Promise.resolve('stopped');
        return client.reconnect().then(outcome);
      },
      start() {
        unused.delete(handle);
        if (strict) return Promise.resolve('retry');
        if (!closed && publicationError) return Promise.resolve('uncertain');
        if (!closed && !writeFailed && editorUnavailable()) return Promise.resolve('stopped');
        try { current(); return client.start().then(outcome); }
        catch { throw refused(); }
      },
      stop() {
        unused.delete(handle);
        stopped = true;
        client.stop();
      },
      close() {
        closed = true;
        observer = undefined;
        unused.delete(handle);
        connected.delete(handle);
        client.stop();
        try { lease.close(); }
        catch { throw refused(); }
      },
    });
    if (!managed) {
      const offline = exchange === undefined;
      ordinaryDevices.set(offline ? snapshot : handle, scope =>
        !closed && !stopped && !writeFailed && !strict &&
        scope.deviceId === deviceId && scope.source === source && scope.serverId === serverId &&
        scope.storeId === storeId && scope.generation === generation && !current().doc?.blocked);
    }
    if (exchange !== undefined && Object.hasOwn(options, 'exchange')) {
      unused.set(handle, () => {
        check(!closed && !observer && !writeFailed && !appending.size);
        strict = {};
        observer = strict;
        return async plan => {
          const { scope, root } = plan;
          check(scope.deviceId === deviceId && scope.source === source && scope.serverId === serverId &&
            scope.storeId === storeId && scope.generation === generation &&
            root !== directory && !directory.startsWith(root + '/') && !root.startsWith(directory + '/'));
          const initial = current();
          check(!lease.files.has('.next') || initialize);
          check(isDeepStrictEqual(initial, { doc: null, sides: [] }));
          strict.plan = plan;
          strict.initial = initial;
          strict.current = () => {
            check(plan.live() && !closed && !stopped && !writeFailed && observer === strict);
            current();
            const entries = fs.readdirSync(directory);
            check(entries.every(name => [lease.name, '.initialized', 'state.json', '.next'].includes(name)));
            return true;
          };
          strict.current();
          plan.verify(0);
          check(await client.reconnect() === 'ok' && strict.current() && current() === strict.complete);
          plan.verify(2);
          return strict.current();
        };
      });
      connected.set(handle, (scope, onSide, ordinary, ready) => {
        if (ordinary) check(!managed && !stopped && !observer);
        unused.delete(handle);
        check(!observer && !closed && !writeFailed && scope.deviceId === deviceId &&
          scope.source === source && scope.serverId === serverId && scope.storeId === storeId &&
          scope.generation === generation && !current().doc?.blocked);
        // Unique registration even when the same callback is reinstalled.
        const target = (side, live, parent) => target.ordinary
          ? onSide(side, live, ordinaryPin(), parent) : onSide(side, live);
        target.ordinary = ordinary && !managed;
        if (target.ordinary) target.ready = () => ready() === true;
        editorPull = target.ordinary;
        observer = target;
        return () => { if (observer === target) observer = undefined; };
      });
    }
    if (managed) current();
    return handle;
  } catch {
    try { lease?.close(); } catch { /* redact filesystem errors */ }
    if (!managed && publicationError) throw publicationError;
    throw refused();
  }
}
