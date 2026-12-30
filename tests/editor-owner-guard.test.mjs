import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createDeviceSync } from '../apps/server/device-sync.mjs';
import { openDataStore } from '../apps/server/store-api.mjs';
import { enrollEditorWindow as enroll, receiveEnrolledWindow as receive,
  revokeEditorWindow as revoke } from '../modules/sync/device-cli.mjs';
import { openJournal } from '../modules/sync/journal.mjs';
import { openLocalDevice } from '../modules/sync/local-device.mjs';
import { createPeerServer } from '../modules/sync/peer-channel.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const read = path => readFileSync(path, 'utf8');
const pin = path => {
  const { dev, ino, birthtimeNs } = lstatSync(path, { bigint: true });
  return [dev, ino, birthtimeNs].join(':');
};
const directoryId = path => pin(path).split(':', 2).join(':');
function freeze(value) {
  if (value && typeof value === 'object') Object.values(value).forEach(freeze);
  return Object.freeze(value);
}

async function fixture(t, ttl = 60000) {
  assert.ok(process.getuid() !== 0 && process.getuid() === process.geteuid());
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'owner-guard-'));
  const original = pin(root);
  let service;
  t.after(() => {
    try { service?.close(); }
    finally {
      assert.ok(pin(root) === original);
      rmSync(root, { recursive: true });
    }
  });
  const control = mkdtempSync(join(root, 'control-'));
  const ledger = mkdtempSync(join(control, 'ledger-'));
  const server = mkdtempSync(join(root, 'server-'));
  const editor = openDataStore(join(root, 'editor'));
  const target = { serverId: 'linux', storeId: 'journal', generation: 1 };
  const keys = generateKeyPairSync('ed25519');
  const devices = new Map();
  function provision(deviceId) {
    const directory = mkdtempSync(join(root, deviceId));
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    devices.set(deviceId, publicKey);
    const options = { ...target, deviceId, source: 'current', directory,
      directoryId: directoryId(directory), privateKey, serverKey: keys.publicKey };
    openLocalDevice({ ...options, initialize: true }).close();
    return options;
  }
  const linux = provision('linux-editor'), mac = provision('mac');
  const pem = key => key.export({ type: 'spki', format: 'pem' });
  const registry = Array.from(devices, ([deviceId, key]) =>
    ({ deviceId, source: 'current', publicKey: pem(key) }));
  const serverScope = { ...target, privateKey: keys.privateKey };
  service = createDeviceSync(server, { devices: registry },
    { scope: serverScope, directoryId: directoryId(server), initialize: true });
  const respond = createPeerServer({ ...serverScope, devices, handle: request => service(request) });
  const edits = [
    { kind: 'task', id: 'item-one', changeId: 'save-one',
      body: { title: 'Pack', project: 'demo', status: 'todo', priority: 'mid', note: '' } },
    { kind: 'note', id: 'item-two', changeId: 'save-two',
      body: { title: 'Route', project: 'demo', body: 'Bring maps', tags: '' } },
  ];
  const sender = openLocalDevice(linux);
  try {
    for (const edit of edits) assert.equal(await sender.enqueue({ ...edit, base: 0 }), 'pending');
  } finally { sender.close(); }
  const connected = openLocalDevice({ ...linux, exchange: respond });
  try { assert.equal(await connected.reconnect(), 'ok'); }
  finally { connected.close(); }
  const journal = openJournal(join(server, 'device-sync'), undefined, 'existing');
  const doc = journal.read();
  assert.equal(doc.seq, 4);
  const receipts = [3, 4].map(seq => journal.receipt(journal.tokenForSeq(seq)));
  assert.ok(receipts.every(Boolean));
  const changes = edits.map(({ kind, id, changeId, body }, i) => ({
    key: 'current/' + kind + '/s:' + id, source: 'current', kind, id, body,
    changeId, seq: i + 3, revision: 1,
  }));
  const roots = [control, ledger, editor.root, editor.store.dir, mac.directory, server]
    .map(path => [path, pin(path)]);
  const scope = { ...target, deviceId: 'mac', source: 'current', originStoreId: editor.storeId,
    user: 'synthetic', task: '1368', session: 'fake024', attempt: 1, purpose: 'approved-pull-only' };
  const state = join(mac.directory, 'state.json');
  const initial = sha(read(state));
  const epoch = randomUUID();
  const proof = sha(JSON.stringify([epoch, registry, pem(keys.publicKey), roots, doc,
    receipts, journal.store.snapshot().history, initial, editor.store.snapshot(), changes]));
  const window = { operationId: randomUUID(), expiresAt: Date.now() + ttl, since: 0, cursor: 4, changes };
  const binding = freeze({ roots, epoch, proof, scope, window });
  const path = name => join(ledger, sha(window.operationId) + '.' + name);
  const bytes = JSON.stringify(binding);
  const permit = JSON.stringify([1, Buffer.byteLength(bytes), sha(bytes)]);
  const events = { claims: 0, frames: 0, writes: 0, phases: [] };
  const rights = { issuer: true, stop: false, deny: '', failAttach: false };
  let receipt, grant, handoff;
  function authorize(phase, actual, ticket, handle, candidate) {
    events.phases.push(phase);
    if (!rights.issuer || actual !== binding || phase === rights.deny) return false;
    if (phase === 'issue') return ticket === null && !handle && !candidate && !rights.stop;
    if (!receipt || ticket !== receipt) return false;
    if (phase === 'revoke') return rights.stop && !handle && !candidate;
    return ['claim', 'consume', 'activate', 'live', 'complete'].includes(phase) &&
      !rights.stop && handle === editor && candidate === grant && !!grant;
  }
  function attach(fn) {
    if (rights.failAttach || handoff || typeof fn !== 'function') return false;
    handoff = fn;
    return true;
  }
  function issue() {
    receipt = enroll(binding, authorize);
    assert.equal(typeof receipt, 'string', 'legitimate enrollment required');
    assert.equal(receipt, pin(path('issued')));
    assert.equal(read(path('issued')), permit);
    assert.equal(lstatSync(path('issued')).mode & 0o7777, 0o600);
    assert.deepEqual(readdirSync(ledger), [sha(window.operationId) + '.issued']);
    return Object.freeze({ binding, receipt, authorize, attach });
  }
  async function attempt(anchor) {
    // Reopen real handles and reset volatile custody on every invocation.
    let claimed = false, busy = false;
    handoff = undefined;
    const device = openLocalDevice({ ...mac, exchange(frame) {
      events.frames++;
      return handoff(() => respond(frame));
    } });
    function live(actual) { return actual === grant && claimed && !rights.stop && rights.issuer; }
    const owner = Object.freeze({
      claim(actual) {
        events.claims++;
        if (actual !== grant || claimed || !existsSync(path('spent'))) return false;
        claimed = true;
        return true;
      },
      live,
      runIfCurrent(actual, effect) {
        if (!live(actual) || busy) return false;
        busy = true;
        events.writes++;
        try { return effect() === true && live(actual); }
        finally { busy = false; }
      },
    });
    grant = Object.freeze({ device, scope, window, owner });
    try { return await receive(editor, grant, anchor); }
    finally { device.close(); grant = undefined; }
  }
  async function refused(anchor) {
    const before = [events.claims, events.frames, events.writes];
    assert.equal(await attempt(anchor), false);
    assert.deepEqual([events.claims, events.frames, events.writes], before);
    assert.equal(sha(read(state)), initial);
    assert.equal(openDataStore(editor.root).store.snapshot().slots, 0);
  }
  return { binding, authorize, issue, attempt, refused, events, rights, ledger, path, permit, mac, editor };
}

