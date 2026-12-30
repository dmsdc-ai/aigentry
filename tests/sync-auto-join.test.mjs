import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { setImmediate as drain } from 'node:timers/promises';
import { createDeviceSync } from '../apps/server/device-sync.mjs';
import { openLocalDevice } from '../modules/sync/local-device.mjs';
import { createPeerServer } from '../modules/sync/peer-channel.mjs';
import { createCoordinator } from '../modules/sync/replica.mjs';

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

// These synthetic push and pull payloads contain only plain objects and scalars.
function signedPayload(payload) {
  return JSON.stringify(payload, (_, value) => value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
    : value);
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function fixture(t, gates) {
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

  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'sync-join-')));
  let commits = 0;
  let client, sync, saved;
  t.after(async () => {
    try { client?.close(); }
    finally {
      for (const gate of gates) gate.resolve();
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
      commit(doc) { commits++; saved = structuredClone(doc); return 'synthetic-' + doc.seq; },
    },
    identities: [{ deviceId, source: 'current', verify: (payload, proof) =>
      verify(null, Buffer.from(signedPayload(payload)), phone.publicKey,
        Buffer.from(proof, 'base64')) }],
  });
  sync = createDeviceSync(directory, { coordinator });
  const peer = createPeerServer({ ...scope, privateKey: server.privateKey,
    devices: new Map([[deviceId, phone.publicKey]]), handle: sync });
  const frames = [];
  let hellos = 0, held = 0;
  const config = { ...scope, deviceId, directory, directoryId: String(dev) + ':' + ino,
    privateKey: phone.privateKey, serverKey: server.publicKey, intervalMs: 1000,
    async exchange(frame) {
      frames.push(frame.type === 'commit' ? frame.request.op : frame.type);
      if (frame.type !== 'hello') return peer(frame);
      const gate = gates[hellos++];
      if (!gate) return peer(frame);
      const reply = await peer(frame);
      held++;
      try {
        await gate.promise;
        return reply;
      } finally {
        held--;
      }
    } };
  client = openLocalDevice({ ...config, initialize: true });
  assert.equal(await bounded(client.enqueue(edit)), 'pending');
  assert.deepEqual(frames, []);

  async function state() {
    return { local: await bounded(client.snapshot()), changes: await bounded(client.changes()),
      remote: coordinator.snapshot() };
  }

  function writes() {
    const files = readdirSync(directory).sort().map(name => {
      const { ino, mtimeNs, ctimeNs } = statSync(join(directory, name), { bigint: true });
      return { name, ino, mtimeNs, ctimeNs };
    });
    return { commits, files };
  }
  return { client, frames, advanceTo, state, writes, held: () => held };
}

async function stalled(t) {
  const release = deferred();
  const { client, frames, advanceTo, state, held } = await fixture(t, [release]);
  let settled = false;
  const manual = client.reconnect();
  manual.then(() => { settled = true; }, () => { settled = true; });
  await drain();

  function assertWaiting() {
    assert.equal(held(), 1);
    assert.equal(settled, false, 'manual reconnect settled before the reply');
    assert.deepEqual(frames, ['hello']);
  }
  assertWaiting();

  async function reply() {
    release.resolve();
    await drain();
    assert.equal(held(), 0);
  }

  async function start() {
    const started = client.start();
    started.catch(() => {}); // Check both promises after releasing the reply.
    await drain();
    assertWaiting();
    return async () => {
      await reply();
      await bounded(Promise.all([manual, started]));
    };
  }
  return { client, frames, manual, advanceTo, assertWaiting, state, reply, start,
    isHeld: () => held() === 1 };
}

