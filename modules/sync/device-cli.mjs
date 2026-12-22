import { receiptName, serverMarker } from './journal-lease.mjs';
import { types } from 'node:util';
import { closeSync, constants, fsyncSync, openSync, readSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID, createPrivateKey, createPublicKey } from 'node:crypto';
import { fstatSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { Socket } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { createDeviceSync } from '../../apps/server/device-sync.mjs';
import { openJournal } from './journal.mjs';
import { createPeerServer } from './peer-channel.mjs';
import { safeSyncData, fitsJournalBody } from './device-client.mjs';
import { __internals } from './replica.mjs';

const MIB = 1024 * 1024;
const FRAME_LIMIT = 4 * MIB;
const TIMEOUT = 10_000;
const refused = () => new Error('Peer operation refused');

function check(condition) {
  if (!condition) throw refused();
}

function fields(value, names) {
  check(value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name)));
}

function scopeId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
    && value.trim() === value && !/[\p{Cc}\p{Cs}]/u.test(value)
    && !value.includes('-----BEGIN');
}

function keyFromPem(text, privatePart = false) {
  const type = privatePart ? 'pkcs8' : 'spki';
  const label = privatePart ? 'PRIVATE' : 'PUBLIC';
  check(typeof text === 'string' && text.length < 256);
  const pem = text.replaceAll('\r\n', '\n');
  check(pem.startsWith('-----BEGIN ' + label + ' KEY-----\n'));
  const key = privatePart ? createPrivateKey(pem) : createPublicKey(pem);
  check(key.asymmetricKeyType === 'ed25519');
  const normalized = key.export({ type, format: 'pem' });
  check(pem === normalized || pem === normalized.slice(0, -1));
  return key;
}

function configuration(input, serving) {
  const common = ['serverId', 'storeId', 'generation', 'privateKey', 'directoryId'];
  if (Object.hasOwn(input, 'initialize')) common.push('initialize');
  fields(input, common.concat(serving ? ['devices'] : ['deviceId', 'source', 'serverKey']));
  const { directoryId, initialize = false } = input;
  check(typeof directoryId === 'string' && typeof initialize === 'boolean');
  const { serverId, storeId, generation } = input;
  check(scopeId(serverId) && scopeId(storeId) && (scopeId(generation)
    || (Number.isSafeInteger(generation) && generation >= 0 && !Object.is(generation, -0))));
  const privateKey = keyFromPem(input.privateKey, true);
  const ownKey = createPublicKey(privateKey);
  const scope = { serverId, storeId, generation, privateKey };
  if (!serving) {
    const { deviceId, source } = input;
    check(scopeId(deviceId) && __internals.SOURCES.includes(source));
    const serverKey = keyFromPem(input.serverKey);
    check(!serverKey.equals(ownKey));
    return { directoryId, initialize, ...scope, deviceId, source, serverKey };
  }

  check(Array.isArray(input.devices) && input.devices.length > 0);
  const devices = new Map();
  const pins = new Set();
  for (const entry of input.devices) {
    const names = ['deviceId', 'source', 'publicKey'];
    if (Object.hasOwn(entry, 'revoked')) names.push('revoked');
    fields(entry, names);
    const { deviceId, source, revoked = false } = entry;
    check(scopeId(deviceId) && !devices.has(deviceId) && __internals.SOURCES.includes(source)
      && typeof revoked === 'boolean');
    const key = keyFromPem(entry.publicKey);
    const pin = key.export({ type: 'spki', format: 'pem' });
    check(!ownKey.equals(key) && !pins.has(pin));
    pins.add(pin);
    devices.set(deviceId, key);
  }
  // Keep revocations in the journal registry, exclude them from new handshakes.
  for (const entry of input.devices) if (entry.revoked) devices.delete(entry.deviceId);
  return { directoryId, initialize, scope, devices, registry: input.devices };
}

function pipe(fd) {
  const stat = fstatSync(fd);
  check(stat.isFIFO() || stat.isSocket());
}