class ExpiryTimeout extends Error {}

function guard(name, check, ttl) {
  test('editor owner / ' + name, async t => {
    try { await check(await fixture(t, ttl)); }
    catch (error) {
      if (error instanceof ExpiryTimeout) throw error;
      const line = error?.stack?.match(/editor-owner-guard\.test\.mjs:(\d+)/)?.[1];
      assert.fail('guard check failed at line ' + (line ?? 'unknown'));
    }
  });
}

guard('signed success, durable completion and replay refusal', async f => {
  const anchor = f.issue();
  assert.equal(await f.attempt(anchor), true);
  assert.equal(f.events.claims, 1);
  assert.equal(f.events.frames, 2);
  assert.equal(f.events.writes, 4);
  const spent = read(f.path('spent'));
  assert.equal(JSON.parse(spent)[0], f.permit);
  assert.equal(read(f.path('finished')), spent);
  assert.equal(existsSync(f.path('lock')), false);
  const snapshot = () => openDataStore(f.editor.root).store.snapshot();
  const saved = snapshot();
  assert.equal(saved.slots, 2);
  assert.deepEqual(saved.history.map(row => row.changeId), ['save-one', 'save-two']);
  const device = openLocalDevice(f.mac);
  try {
    assert.equal((await device.snapshot()).since, 4);
    assert.deepEqual(await device.changes(), f.binding.window.changes);
  } finally { device.close(); }
  assert.equal(await f.attempt(anchor), false);
  assert.deepEqual(snapshot(), saved);
  assert.deepEqual([f.events.claims, f.events.frames, f.events.writes], [1, 2, 4]);
  assert.equal(read(f.path('spent')), spent);
});

