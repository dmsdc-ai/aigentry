import * as fs from 'node:fs';
import { types } from 'node:util';
import { isAbsolute, join } from 'node:path';
import { createPublicKey, verify } from 'node:crypto';
import { acquireJournalLease, enrollmentMarker, evidence, initialization, receiptName, serverMarker } from '../../modules/sync/journal-lease.mjs';
import { createJournaledCoordinator, openEnrollmentJournal } from '../../modules/sync/journal.mjs';
import { fitsJournalBody, safeSyncData } from '../../modules/sync/device-client.mjs';
import { createCoordinator, __internals } from '../../modules/sync/replica.mjs';
import { badRequest, forbidden, unavailable } from './http.mjs';

const { fingerprint, checkBinding, canonical, proofPayload, pullPayload, validateDelivery, SOURCES } = __internals;
const only = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj)
  && Object.keys(obj).every(key => keys.includes(key));

// Preserve the already synced lease when I/O or a denial batch fails.
// Ordinary validation and enrollment errors still use normal cleanup.
function retainOnFailure(lease, operation) {
  try {
    return operation();
  } catch (error) {
    lease.retain();
    throw error;
  }
}

function readConfigBytes(file) {
  if (!isAbsolute(file) || fs.realpathSync.native(file) !== file) return null;
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid()
        || ![0o400, 0o600].includes(stat.mode & 0o7777) || stat.size > 1048576) return null;
    const bytes = fs.readFileSync(fd);
    if (bytes.length !== stat.size) throw new Error();
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

function readConfig(file, lease) {
  const bytes = retainOnFailure(lease, () => readConfigBytes(file));
  if (!bytes) throw new Error();
  return JSON.parse(bytes.toString('utf8'));
}

function identities(config) {
  if (!only(config, ['devices']) || !Array.isArray(config.devices) || !config.devices.length) throw new Error();
  const devices = new Map();
  const pins = new Set();
  for (const entry of config.devices) {
    if (!only(entry, ['deviceId', 'source', 'publicKey', 'revoked'])) throw new Error();
    const { deviceId, source, publicKey, revoked = false } = entry;
    if (typeof deviceId !== 'string' || !deviceId.trim() || devices.has(deviceId)
        || !SOURCES.includes(source) || typeof revoked !== 'boolean'
        || typeof publicKey !== 'string' || !publicKey.startsWith('-----BEGIN PUBLIC KEY-----')) throw new Error();
    const key = createPublicKey(publicKey);
    if (key.asymmetricKeyType !== 'ed25519'
        || key.export({ type: 'spki', format: 'pem' }).trim() !== publicKey.replaceAll('\r\n', '\n').trim()) throw new Error();
    const pin = fingerprint({ publicKey: key });
    if (!pin || pins.has(pin)) throw new Error();
    pins.add(pin);
    devices.set(deviceId, {
      deviceId, source, revoked, publicKey,
      verify(payload, proof) {
        if (typeof proof !== 'string' || proof.length !== 88) return false;
        const bytes = Buffer.from(proof, 'base64');
        return bytes.length === 64 && bytes.toString('base64') === proof
          && verify(null, Buffer.from(canonical(payload)), key, bytes);
      },
    });
  }
  return devices;
}