async function timed(operation, stream) {
  let timer;
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(refused());
        stream.destroy();
      }, TIMEOUT);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function parse(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  // JSON.parse collapses duplicate keys. Count member names before and after parsing.
  let members = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === '\\') i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ':') members++;
  }
  const value = JSON.parse(text, (_, item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) members -= Object.keys(item).length;
    if (typeof item === 'number') check(Number.isFinite(item) && !Object.is(item, -0));
    return item;
  });
  check(members === 0);
  return value;
}

async function readValue(stream, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    check(size <= limit);
    chunks.push(chunk);
  }
  return parse(Buffer.concat(chunks, size));
}

async function readConfiguration(serving) {
  // Never try reading a regular file, terminal or Node's internal event descriptor.
  pipe(3);
  const input = new Socket({ fd: 3, readable: true, writable: false });
  try {
    return configuration(await timed(readValue(input, MIB), input), serving);
  } finally {
    input.destroy();
  }
}

async function* frames() {
  let parts = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const part = chunk.subarray(start, newline < 0 ? chunk.length : newline);
      size += part.length;
      check(size <= FRAME_LIMIT && !part.includes(13));
      parts.push(part);
      if (newline < 0) break;
      yield parse(Buffer.concat(parts, size));
      parts = [];
      size = 0;
      start = newline + 1;
    }
  }
  check(size === 0);
}

async function send(value) {
  const line = JSON.stringify(value) + '\n';
  check(Buffer.byteLength(line) <= FRAME_LIMIT + 1);
  await timed(new Promise((resolve, reject) => {
    process.stdout.write(line, error => error ? reject(refused()) : resolve());
  }), process.stdout);
}

function checkRoot(directory, directoryId) {
  check(directory !== '/' && resolve(directory) === directory && realpathSync.native(directory) === directory);
  const stat = lstatSync(directory, { bigint: true });
  check(stat.isDirectory() && stat.uid === BigInt(process.getuid()) && stat.uid === BigInt(process.geteuid())
    && (stat.mode & 0o7777n) === 0o700n && directoryId === String(stat.dev) + ':' + String(stat.ino));
}

function checkDirectory(directory, { directoryId, initialize, registry }) {
  checkRoot(directory, directoryId);
  const entries = readdirSync(directory);
  if (initialize) {
    // Only the owner can authenticate a pending transaction under lease.
    check(entries.length === 0 || entries.includes(receiptName));
  } else if (registry) {
    const journal = join(directory, 'device-sync');
    check(entries.length === (entries.includes(serverMarker) ? 2 : 1)
      && entries.includes('device-sync') && lstatSync(journal).isDirectory());
    // Replay committed slots or a checkpoint before the server can enroll any identity.
    const doc = openJournal(journal, undefined, 'existing').read();
    check(doc?.devices && typeof doc.devices === 'object' && !Array.isArray(doc.devices));
    for (const { deviceId } of registry) {
      check(doc.devices['d:' + deviceId]?.deviceId === deviceId);
    }
    checkRoot(directory, directoryId);
  } else {
    check(!entries.includes(receiptName) && !entries.includes('device-sync') && entries.includes('state.json')
      && entries.includes('.initialized'));
  }
}

async function serve(directory, config, receive) {
  const { scope, devices, registry } = config;
  checkDirectory(directory, config);
  let service;
  const respond = createPeerServer({ ...scope, devices, handle: request => service(request) });
  try {
    service = createDeviceSync(directory, { devices: registry }, {
      directoryId: config.directoryId, initialize: config.initialize, scope,
    });
    for (;;) {
      const { done, value } = await receive();
      if (done) return;
      await send(await respond(value));
    }
  } finally {
    service?.close();
  }
}