guard('only explicit synchronous issue authority', f => {
  for (const fn of [undefined, () => false, () => 1, async () => true,
    () => Promise.resolve(true), () => { throw Error('denied'); }, new Proxy(f.authorize, {})]) {
    assert.equal(enroll(f.binding, fn), false);
  }
  assert.deepEqual(readdirSync(f.ledger), []);
  f.issue();
  assert.equal(enroll(f.binding, f.authorize), false);
  assert.equal(read(f.path('issued')), f.permit);
});

guard('invalid epochs, proof and mutable or accessor fields', f => {
  const b = f.binding;
  let reads = 0;
  const invalid = ['', 'a/b', 'x ', '.epoch', 'x'.repeat(129), 1, null]
    .map(epoch => Object.freeze({ ...b, epoch }));
  invalid.push({ ...b }, Object.freeze({ ...b, proof: 'z'.repeat(64) }),
    Object.freeze({ ...b, scope: { ...b.scope } }),
    Object.freeze({ ...b, roots: [...b.roots] }),
    Object.freeze({ ...b, get epoch() { reads++; return b.epoch; } }));
  const changes = structuredClone(b.window.changes);
  freeze(changes[0]);
  Object.freeze(changes[1]);
  invalid.push(Object.freeze({ ...b, window: Object.freeze({ ...b.window, changes: Object.freeze(changes) }) }));
  for (const candidate of invalid) {
    let called = false;
    assert.equal(enroll(candidate, () => { called = true; return false; }), false);
    assert.equal(called, false);
  }
  assert.equal(reads, 0);
  assert.deepEqual(readdirSync(f.ledger), []);
  f.issue();
});

guard('issuer lost, receipt mismatch and mutable anchor', async f => {
  const anchor = f.issue();
  f.rights.issuer = false;
  await f.refused(anchor);
  assert.ok(f.events.phases.includes('claim'));
  f.rights.stop = true;
  assert.equal(revoke(anchor), false);
  f.rights.issuer = true;
  f.rights.stop = false;
  for (const bad of [{ ...anchor }, Object.freeze({ ...anchor, receipt: pin(f.ledger) })]) {
    await f.refused(bad);
    f.rights.stop = true;
    assert.equal(revoke(bad), false);
    f.rights.stop = false;
  }
  assert.equal(readdirSync(f.ledger).length, 1);
  assert.equal(await f.attempt(anchor), true);
});

for (const mode of ['bytes', 'inode', 'ledger', 'control']) {
  guard('refuse changed ' + mode, async f => {
    const anchor = f.issue();
    const issued = f.path('issued');
    if (mode === 'bytes') writeFileSync(issued, f.permit.replace('[1,', '[2,'));
    else if (mode === 'inode') {
      renameSync(issued, issued + '.saved');
      writeFileSync(issued, f.permit, { flag: 'wx', mode: 0o600 });
    } else {
      const dir = f.binding.roots[mode === 'control' ? 0 : 1][0];
      renameSync(dir, dir + '.saved');
      mkdirSync(dir, { mode: 0o700 });
      if (mode === 'control') renameSync(join(dir + '.saved', readdirSync(dir + '.saved')[0]), f.ledger);
      else renameSync(join(dir + '.saved', readdirSync(dir + '.saved')[0]), issued);
    }
    await f.refused(anchor);
    f.rights.stop = true;
    assert.equal(revoke(anchor), false);
    for (const name of ['spent', 'finished', 'revoked']) assert.equal(existsSync(f.path(name)), false);
  });
}