function openSync(root, config, lease, openMode) {
  const devices = identities(config);
  const { coordinator, journal, records } = retainOnFailure(lease, () => {
    const service = createJournaledCoordinator({ dir: join(root, 'device-sync'), lease, openMode });
    return { ...service, records: service.coordinator.snapshot().devices };
  });
  if (openMode === 'exclusive' && records.length) throw new Error();
  // Validate every historical binding, including omitted and revoked IDs,
  // before completing even an interrupted revocation.
  const previous = new Map();
  const reserved = new Set();
  for (const record of records) {
    const { deviceId, source, status, spkiSha256: pin } = record;
    if (typeof deviceId !== 'string' || !deviceId.trim() || previous.has(deviceId)
        || !SOURCES.includes(source) || !['approved', 'revoking', 'revoked'].includes(status)
        || typeof record.quarantined !== 'boolean' || (status !== 'approved' && !record.quarantined)
        || typeof pin !== 'string' || !/^[a-f0-9]{64}$/.test(pin) || reserved.has(pin)) throw new Error();
    previous.set(deviceId, record);
    reserved.add(pin);
  }
  for (const identity of devices.values()) {
    checkBinding(previous.values(), identity, fingerprint(identity));
    const prior = previous.get(identity.deviceId);
    if (openMode === 'existing' && !prior) throw new Error();
    if (prior && prior.source !== identity.source) throw new Error();
  }

  lease.assertOwned();
  const denials = new Map();
  for (const device of previous.values()) {
    if (device.status === 'revoking' || devices.get(device.deviceId)?.revoked) {
      denials.set(device.deviceId, device);
    }
  }
  for (const identity of devices.values()) {
    if (identity.revoked && !previous.has(identity.deviceId)) {
      denials.set(identity.deviceId, identity);
    }
  }

  // Finish interrupted intents before registering unseen revoked IDs.
  // Keep the fence for the entire batch, including any unwritten suffix.
  if (denials.size) retainOnFailure(lease, () => {
    for (const [id, device] of denials) {
      if (!previous.has(id)) {
        const result = coordinator.attachIdentity(device);
        if (!result.attached || result.status !== 'revoked') throw new Error();
      } else if (device.status !== 'revoked' && coordinator.revokeDevice(id).status !== 'revoked') {
        throw new Error();
      }
    }
    // Only reread after all commits succeeded. Visible bytes alone cannot
    // prove durability after a failed directory sync.
    const persisted = journal.read().devices;
    for (const [id, device] of denials) {
      const row = persisted['d:' + id];
      const pin = previous.has(id) ? device.spkiSha256 : fingerprint(device);
      if (row?.deviceId !== id || row.source !== device.source || row.spkiSha256 !== pin
          || row.status !== 'revoked' || row.quarantined !== true) throw new Error();
    }
    lease.assertOwned();
  });

  for (const identity of devices.values()) {
    if (identity.revoked && !previous.has(identity.deviceId)) continue;
    if (!coordinator.attachIdentity(identity).attached) throw new Error();
  }
  if (coordinator.reconnect().online !== true) throw new Error();
  lease.assertOwned();
  return { coordinator, devices, journal };
}

function parseRequest(body) {
  const push = body?.op === 'push';
  const field = push ? 'delivery' : 'query';
  if ((!push && body?.op !== 'pull') || !only(body, ['op', field])) return null;
  const input = body[field];
  if (push) {
    if (!only(input, ['device', 'source', 'id', 'kind', 'base', 'changeId', 'body', 'proof'])
        || validateDelivery(input)) return null;
    return { push, input, proof: input.proof, payload: proofPayload(input) };
  }
  if (!only(input, ['device', 'since', 'proof', 'cursorProof'])
      || typeof input.device !== 'string' || !input.device) return null;
  const { since = 0 } = input;
  if (!Number.isSafeInteger(since) || since < 0) return null;
  return { push, input, proof: input.cursorProof ?? input.proof, payload: pullPayload(input.device, since) };
}

// replica.mjs keeps its no-write symbol private. Strip only its known
// top-level marker on trusted push results. Preserve all other descriptors
// so the peer snapshot still rejects unexpected metadata and accessors.
function publicPushResult(result) {
  if (types.isProxy(result) || Object.getPrototypeOf(result) !== Object.prototype) return result;
  const symbols = Object.getOwnPropertySymbols(result);
  if (symbols.length !== 1) return result;
  const [marker] = symbols;
  if (marker.description !== 'replica.no-durable-effect' || Symbol.keyFor(marker) !== undefined) return result;
  const props = Object.getOwnPropertyDescriptors(result);
  const tag = props[marker];
  if (!tag.enumerable || tag.value !== true) return result;
  const status = props.status?.value;
  const replay = ['committed', 'unchanged', 'conflict'].includes(status) && props.replayed?.value === true;
  const refusal = status === 'quarantined' || (status === 'queued' && props.duplicate?.value === true);
  if (!replay && !(refusal && props.ack?.value === null)) return result;
  delete props[marker];
  return Object.defineProperties({}, props);
}

function requireInit(ok) {
  if (!ok) throw new Error('invalid first-use transaction');
}

function rootEntries(root) {
  return fs.readdirSync(root).filter(name => name !== '.device-sync.lease').sort();
}

function transaction(root, owned, scope, devices, retry = false) {
  const { privateKey, serverId, storeId, generation } = scope;
  const plan = [serverId, storeId, generation,
    devices.map(d => [d.deviceId, d.source, fingerprint(d), d.revoked])];
  // Publish before creating any journal. This marker alone never permits retry.
  const pending = initialization(root, owned, privateKey, ['server-enrolling', ...plan], enrollmentMarker);
  if (!retry) pending.record(null);
  const path = join(root, enrollmentMarker);
  const proof = evidence(path);
  const clearPending = pending.resume(null);
  const tx = initialization(root, owned, privateKey, ['server', ...plan, proof]);
  function checkPending() {
    const [pin, hash] = evidence(path);
    requireInit(pin === proof[0] && hash === proof[1]);
  }
  checkPending();
  return { tx, checkPending, clearPending };
}