function validateEdit(edit) {
  fields(edit, ['kind', 'id', 'base', 'body', 'changeId']);
  check(['task', 'note'].includes(edit.kind) && Number.isSafeInteger(edit.base) && edit.base >= 0
    && (Number.isFinite(edit.id) || (typeof edit.id === 'string' && edit.id.length > 0))
    && typeof edit.changeId === 'string' && edit.changeId.length > 0
    && edit.body && typeof edit.body === 'object' && !Array.isArray(edit.body)
    && fitsJournalBody(edit.body));
  JSON.stringify(edit, (name, value) => {
    check(!['serverkey', 'publickey', 'privatekey', 'authorization', 'token']
      .includes(name.toLowerCase().replace(/[_-]/g, '')));
    check(typeof value !== 'string' || !/-----BEGIN [A-Z ]*KEY-----/.test(value));
    return value;
  });
}

async function clientOperation(operation, directory, config, receive) {
  const { openLocalDevice } = await import('./local-device.mjs');
  let edit;
  if (operation === 'enqueue') {
    edit = await timed(readValue(process.stdin, MIB), process.stdin);
    validateEdit(edit);
  }
  if (operation === 'once') {
    config.exchange = async frame => {
      await send(frame);
      const reply = await receive();
      check(!reply.done);
      return reply.value;
    };
  }
  checkDirectory(directory, config);
  let client;
  let retainedConflicts;
  let uncertain = false;
  try {
    client = openLocalDevice({ directory, ...config });
    if (operation === 'once') {
      const status = await client.reconnect();
      uncertain = status === 'uncertain';
      check(uncertain || status === 'ok');
    } else if (operation === 'enqueue') {
      const status = await client.enqueue(edit);
      check(['pending', 'committed', 'unchanged', 'conflict', 'rejected', 'quarantined'].includes(status));
      await send({ status });
    } else if (operation === 'retained') {
      const { since } = await client.snapshot();
      check(Number.isSafeInteger(since) && since >= 0);
      // An interrupted pull can leave rows beyond the saved cursor.
      const sequences = new Set();
      for (const { seq, retained } of await client.changes()) {
        if (seq <= since && retained === true) sequences.add(seq);
      }
      retainedConflicts = sequences.size;
    } else {
      const { edits, blocked, since } = await client.snapshot();
      const pending = edits.filter(row => row.status === 'pending').length;
      const changes = (await client.changes()).length;
      check(typeof blocked === 'boolean' && Number.isSafeInteger(since) && Number.isSafeInteger(changes));
      await send({ pending, blocked, since, changes });
    }
  } catch (error) {
    if (error?.code !== 'LOCAL_PUBLICATION_UNCERTAIN') throw error;
    uncertain = true;
  } finally {
    // Close may hit the same directory sync failure after publication.
    try { client?.close(); }
    catch (error) { if (!uncertain) throw error; }
  }
  if (uncertain) return 'uncertain';
  if (operation === 'retained') await send({ retainedConflicts });
}

export async function runPeer(operation, directory) {
  check(['enqueue', 'status', 'once', 'serve', 'retained'].includes(operation));
  const serving = operation === 'serve';
  const config = await readConfiguration(serving);
  if (operation === 'retained') check(!config.initialize);
  checkRoot(directory, config.directoryId);
  const framed = serving || operation === 'once';
  if (framed) {
    pipe(0);
    pipe(1);
  }
  // write callbacks report failures before the stream emits its error event.
  process.stdout.on('error', discardOutputError);
  const input = frames();
  const receive = () => timed(input.next(), process.stdin);
  try {
    if (serving) await serve(directory, config, receive);
    else return await clientOperation(operation, directory, config, receive);
  } finally {
    if (framed || operation === 'enqueue') process.stdin.destroy();
    if (!process.stdout.destroyed) process.stdout.off('error', discardOutputError);
  }
}

function discardOutputError() {}

