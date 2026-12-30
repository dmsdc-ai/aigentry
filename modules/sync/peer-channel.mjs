// Opt-in offline transport. The exchange sees plaintext. Keep application
// proofs and use a trusted handler for authorization and persistence.
import { KeyObject, createPublicKey, createHash, randomBytes, sign, verify } from 'node:crypto';
import { types } from 'node:util';
import { performance } from 'node:perf_hooks';

const VERSION = 'sync.peer.ed25519.v1';
const TTL = 30_000;
const MAX_PENDING = 1024;
const refused = () => new Error('Peer exchange refused');
function check(ok) {
  if (!ok) throw refused();
}

const id = x => typeof x === 'string' && x.trim().length > 0;
function scope(serverId, storeId, generation) {
  check(id(serverId) && id(storeId) && (id(generation) ||
    (Number.isSafeInteger(generation) && generation >= 0 && !Object.is(generation, -0))));
  return { version: VERSION, serverId, storeId, generation };
}

// Copy before async boundaries without invoking getters, proxy traps or toJSON.
function snapshot(value, seen = new WeakSet(), depth = 0) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    check(Number.isFinite(value) && !Object.is(value, -0));
    return value;
  }
  check(depth <= 64 && typeof value === 'object' && !types.isProxy(value) && !seen.has(value));
  seen.add(value);
  const array = Array.isArray(value);
  const proto = Object.getPrototypeOf(value);
  check(array ? proto === Array.prototype : proto === Object.prototype || proto === null);
  const keys = Reflect.ownKeys(value);
  const copy = array ? [] : {};
  if (array) check(keys.length === value.length + 1);
  for (const key of keys) {
    if (array && key === 'length') continue;
    check(typeof key === 'string' && (!array || key === String(copy.length)));
    const property = Object.getOwnPropertyDescriptor(value, key);
    check(property.enumerable && Object.hasOwn(property, 'value'));
    Object.defineProperty(copy, key, {
      value: snapshot(property.value, seen, depth + 1),
      enumerable: true, writable: true, configurable: true,
    });
  }
  seen.delete(value);
  return copy;
}

function fields(frame, expected, extra = []) {
  check(frame && typeof frame === 'object' && !Array.isArray(frame));
  const keys = Object.keys(expected);
  check(Object.keys(frame).length === keys.length + extra.length &&
    keys.every(k => Object.hasOwn(frame, k) && frame[k] === expected[k]) &&
    extra.every(k => Object.hasOwn(frame, k)));
}

function checkRequest(request, deviceId) {
  const push = request?.op === 'push';
  const name = push ? 'delivery' : 'query';
  fields(request, { op: push ? 'push' : 'pull' }, [name]);
  check(Object.hasOwn(request[name], 'device') && request[name].device === deviceId);
}

function keyOf(key, type) {
  check(key instanceof KeyObject && key.type === type && key.asymmetricKeyType === 'ed25519');
  return key;
}

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const nonce = () => randomBytes(32).toString('hex');
const validNonce = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

// Reconstruct fixed-order headers locally. Payload digests cover exact JSON order.
const bytes = header => Buffer.from(JSON.stringify(header));
function signed(key, header) {
  return { ...header, signature: sign(null, bytes(header), key).toString('base64') };
}

function authenticate(key, frame, header, extra = []) {
  fields(frame, header, ['signature', ...extra]);
  check(typeof frame.signature === 'string' && frame.signature.length === 88);
  const signature = Buffer.from(frame.signature, 'base64');
  check(signature.length === 64 && signature.toString('base64') === frame.signature &&
    verify(null, bytes(header), key, signature));
}

function deadline() {
  const start = Date.now();
  const monotonic = performance.now();
  const remaining = () => {
    const elapsed = Date.now() - start;
    return elapsed < 0 ? 0 : TTL - Math.max(elapsed, performance.now() - monotonic);
  };
  const fresh = () => remaining() > 0;
  fresh.remaining = remaining;
  return fresh;
}

// A local pass can become automatic while either reply is pending. Keep
// one interrupt for both waits, with no timer until start takes ownership.
function watchExchange(pass, fresh) {
  let timer, interrupted = false;
  // Own a handle only while it is pending. Forget it before clearing it.
  function disarm() {
    const pending = timer;
    timer = undefined;
    if (pending !== undefined) clearTimeout(pending);
  }
  const interrupt = new Promise(resolve => {
    pass.cancel = () => {
      interrupted = true;
      disarm();
      // Resolve even if exchange synchronously stops the device and throws
      // before wait() can attach its handlers. Null cannot be a signed frame.
      resolve(null);
    };
  });
  pass.arm = () => {
    const left = fresh.remaining();
    if (!(left > 0)) pass.cancel();
    else {
      const { cancel } = pass;
      timer = setTimeout(() => {
        timer = undefined; // It fired, so there is nothing left to clear.
        cancel();
      }, Math.ceil(left));
    }
  };
  if (pass.automatic) pass.arm();
  return {
    wait: reply => Promise.race([reply, interrupt]),
    live: () => !interrupted,
    dispose() {
      disarm();
      pass.arm = pass.cancel = undefined;
    },
  };
}