// Keep proof outside the journal so losing the journal cannot reset first use.
function completion(root, lease, { privateKey, serverId, storeId, generation }) {
  return initialization(root, lease.assertOwned, privateKey,
    ['server-complete', serverId, storeId, generation], serverMarker);
}

// Reject extra slots, checkpoints, staging, links, and even byte-identical
// replacements. The store separately validates every reconstructed document.
function prefixEvidence(dir, count) {
  const result = [evidence(dir, true)];
  requireInit(fs.readdirSync(dir).length === count);
  for (let i = 1; i <= count; i++) {
    const slot = join(dir, 'change-' + i);
    result.push(evidence(slot, true));
    const names = fs.readdirSync(slot);
    requireInit(names.length === 1 && names[0] === 'entry');
    result.push(evidence(join(slot, 'entry')));
  }
  return result;
}

function enroll(root, config, lease, scope, devices, entries) {
  const dir = join(root, 'device-sync');
  const retry = entries.includes(receiptName);
  const existing = entries.includes('device-sync');
  requireInit(!entries.length || (retry && entries.includes(enrollmentMarker)
    && entries.length === (existing ? 3 : 2)));
  const { tx, checkPending, clearPending } = transaction(root, lease.assertOwned, scope, devices, retry);
  // Sign the original configuration order, then replay the same denial-first
  // order as openSync. Never re-register a committed denial.
  devices = [...devices].sort((a, b) => Number(b.revoked) - Number(a.revoked));
  let count = 0, finish;
  if (existing) {
    evidence(dir, true);
    count = fs.readdirSync(dir).length;
    requireInit(count < devices.length);
    finish = tx.resume(prefixEvidence(dir, count));
  } else {
    if (retry) finish = tx.resume(null);
    lease.assertOwned();
    fs.mkdirSync(dir, { mode: 0o700 });
  }
  const originalCount = count;
  const [pin] = evidence(dir, true);
  function assertOwned() {
    lease.assertOwned();
    checkPending();
    requireInit(evidence(dir, true)[0] === pin &&
      rootEntries(root).join('/') === enrollmentMarker + '/' + (retry ? receiptName + '/' : '') + 'device-sync');
  }
  const guard = { assertOwned };
  assertOwned();
  tx.flush();
  const journal = openEnrollmentJournal(dir, guard, devices, count);
  const coordinator = createCoordinator({ store: journal });
  for (const device of devices.slice(count)) {
    assertOwned();
    try {
      const result = coordinator.attachIdentity(device);
      requireInit(result.attached && result.registered &&
        result.status === (device.revoked ? 'revoked' : 'approved'));
    } catch (error) {
      // A failed denial still requires the original retained fence.
      if (device.revoked) {
        lease.retain();
        throw error;
      }
      // Do not sign a merely visible write after uncertain publication.
      if (error.code === 'EIO' && (!existing || count !== originalCount)) {
        assertOwned();
        openEnrollmentJournal(dir, guard, devices, count);
        const prefix = prefixEvidence(dir, count);
        // A visible but unsynced replacement receipt must not enable retry.
        retainOnFailure(lease, () => {
          finish?.();
          checkPending();
          tx.record(prefix);
          checkPending();
        });
      }
      throw error;
    }
    count++;
  }
  prefixEvidence(dir, count);
  openEnrollmentJournal(dir, guard, devices, count);
  assertOwned();
  completion(root, lease, scope).record(evidence(dir, true));
  finish?.();
  clearPending();
  return openSync(root, config, lease, 'existing');
}