// Trusted embedding only. Never source authority from argv, fd3, HTTP, peer,
// config or a restored replica. Deep-freeze binding = {roots, epoch, proof,
// scope, window}. roots = [controlParent, ledger, editor, store, replica,
// originalServer] as [canonicalPath, "dev:ino:birthtimeNs"] pairs. Owner
// provides protected ancestry, exclusive custody and a non-rollback latest
// pin outside these trees. proof is its SHA256 hex commitment to release,
// issuer, key pins, original journal/lease, history, receipts and empty start.
// Use the same exact JSON field order across restarts. Issue once:
//   const receipt = enrollEditorWindow(binding, authorize)
// Retain receipt independently. false means deny, never retry uncertain issue.
//   const anchor = Object.freeze({binding, receipt, authorize, attach})
//   await receiveEnrolledWindow(editor, grant, anchor)
//   revokeEditorWindow(anchor) // local fence only, after owner latches stop
// authorize(phase, binding, receipt, editor, grant) must synchronously return
// true only for current independent pins, rights, epoch and original handles.
// Use phases issue, claim, consume, activate, live, complete and revoke.
// Issue gets null receipt. Issue/revoke have no handles. Revoke checks control
// rights even after stop. 'claim' authenticates before volatile owner.claim.
// attach(handoff) installs the private guard once and returns true. Preopen
// device with exchange: frame => handoff(() => exchangeNow(frame)). Dispatch
// synchronously inside exchangeNow, return the reply promise. Owner controls
// cancellation, transport drain, leases and every remote admission. Never
// acknowledge global stop here. Reconcile uncertain I/O under external custody.
function immutable(value, names) {
  check(value && !types.isProxy(value) && Object.getPrototypeOf(value) === Object.prototype &&
    Object.isFrozen(value) && Reflect.ownKeys(value).length === names.length);
  for (const name of names) {
    const d = Object.getOwnPropertyDescriptor(value, name);
    check(d?.enumerable && Object.hasOwn(d, 'value'));
  }
}

function synchronous(fn) {
  check(typeof fn === 'function' && !types.isProxy(fn) &&
    !types.isAsyncFunction(fn) && !types.isGeneratorFunction(fn));
}

function accepted(value) {
  if (types.isPromise(value)) Promise.prototype.catch.call(value, () => {});
  check(value === true);
}

function boundedTree(value) {
  let remaining = 256;
  function visit(item, depth) {
    check(--remaining >= 0 && depth <= 8);
    if (typeof item === 'string') return check(item.length <= 4096 && !/[\p{Cs}]/u.test(item));
    if (Number.isSafeInteger(item)) return check(!Object.is(item, -0));
    check(item && typeof item === 'object' && !types.isProxy(item) && Object.isFrozen(item));
    const keys = Reflect.ownKeys(item);
    check(keys.length <= 32);
    for (const key of keys) {
      check(typeof key === 'string' && key.length <= 64);
      visit(Object.getOwnPropertyDescriptor(item, key).value, depth + 1);
    }
  }
  visit(value, 0);
  check(safeSyncData(value, { wire: true, isProxy: types.isProxy }));
  const bytes = JSON.stringify(value);
  check(Buffer.byteLength(bytes) <= 65536);
  return bytes;
}

const hashWindow = data => createHash('sha256').update(data).digest('hex');
const identity = stat => [stat.dev, stat.ino, stat.birthtimeNs].join(':');
const big = { bigint: true };

function verifyRoots(roots) {
  check(process.getuid() !== 0 && Array.isArray(roots) && roots.length === 6);
  const seen = new Set();
  const names = new Set();
  for (const pair of roots) {
    check(Array.isArray(pair) && pair.length === 2);
    const [path, pin] = pair;
    check(typeof path === 'string' && typeof pin === 'string' && !seen.has(pin) && !names.has(path));
    seen.add(pin);
    names.add(path);
    checkRoot(path, pin.split(':').slice(0, 2).join(':'));
    check(identity(lstatSync(path, big)) === pin);
  }
  const [parent, ledger, editor, store, replica, server] = roots.map(pair => pair[0]);
  check(dirname(ledger) === parent && store === join(editor, 'store'));
  const paths = [parent, editor, replica, server];
  for (const path of paths) for (const other of paths) {
    if (path !== other) check(!path.startsWith(other + '/'));
  }
}

function filePin(stat) {
  check(stat.isFile() && stat.nlink === 1n && stat.uid === BigInt(process.getuid()) &&
    (stat.mode & 0o7777n) === 0o600n);
  return identity(stat);
}