// Pin initial enrollment. Removal is allowed. Rebuild with a new generation
// to enroll or rotate keys.
function registry(devices, serverKey) {
  check(types.isMap(devices));
  const pins = new Map();
  const owners = new Set();
  for (const [owner, key] of devices) {
    check(id(owner) && !keyOf(key, 'public').equals(serverKey));
    const pin = key.export({ type: 'spki', format: 'der' }).toString('hex');
    check(!owners.has(pin));
    owners.add(pin);
    pins.set(owner, key);
  }
  return deviceId => {
    check(pins.has(deviceId) && devices.has(deviceId));
    for (const [owner, key] of devices) {
      check(pins.has(owner) && pins.get(owner).equals(keyOf(key, 'public')));
    }
    return pins.get(deviceId);
  };
}

export function createPeerServer(options) {
  try {
    const { serverId, storeId, generation, privateKey, devices, handle } = options;
    const context = scope(serverId, storeId, generation);
    const currentKey = registry(devices, createPublicKey(keyOf(privateKey, 'private')));
    check(typeof handle === 'function');
    const pending = new Map();
    const seen = new Map();

    return async function exchange(input) {
      try {
        const frame = snapshot(input);
        if (frame.type === 'hello') {
          const { deviceId, clientNonce, issuedAt } = frame;
          const now = Date.now();
          check(validNonce(clientNonce) && Number.isSafeInteger(issuedAt) &&
            issuedAt <= now && now - issuedAt < TTL);
          const hello = { ...context, deviceId, clientNonce, issuedAt, type: 'hello' };
          authenticate(currentKey(deviceId), frame, hello);
          for (const [token, entry] of pending) {
            if (!entry.fresh()) pending.delete(token);
          }
          // Keep the hello nonce through expiry even after consuming its challenge.
          for (const [token, expiry] of seen) {
            if (now >= expiry) seen.delete(token);
          }
          check(!seen.has(clientNonce) && seen.size < MAX_PENDING && pending.size < MAX_PENDING);
          seen.set(clientNonce, issuedAt + TTL);
          const challenge = nonce();
          const proof = { ...hello, type: 'challenge', challenge };
          pending.set(challenge, { proof, fresh: deadline() });
          return signed(privateKey, proof);
        }

        check(frame.type === 'commit' && validNonce(frame.challenge));
        const { proof, fresh } = pending.get(frame.challenge);
        // Consume synchronously before any handler invocation, even on failure.
        pending.delete(frame.challenge);
        check(fresh());
        const { deviceId } = proof;
        checkRequest(frame.request, deviceId);
        const commit = { ...proof, type: 'commit', requestDigest: digest(frame.request) };
        authenticate(currentKey(deviceId), frame, commit, ['request']);
        check(fresh() && Date.now() - proof.issuedAt < TTL);
        const response = snapshot(await handle(frame.request));
        currentKey(deviceId);
        check(fresh());
        const result = { ...commit, type: 'result', responseDigest: digest(response) };
        return { ...signed(privateKey, result), response };
      } catch {
        throw refused();
      }
    };
  } catch {
    throw refused();
  }
}

export function createPeerClient(options) {
  try {
    const { deviceId, serverId, storeId, generation, privateKey, serverKey, exchange } = options;
    const context = scope(serverId, storeId, generation);
    check(id(deviceId) && typeof exchange === 'function');
    check(!keyOf(serverKey, 'public').equals(createPublicKey(keyOf(privateKey, 'private'))));

    return async function transport(input, active = () => true, pass = undefined) {
      let watch;
      try {
        const request = snapshot(input);
        checkRequest(request, deviceId);
        const fresh = deadline();
        const hello = { ...context, deviceId, clientNonce: nonce(), issuedAt: Date.now(), type: 'hello' };
        check(active() === true);
        const greeting = signed(privateKey, hello);
        if (pass) {
          watch = watchExchange(pass, fresh);
          check(watch.live());
        }
        const challenge = exchange(greeting);
        const reply = snapshot(await (watch ? watch.wait(challenge) : challenge));
        check(validNonce(reply.challenge));
        const proof = { ...hello, type: 'challenge', challenge: reply.challenge };
        authenticate(serverKey, reply, proof);
        const commit = { ...proof, type: 'commit', requestDigest: digest(request) };
        // A stop during the challenge invalidates this request before disclosure.
        check(fresh() && active() === true && (!watch || watch.live()));
        const response = exchange({ ...signed(privateKey, commit), request });
        const result = snapshot(await (watch ? watch.wait(response) : response));
        const header = { ...commit, type: 'result', responseDigest: digest(result.response) };
        authenticate(serverKey, result, header, ['response']);
        check(fresh() && active() === true && (!watch || watch.live()));
        return result.response;
      } catch {
        throw refused();
      } finally {
        watch?.dispose();
      }
    };
  } catch {
    throw refused();
  }
}