test('start joins a manual hello and recovers before its late reply', async t => {
  const f = await stalled(t);
  const finish = await f.start();
  await f.advanceTo(29000);
  f.assertWaiting();
  await f.advanceTo(35000);
  assert.equal(f.isHeld(), true);
  const before = await f.state();
  const { edits, since } = before.local;
  assert.equal(edits.length, 1);
  assert.equal(edits[0].status, 'committed', 'automatic recovery stalled behind manual hello');
  assert.equal(edits[0].ack.changeId, edit.changeId);
  assert.equal(since, edits[0].ack.seq);
  assert.deepEqual(before.changes.map(side => side.changeId), [edit.changeId]);
  assert.equal(before.remote.entities.length, 1);
  const [entity] = before.remote.entities;
  assert.deepEqual(entity.body, edit.body);
  assert.deepEqual(entity.history, [{ revision: 1, changeId: edit.changeId, seq: since }]);
  assert.equal(f.frames.filter(op => op === 'push').length, 1);

  const sent = [...f.frames];
  await finish();
  assert.deepEqual(f.frames, sent);
  assert.deepEqual(await f.state(), before);
  f.client.stop();
  await f.advanceTo(70000);
  assert.deepEqual(f.frames, sent);
  assert.deepEqual(await f.state(), before);
});

test('manual reconnect waits past expiry and rejects stale data only on receipt', async t => {
  const f = await stalled(t);
  const before = await f.state();
  assert.deepEqual(before.local.edits.map(row => row.status), ['pending']);
  await f.advanceTo(70000);
  f.assertWaiting();
  assert.deepEqual(await f.state(), before);
  await f.reply();
  assert.equal(await bounded(f.manual), 'retry');
  assert.deepEqual(f.frames, ['hello']);
  assert.deepEqual(await f.state(), before);
});

test('stop during a joined hello prevents a still-fresh reply from sending data', async t => {
  const f = await stalled(t);
  const before = await f.state();
  const finish = await f.start();
  f.client.stop();
  await finish();
  await f.advanceTo(35000);
  assert.deepEqual(f.frames, ['hello']);
  assert.deepEqual(await f.state(), before);
});

test('a late rejection after restart leaves the replacement hello pending', async t => {
  const prior = deferred();
  const replacement = deferred();
  const f = await fixture(t, [prior, replacement]);
  const before = await f.state();
  const writes = f.writes();
  const unhandled = [];
  const record = reason => unhandled.push(reason);
  process.on('unhandledRejection', record);
  t.after(() => process.off('unhandledRejection', record));

  const first = f.client.start();
  await drain();
  assert.equal(f.held(), 1);
  f.client.stop();
  const restarted = f.client.start();
  let settled = false;
  restarted.then(() => { settled = true; }, () => { settled = true; });
  assert.equal(await bounded(first), 'stopped');
  assert.equal(f.held(), 2);
  assert.deepEqual(f.frames, ['hello', 'hello']);
  assert.equal(settled, false);

  prior.reject(new Error('late exchange failure'));
  await drain();
  // A reconnect must still join the replacement, even across a retry interval.
  const joined = f.client.reconnect();
  await f.advanceTo(2000);
  assert.equal(f.held(), 1);
  assert.equal(settled, false);
  assert.deepEqual(f.frames, ['hello', 'hello']);
  assert.deepEqual(await f.state(), before);
  assert.deepEqual(f.writes(), writes);
  assert.deepEqual(unhandled, []);

  replacement.resolve();
  assert.deepEqual(await bounded(Promise.all([restarted, joined])), ['ok', 'ok']);
  assert.equal(f.held(), 0);
  assert.deepEqual(f.frames, ['hello', 'hello', 'push', 'hello', 'pull']);
  const recovered = await f.state();
  assert.deepEqual(recovered.local.edits.map(row => row.status), ['committed']);
  assert.equal(recovered.local.edits[0].ack.changeId, edit.changeId);
  assert.equal(recovered.local.since, recovered.local.edits[0].ack.seq);
  assert.deepEqual(recovered.changes.map(side => side.changeId), [edit.changeId]);
  assert.equal(recovered.remote.entities.length, 1);
  assert.deepEqual(recovered.remote.entities[0].history,
    [{ revision: 1, changeId: edit.changeId, seq: recovered.local.since }]);
  f.client.stop();
  const after = f.writes();
  await f.advanceTo(35000);
  assert.deepEqual(f.frames, ['hello', 'hello', 'push', 'hello', 'pull']);
  assert.deepEqual(await f.state(), recovered);
  assert.deepEqual(f.writes(), after);
  assert.deepEqual(unhandled, []);
});