function ledgerFor(binding) {
  immutable(binding, ['roots', 'epoch', 'proof', 'scope', 'window']);
  const bytes = boundedTree(binding);
  const { roots, epoch, proof, scope, window } = binding;
  const token = s => typeof s === 'string' && /^[\w][\w.:-]{0,127}$/.test(s);
  check(token(epoch) && typeof proof === 'string' && /^[a-f0-9]{64}$/.test(proof));
  immutable(scope, ['user', 'task', 'session', 'attempt', 'purpose', 'originStoreId',
    'deviceId', 'source', 'serverId', 'storeId', 'generation']);
  immutable(window, ['operationId', 'expiresAt', 'since', 'cursor', 'changes']);
  check(['user', 'task', 'session', 'deviceId', 'serverId', 'storeId'].every(key => token(scope[key])) &&
    typeof scope.originStoreId === 'string' && /^[a-f0-9]{32}$/.test(scope.originStoreId) &&
    Number.isSafeInteger(scope.generation) && Number.isSafeInteger(scope.attempt));
  check(token(window.operationId) && Number.isSafeInteger(window.expiresAt) &&
    window.since === 0 && window.cursor === 4 && Array.isArray(window.changes) &&
    window.changes.length === 2 && scope.purpose === 'approved-pull-only' &&
    scope.source === 'current' && scope.generation > 0 && scope.attempt > 0);
  verifyRoots(roots);
  const directory = roots[1][0];
  const prefix = join(directory, hashWindow(window.operationId) + '.');
  const permit = JSON.stringify([1, Buffer.byteLength(bytes), hashWindow(bytes)]);
  function flush() {
    const fd = openSync(directory, constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      check(identity(fstatSync(fd, big)) === roots[1][1]);
      fsyncSync(fd);
    } finally { closeSync(fd); }
  }
  function verify(name, data, pin) {
    const path = prefix + name;
    check(filePin(lstatSync(path, big)) === pin);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd, big);
      const buf = Buffer.alloc(data.length);
      check(filePin(stat) === pin && stat.size === BigInt(buf.length) &&
        readSync(fd, buf, 0, buf.length, 0) === buf.length && buf.equals(Buffer.from(data)));
    } finally { closeSync(fd); }
    check(filePin(lstatSync(path, big)) === pin);
  }
  function create(name, data) {
    verifyRoots(roots);
    const fd = openSync(prefix + name, constants.O_CREAT | constants.O_EXCL |
      constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    let pin;
    try {
      pin = filePin(fstatSync(fd, big));
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    flush();
    verify(name, data, pin);
    return pin;
  }
  function absent(name) {
    check(lstatSync(prefix + name, { throwIfNoEntry: false }) === undefined);
  }
  function gate(action) {
    const id = randomUUID();
    const pin = create('lock', id);
    // Leave ambiguous transitions fenced. Never reclaim a stale lock.
    const result = action();
    verifyRoots(roots);
    verify('lock', id, pin);
    unlinkSync(prefix + 'lock');
    flush();
    return result;
  }
  return { permit, verify, create, absent, gate };
}

export function enrollEditorWindow(binding, authorize) {
  try {
    synchronous(authorize);
    const ledger = ledgerFor(binding);
    accepted(authorize('issue', binding, null));
    for (const name of ['issued', 'spent', 'revoked', 'finished']) ledger.absent(name);
    return ledger.gate(() => {
      for (const name of ['issued', 'spent', 'revoked', 'finished']) ledger.absent(name);
      check(Date.now() < binding.window.expiresAt);
      return ledger.create('issued', ledger.permit);
    });
  } catch { return false; }
}

function openEnrollment(anchor, editor, grant) {
  immutable(anchor, ['binding', 'receipt', 'authorize', 'attach']);
  const { binding, receipt, authorize, attach } = anchor;
  synchronous(authorize);
  synchronous(attach);
  check(typeof receipt === 'string' && receipt.length <= 128);
  const ledger = ledgerFor(binding);
  function authenticate(phase) {
    accepted(authorize(phase, binding, receipt, editor, grant));
    verifyRoots(binding.roots);
    ledger.verify('issued', ledger.permit, receipt);
  }
  return { binding, ledger, authenticate, attach };
}

export function revokeEditorWindow(anchor) {
  try {
    const { ledger, authenticate } = openEnrollment(anchor);
    authenticate('revoke');
    const pin = ledger.create('revoked', ledger.permit);
    return ledger.gate(() => {
      authenticate('revoke');
      ledger.verify('revoked', ledger.permit, pin);
      return true;
    });
  } catch { return false; }
}

export async function receiveEnrolledWindow(editor, grant, anchor) {
  let active = false;
  try {
    immutable(grant, ['device', 'scope', 'window', 'owner']);
    const { owner, device, scope, window } = grant;
    immutable(owner, ['claim', 'live', 'runIfCurrent']);
    Object.values(owner).forEach(synchronous);
    const { binding, ledger, authenticate, attach } = openEnrollment(anchor, editor, grant);
    check(boundedTree(scope) === boundedTree(binding.scope) &&
      boundedTree(window) === boundedTree(binding.window) && !types.isProxy(editor) &&
      editor.root === binding.roots[2][0] && editor.store.dir === binding.roots[3][0] &&
      editor.storeId === scope.originStoreId);
    const { receiveApprovedWindow } = await import('../../apps/server/store-api.mjs');
    const invocation = JSON.stringify([ledger.permit, randomUUID()]);
    let spent, wrapped, sending = false, frames = 0;
    let wall = Date.now();
    const duration = Math.min(60000, window.expiresAt - wall);
    check(duration > 0);
    const deadline = process.hrtime.bigint() + BigInt(duration) * 1000000n;
    function current(phase, finished = false) {
      authenticate(phase);
      ledger.absent('revoked');
      if (!finished) ledger.absent('finished');
      if (spent) ledger.verify('spent', invocation, spent);
      else ledger.absent('spent');
      const now = Date.now();
      check(now >= wall && now < window.expiresAt && process.hrtime.bigint() < deadline);
      wall = now;
    }
    function live() {
      check(active && spent);
      accepted(owner.live(grant));
      current('live');
      return true;
    }
    async function handoff(sendNow) {
      try {
        check(active && !sending && frames < 2);
        sending = true;
        const pending = ledger.gate(() => {
          live();
          frames++;
          const reply = sendNow();
          check(types.isPromise(reply));
          Promise.prototype.catch.call(reply, () => {});
          return reply;
        });
        const result = await pending;
        live();
        sending = false;
        return result;
      } catch {
        active = false;
        throw refused();
      }
    }
    const custody = Object.freeze({
      claim(actual) {
        check(actual === wrapped && !spent);
        current('claim');
        return ledger.gate(() => {
          current('consume');
          spent = ledger.create('spent', invocation);
          current('activate');
          accepted(owner.claim(grant));
          accepted(attach(handoff));
          active = true;
          return live();
        });
      },
      live(actual) {
        check(actual === wrapped);
        return live();
      },
      runIfCurrent(actual, effect) {
        check(actual === wrapped && active && frames === 2 && !sending);
        return ledger.gate(() => {
          live();
          let open = true, calls = 0, done = false;
          try {
            accepted(owner.runIfCurrent(grant, () => {
              check(open && ++calls === 1);
              live();
              accepted(effect());
              live();
              done = true;
              return true;
            }));
            check(done && calls === 1);
            return live();
          } finally { open = false; }
        });
      },
    });
    wrapped = Object.freeze({ device, scope, window, owner: custody });
    const completed = await receiveApprovedWindow(editor, wrapped);
    check(completed === true && active && frames === 2 && !sending);
    return ledger.gate(() => {
      live();
      active = false;
      ledger.create('finished', invocation);
      current('complete', true);
      return true;
    });
  } catch {
    return false;
  } finally { active = false; }
}