// Only a trusted in-process caller can inject a coordinator.
export function createDeviceSync(root, options, peer) {
  let service, lease;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    lease?.close();
  }
  function assertActive() {
    if (closed) throw unavailable('sync unavailable');
    try {
      lease?.assertOwned();
    } catch {
      closed = true;
      throw unavailable('sync unavailable');
    }
  }
  try {
    if (peer !== undefined) {
      if (!only(peer, ['directoryId', 'initialize', 'scope']) || !Object.hasOwn(peer, 'directoryId')) throw new Error();
      const { directoryId } = peer;
      const initialize = Object.hasOwn(peer, 'initialize') ? peer.initialize : false;
      if (typeof directoryId !== 'string' || typeof initialize !== 'boolean') throw new Error();
      const scope = initialize && peer.scope;
      const devices = scope && [...identities(options).values()];
      const fresh = devices && fs.readdirSync(root).length === 0;
      lease = acquireJournalLease(root, directoryId, fresh ? owned => {
        requireInit(rootEntries(root).length === 0);
        transaction(root, owned, scope, devices).tx.record(null);
      } : undefined);
      assertActive();
      const entries = rootEntries(root);
      if (devices) {
        requireInit(fresh === (entries.length === 0));
        service = enroll(root, options, lease, scope, devices, entries);
      } else {
        if (initialize) requireInit(entries.length === 0);
        else {
          const marked = entries.includes(serverMarker);
          requireInit(entries.length === (marked ? 2 : 1) && entries.includes('device-sync'));
          // The trusted in-process API also supports journal-only roots without CLI keys.
          if (marked && peer.scope) {
            completion(root, lease, peer.scope).verify(evidence(join(root, 'device-sync'), true));
          }
        }
        assertActive();
        service = openSync(root, options, lease, initialize ? 'exclusive' : 'existing');
      }
    } else if (only(options, ['coordinator']) && options.coordinator) {
      service = options;
    } else {
      lease = acquireJournalLease(root);
      assertActive();
      requireInit(!rootEntries(root).some(name => name === enrollmentMarker || name === receiptName || name === serverMarker ||
        name === '.initialized' || name === 'state.json' || name === '.next' || name.startsWith('.writer-')));
      service = openSync(root, typeof options === 'string' ? readConfig(options, lease) : options, lease);
    }
    const { coordinator } = service;
    if (typeof (coordinator.deliver ?? coordinator.apply ?? coordinator.push) !== 'function'
        || typeof coordinator.pull !== 'function') throw new Error();
  } catch {
    close();
    throw new Error('device sync initialization refused');
  }
  const { coordinator, devices, journal } = service;
  const send = async body => {
    assertActive();
    const wire = { isProxy: types.isProxy, wire: true };
    if (!safeSyncData(body, { ...wire, shapeOnly: true })) throw badRequest('invalid sync request');
    const request = parseRequest(body);
    if (!request) throw badRequest('invalid sync request');
    const { push, input, proof, payload } = request;
    const denied = forbidden('sync request refused');
    if (typeof proof !== 'string' || !proof) throw denied;
    try {
      // The coordinator can quarantine revoked devices before checking signatures.
      if (devices && !devices.get(input.device)?.verify(payload, proof)) throw denied;
      if (journal && (journal.store.snapshot().records[0]?.revision ?? 0) !== journal.head()) {
        throw new Error();
      }
      const { body: content, ...metadata } = input;
      if (!safeSyncData(metadata, wire)) throw denied;
      // An injected handler need not implement admission or expose state.
      if (!journal && push && !safeSyncData(content, wire)) {
        return { status: 'rejected', reason: 'invalid-body', ack: null };
      }
      if (journal && push && !fitsJournalBody(input.body, true, input)) {
        // Leave admission failures and original receipt replay to the coordinator.
        const state = coordinator.snapshot();
        const device = state.devices.find(item => item.deviceId === input.device);
        if (device?.status === 'approved' && !device.quarantined && device.source === input.source &&
            !state.changeIds.includes('c:' + input.changeId)) {
          const key = __internals.entityKey(input);
          const current = state.entities.find(item => item.key === key);
          if (input.base !== (current?.revision ?? 0) || !fitsJournalBody(input.body, false, input)) {
            assertActive();
            return { status: 'rejected', reason: 'invalid-body', changeId: input.changeId, key, ack: null };
          }
        }
      }
      const method = push ? coordinator.deliver ?? coordinator.apply ?? coordinator.push : coordinator.pull;
      assertActive();
      const response = await method.call(coordinator, input);
      assertActive();
      const output = push ? publicPushResult(response) : response;
      if (!safeSyncData(output, wire)) throw new Error();
      const result = structuredClone(output);
      if (['bad-proof', 'unknown-device'].includes(result.reason)) throw denied;
      if (result.reason === 'revocation-not-durable' || Object.hasOwn(result, 'detail')) throw new Error();
      return result;
    } catch (error) {
      if (error === denied) throw denied;
      throw unavailable('sync unavailable');
    }
  };
  return Object.assign(send, { close });
}
