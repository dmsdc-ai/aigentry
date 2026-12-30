import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { setImmediate as drain } from 'node:timers/promises';
import { createDeviceSync } from '../apps/server/device-sync.mjs';
import { openLocalDevice } from '../modules/sync/local-device.mjs';
import { createPeerServer } from '../modules/sync/peer-channel.mjs';
import { createCoordinator, __internals } from '../modules/sync/replica.mjs';

const edit = { changeId: 'e1', kind: 'note', id: 'n1', base: 0, body: { text: 'one' } };
const deviceId = 'phone';
const scope = { serverId: 'linux', storeId: 'journal', generation: 1 };

// The fixture uses synchronous storage and promise continuations only.
async function bounded(operation) {
  let result;
  operation.then(value => { result = { value }; }, error => { result = { error }; });
  await drain();
  assert.ok(result, 'operation still pending after draining microtasks');
  if ('error' in result) throw result.error;
  return result.value;
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function stalled(t) {
  const epoch = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: epoch });
  t.mock.method(performance, 'now', () => Date.now() - epoch);
  async function advanceTo(ms) {
    while (Date.now() - epoch < ms) {
      t.mock.timers.tick(1000);
      await drain();
    }
    assert.equal(Date.now() - epoch, ms);
  }

  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'sync-stalled-')));
  const release = deferred();
  let client, sync, saved;
  t.after(async () => {
    try { client?.close(); }
    finally {
      release.resolve();
      await drain();
      sync?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
  const { dev, ino } = statSync(directory, { bigint: true });
  const phone = generateKeyPairSync('ed25519');
  const server = generateKeyPairSync('ed25519');
  const coordinator = createCoordinator({
    store: {
      read: () => saved,
      commit(doc) { saved = structuredClone(doc); return 'synthetic-' + doc.seq; },
    },
    identities: [{ deviceId, source: 'current', verify: (payload, proof) =>
      verify(null, Buffer.from(__internals.canonical(payload)), phone.publicKey,
        Buffer.from(proof, 'base64')) }],
  });
  sync = createDeviceSync(directory, { coordinator });
  const peer = createPeerServer({ ...scope, privateKey: server.privateKey,
    devices: new Map([[deviceId, phone.publicKey]]), handle: sync });
  const frames = [];
  let hellos = 0, held = false;
  const config = { ...scope, deviceId, directory, directoryId: String(dev) + ':' + ino,
    privateKey: phone.privateKey, serverKey: server.publicKey, intervalMs: 1000,
    async exchange(frame) {
      frames.push(frame.type);
      if (frame.type !== 'hello') return peer(frame);
      if (++hellos === 1) throw Error('offline');
      if (hellos !== 2) return peer(frame);
      const reply = await peer(frame);
      held = true;
      await release.promise;
      held = false;
      return reply;
    } };
  client = openLocalDevice({ ...config, initialize: true });
  assert.equal(await bounded(client.start()), 'retry');
  await advanceTo(1000);
  assert.deepEqual(frames, ['hello', 'hello']);
  assert.equal(held, true);
  assert.equal(await bounded(client.enqueue(edit)), 'pending');

  async function state() {
    return { local: await bounded(client.snapshot()), changes: await bounded(client.changes()),
      remote: coordinator.snapshot() };
  }
  async function checkRecovery() {
    const before = await state();
    assert.equal(held, true);
    const pending = before.local.edits.filter(row => row.status === 'pending').length;
    t.diagnostic('pending edits at 35000 ms = ' + pending);
    const count = frames.length;
    release.resolve();
    await drain();
    assert.equal(held, false);
    assert.equal(pending, 0);
    assert.equal(before.local.edits.length, 1);
    const [row] = before.local.edits;
    assert.equal(row.status, 'committed');
    assert.equal(row.ack.changeId, edit.changeId);
    assert.equal(before.local.since, row.ack.seq);
    assert.deepEqual(before.changes.map(side => side.changeId), ['e1']);
    assert.equal(before.remote.entities.length, 1);
    const [entity] = before.remote.entities;
    assert.deepEqual(entity.body, edit.body);
    assert.deepEqual(entity.history, [{ revision: 1, changeId: 'e1', seq: row.ack.seq }]);
    assert.equal(frames.length, count);
    assert.deepEqual(await state(), before);
    client.stop();
    await advanceTo(70000);
    assert.equal(frames.length, count);
    assert.deepEqual(await state(), before);
  }
  return { client, frames, advanceTo, checkRecovery, reopen() {
    client.close();
    client = openLocalDevice({ ...config, initialize: false });
    return client;
  } };
}

test('stop and restart recover one edit while the second hello is still held', async t => {
  const f = await stalled(t);
  await f.advanceTo(32000);
  f.client.stop();
  const restart = f.client.start();
  restart.catch(() => {}); // Observe rejection immediately, check the result after sampling.
  await drain();
  await f.advanceTo(35000);
  await f.checkRecovery();
  assert.equal(await bounded(restart), 'ok');
});

test('a stopped device restores the pending edit and starts with the same peer', async t => {
  const f = await stalled(t);
  f.client.stop();
  const restored = f.reopen();
  await f.advanceTo(32000);
  assert.deepEqual(f.frames, ['hello', 'hello']);
  const { edits } = await bounded(restored.snapshot());
  assert.deepEqual(edits, [{ delivery: { device: deviceId, source: 'current', ...edit },
    status: 'pending' }]);
  assert.equal(await bounded(restored.start()), 'ok');
  await f.advanceTo(35000);
  await f.checkRecovery();
});

// A timeout the sync modules do not own, on the same mocked clock.
function unrelated(delay) {
  let fired = 0;
  setTimeout(() => { fired++; }, delay);
  return () => fired;
}

test('an unrelated timeout survives a fired retry', async t => {
  const f = await stalled(t);
  await f.advanceTo(31000); // The deadline has fired. Only its retry is left.
  assert.deepEqual(f.frames, ['hello', 'hello']);
  const fired = unrelated(1500);
  await f.advanceTo(32000);
  assert.deepEqual(f.frames, ['hello', 'hello', 'hello', 'commit', 'hello', 'commit']);
  assert.equal(fired(), 0);
  await f.advanceTo(33000);
  assert.equal(fired(), 1);
  await f.advanceTo(35000);
  await f.checkRecovery();
  assert.equal(fired(), 1);
});

test('an unrelated timeout survives a fired exchange deadline', async t => {
  const f = await stalled(t);
  const fired = unrelated(30500); // Due after the deadline and before its retry.
  let outcome;
  f.client.reconnect().then(status => { outcome = status; }, error => { outcome = error; });
  await f.advanceTo(30000);
  assert.equal(outcome, undefined);
  await f.advanceTo(31000);
  assert.equal(outcome, 'retry');
  assert.equal(fired(), 0);
  await f.advanceTo(32000);
  assert.equal(fired(), 1);
  await f.advanceTo(35000);
  await f.checkRecovery();
  assert.equal(fired(), 1);
});

test('a manual reconnect before start leaves an unrelated timeout alone', async t => {
  const f = await stalled(t);
  const restored = f.reopen();
  const fired = unrelated(1500);
  assert.equal(await bounded(restored.reconnect()), 'ok');
  const sent = ['hello', 'hello', 'hello', 'commit', 'hello', 'commit'];
  assert.deepEqual(f.frames, sent);
  await f.advanceTo(2000);
  assert.equal(fired(), 0);
  await f.advanceTo(3000);
  assert.equal(fired(), 1);
  await f.advanceTo(35000);
  assert.deepEqual(f.frames, sent); // Never started, so nothing polls.
  await f.checkRecovery();
  assert.equal(fired(), 1);
});