for (const expired of [false, true]) {
  guard('revoke ' + (expired ? 'after' : 'before') + ' expiry', async f => {
    const anchor = f.issue();
    const expiry = f.binding.window.expiresAt;
    if (expired) {
      // Allow twice the 1 s fixture TTL, even if wall time stops advancing.
      const deadline = performance.now() + 2000;
      while (true) {
        const remaining = expiry - Date.now();
        if (remaining <= 0) break;
        const budget = deadline - performance.now();
        if (budget <= 0) throw new ExpiryTimeout('Timed out waiting for expiry after 2000 ms');
        await delay(Math.min(remaining, budget));
      }
    }
    assert.equal(Date.now() >= expiry, expired);
    f.rights.stop = true;
    assert.equal(revoke(anchor), true);
    assert.equal(read(f.path('revoked')), f.permit);
    assert.equal(revoke(anchor), false);
    // Fresh volatile state must still respect the permanent local marker.
    f.rights.stop = false;
    await f.refused(anchor);
    assert.equal(existsSync(f.path('spent')), false);
    assert.equal(read(f.path('revoked')), f.permit);
  }, expired ? 1000 : 60000);
}

guard('expired issue leaves no permit', async f => {
  assert.equal(enroll(f.binding, f.authorize), false);
  assert.equal(existsSync(f.path('issued')), false);
}, -1000);

guard('occupied gate survives receive and contested revocation', async f => {
  const anchor = f.issue();
  const lock = f.path('lock'), token = randomUUID();
  writeFileSync(lock, token, { mode: 0o600, flag: 'wx' });
  const held = pin(lock);
  await f.refused(anchor);
  assert.equal(existsSync(f.path('spent')), false);
  f.rights.stop = true;
  assert.equal(revoke(anchor), false);
  assert.equal(read(f.path('revoked')), f.permit);
  assert.equal(pin(lock), held);
  assert.equal(read(lock), token);
});

for (const phase of ['consume', 'activate', 'attach']) {
  guard('failure at ' + phase + ' stays fenced', async f => {
    const anchor = f.issue();
    f.rights.deny = phase;
    f.rights.failAttach = phase === 'attach';
    assert.equal(await f.attempt(anchor), false);
    assert.ok(f.events.phases.includes(phase === 'attach' ? 'activate' : phase));
    assert.equal(f.events.claims, Number(phase === 'attach'));
    assert.equal(f.events.frames + f.events.writes, 0);
    const lock = pin(f.path('lock'));
    assert.equal(existsSync(f.path('spent')), phase !== 'consume');
    f.rights.deny = '';
    f.rights.failAttach = false;
    await f.refused(anchor);
    assert.equal(pin(f.path('lock')), lock);
    assert.equal(existsSync(f.path('finished')), false);
  });
}

guard('spent operation alone prevents admission on pristine stores', async f => {
  const anchor = f.issue();
  const spent = JSON.stringify([f.permit, randomUUID()]);
  writeFileSync(f.path('spent'), spent, { flag: 'wx', mode: 0o600 });
  await f.refused(anchor);
  assert.ok(f.events.phases.includes('claim'));
  assert.equal(read(f.path('spent')), spent);
  assert.equal(existsSync(f.path('finished')), false);
});

// Match store-api.mjs validBinding before creating a durable permit.
for (const field of ['attempt', 'generation']) {
  guard('reject numeric text for ' + field + ' before issue', f => {
    const candidate = freeze({ ...f.binding, scope: { ...f.binding.scope, [field]: '1' } });
    let consulted = false;
    const result = enroll(candidate, (phase, actual, receipt) => {
      consulted = true;
      return phase === 'issue' && actual === candidate && receipt === null;
    });
    assert.equal(result, false);
    assert.equal(consulted, false);
    assert.deepEqual(readdirSync(f.ledger), []);
    f.issue();
  });
}
