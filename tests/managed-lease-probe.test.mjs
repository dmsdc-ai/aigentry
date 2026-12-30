import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { startServer } from '../apps/server/main.mjs';
import { editorService, openDataStore } from '../apps/server/store-api.mjs';
import { matchesOfflineLease, openLocalDevice, openManagedLocalDevice } from '../modules/sync/local-device.mjs';

const change = { changeId: 'lease-save', source: 'current', kind: 'note', id: 'lease-note', base: 0,
  body: { title: 'Lease', project: 'demo', body: 'Synthetic detail', tags: '' } };
const delivery = { device: 'phone', ...change };
const pair = ({ snapshot, enqueue }) => Object.freeze({ snapshot, enqueue });

function fixture(t, ordinary = false) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'lease-probe-'));
  const data = join(root, 'data');
  const origin = openDataStore(data);
  const profile = { deviceId: 'phone', source: 'current', serverId: 'linux', storeId: 'journal', generation: 1 };
  const scope = Object.freeze({ ...profile, originStoreId: origin.storeId, user: 'synthetic',
    task: '1368', session: 'fake016', attempt: 1, purpose: 'offline-pending-only' });
  const handles = new Set();
  const dirs = [];
  let server, draining;
  t.after(async () => {
    try { await close(); } finally {
      for (const handle of handles) handle.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  function pin() {
    const directory = mkdtempSync(join(root, 'pin-'));
    dirs.push(directory);
    const { dev, ino } = statSync(directory, { bigint: true });
    return { directory, directoryId: dev + ':' + ino };
  }
  function open(local) {
    const options = { ...profile, ...pin(), initialize: true,
      privateKey: generateKeyPairSync('ed25519').privateKey,
      serverKey: generateKeyPairSync('ed25519').publicKey };
    const handle = local ? openLocalDevice(options) : openManagedLocalDevice(options,
      Object.freeze({ ...pin(), scopeId: 'fake016-1368-1', active: () => true,
        editorScope: Object.freeze({ ...scope }) }));
    handles.add(handle);
    return handle;
  }
  function close() {
    if (server && !draining) draining = new Promise((resolve, reject) =>
      server.close(error => error ? reject(error) : resolve()));
    return draining;
  }
  const handle = open(ordinary);
  const f = { origin, handle, open, close, calls: 0, allow: () => true,
    grant: { scope, device: pair(handle), authorize(actual, row) {
      if (!isDeepStrictEqual(actual, scope) || !isDeepStrictEqual(row, delivery)) return false;
      f.calls++;
      return f.allow();
    } },
    expire() {
      handle.close();
      handles.delete(handle);
      assert.equal(matchesOfflineLease(handle.snapshot, scope, handle.enqueue), false);
    },
    async start() {
      server = await startServer({ data, port: 0, editorIntent: Object.freeze(f.grant) });
    },
    async post() {
      const { address, port } = server.address();
      assert.equal(address, '127.0.0.1');
      const url = 'http://127.0.0.1:' + port;
      const response = await fetch(url + '/api/change', { method: 'POST', redirect: 'error',
        headers: { Origin: url, 'X-Aigentry': '1', 'Content-Type': 'application/json', Connection: 'close' },
        signal: AbortSignal.timeout(15000), body: JSON.stringify(change) });
      const text = await response.text();
      t.diagnostic(JSON.stringify({ status: response.status, approvals: f.calls,
        slots: origin.store.snapshot().slots, intents: origin.store.editorIntents().length }));
      return { status: response.status, text };
    },
    evidence() {
      return { store: origin.store.snapshot(), intents: origin.store.editorIntents(),
        files: dirs.map(dir => readdirSync(dir).sort().map(name => [name, readFileSync(join(dir, name))])) };
    },
    refused({ status, text }) {
      assert.ok(status >= 400 && status < 600, 'expected HTTP refusal, got ' + status);
      assert.ok(!text.includes(root));
      assert.doesNotMatch(text, /Synthetic detail|fake016|at .*\.mjs:/);
    },
  };
  return f;
}

// If an invalid grant reaches listen, record the actual save outcome too.
for (const [name, prepare] of [
  ['unflagged closed pair', f => f.expire()],
  ['unflagged managed snapshot with ordinary enqueue', f => {
    f.grant.device = pair({ snapshot: f.handle.snapshot, enqueue: f.open(true).enqueue });
  }],
  ['unflagged ordinary snapshot with managed enqueue', f => {
    f.grant.device = pair({ snapshot: f.open(true).snapshot, enqueue: f.handle.enqueue });
  }],
  ['unflagged managed pair without authorization', f => { delete f.grant.authorize; }],
  ['unflagged managed pair with wrong store', f => {
    f.grant.scope = Object.freeze({ ...f.grant.scope, originStoreId: 'other' });
  }],
  ['own undefined flag', f => { f.grant.managed = undefined; }],
  ['own false flag', f => { f.grant.managed = false; }],
  ['hidden true flag', f => { Object.defineProperty(f.grant, 'managed', { value: true }); }],
  ['flag accessor', (f, read) => {
    Object.defineProperty(f.grant, 'managed', { enumerable: true, get: read });
  }],
  ['unflagged authorization accessor', (f, read) => {
    Object.defineProperty(f.grant, 'authorize', { enumerable: true, get: read });
  }],
  ['unflagged managed enqueue beside snapshot accessor', (f, read) => {
    f.grant.device = Object.freeze({ get snapshot() { return read(); }, enqueue: f.handle.enqueue });
  }],
]) {
  test(name + ' refuses before listen', async t => {
    const f = fixture(t);
    let reads = 0;
    prepare(f, () => { reads++; return true; });
    const before = f.evidence();
    const listen = t.mock.method(Server.prototype, 'listen');
    let error, listens;
    try { await f.start(); } catch (cause) { error = cause; }
    finally { listens = listen.mock.callCount(); listen.mock.restore(); }
    if (!error) f.refused(await f.post());
    assert.equal(reads, 0);
    assert.equal(f.calls, 0);
    assert.deepEqual(f.evidence(), before);
    assert.ok(error instanceof Error);
    assert.equal(listens, 0);
  });
}

test('direct editor rejects an unflagged expired pair without returning a disabled editor', async t => {
  const f = fixture(t);
  f.expire();
  const before = f.evidence();
  await assert.rejects(async () => {
    const editor = await editorService(f.origin, Object.freeze(f.grant));
    if (editor) t.after(() => editor.stop());
  });
  assert.deepEqual(f.evidence(), before);
});

test('ordinary unflagged denial retains local-only saving', async t => {
  const f = fixture(t, true);
  f.allow = () => false;
  await f.start();
  assert.equal((await f.post()).status, 200);
  assert.ok(f.calls > 0);
  assert.equal(f.origin.store.snapshot().slots, 1);
  assert.deepEqual(f.origin.store.editorIntents(), []);
  assert.deepEqual((await f.handle.snapshot()).edits, []);
});

for (const revoke of [false, true]) {
  test('unflagged pending retry with ' + (revoke ? 'withdrawn' : 'current') + ' approval', async t => {
    const f = fixture(t);
    await f.start();
    const first = await f.post();
    assert.equal(first.status, 200);
    const { receipt } = JSON.parse(first.text);
    assert.equal(receipt.status, 'applied');
    assert.equal(receipt.durable, true);
    assert.equal(receipt.duplicate, false);
    assert.equal(receipt.slot, 1);
    assert.equal(receipt.changeId, change.changeId);
    assert.ok(f.calls > 0);
    const before = f.evidence();
    assert.equal(before.store.slots, 1);
    const marker = before.intents[0]?.marker;
    assert.match(marker, /^[a-f0-9]{64}$/);
    assert.deepEqual(before.intents, [{ marker, slot: 1, change }]);
    assert.deepEqual((await f.handle.snapshot()).edits, [{ status: 'pending', delivery }]);
    f.calls = 0;
    f.allow = () => !revoke;
    const retry = await f.post();
    if (revoke) f.refused(retry);
    else {
      assert.equal(retry.status, 200);
      assert.deepEqual(JSON.parse(retry.text).receipt, { ...receipt, duplicate: true });
    }
    assert.ok(f.calls > 0, 'retry skipped current approval');
    assert.deepEqual(f.evidence(), before);
  });
}

test('unflagged server close during first approval stops publication and drains', async t => {
  const f = fixture(t);
  await f.start();
  const before = f.evidence();
  let drain;
  f.allow = () => {
    drain = f.close();
    return true;
  };
  const result = await f.post();
  assert.ok(drain);
  await drain;
  f.refused(result);
  assert.deepEqual(f.evidence(), before);
});

test('unflagged device closed after listen cannot fall back to local publication', async t => {
  const f = fixture(t);
  await f.start();
  f.expire();
  const before = f.evidence();
  const result = await f.post();
  f.refused(result);
  assert.deepEqual(f.evidence(), before);
});
