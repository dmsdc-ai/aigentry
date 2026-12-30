import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeviceSync } from '../apps/server/device-sync.mjs';
import { createDeviceClient } from '../modules/sync/device-client.mjs';
import { createPeerClient, createPeerServer } from '../modules/sync/peer-channel.mjs';
import { createJournaledCoordinator, openJournal } from '../modules/sync/journal.mjs';
import { __internals } from '../modules/sync/replica.mjs';

const deviceId = 'phone', source = 'current';
const edit = { kind: 'note', id: 1, changeId: 'edit-1', base: 0, body: { title: 'synthetic' } };
const scope = { serverId: 'desktop', storeId: 'journal', generation: 1 };
const wire = value => JSON.parse(JSON.stringify(value));

async function fixture(t, { revoked = false, offline = false, badProof = false } = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'peer-retry-')));
  let active;
  t.after(() => {
    try { active?.close?.(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  const dir = join(root, 'device-sync');
  const phone = generateKeyPairSync('ed25519');
  const server = generateKeyPairSync('ed25519');
  const identity = { deviceId, source, revoked,
    publicKey: phone.publicKey.export({ type: 'spki', format: 'pem' }) };
  const frames = [], handled = [], results = [], consumed = [];
  let exchange, saved = null;
  function reopen() {
    active?.close?.();
    let config = { devices: [identity] };
    // Configured startup always drains the queue. Only this case needs injection.
    if (offline) {
      const { coordinator } = createJournaledCoordinator({ dir, identities: [{ ...identity,
        verify: (payload, proof) => verify(null, Buffer.from(__internals.canonical(payload)),
          phone.publicKey, Buffer.from(proof, 'base64')) }] });
      coordinator.goOffline();
      config = { coordinator };
    }
    const sync = createDeviceSync(root, config);
    active = sync;
    exchange = createPeerServer({ ...scope, privateKey: server.privateKey,
      devices: new Map([[deviceId, phone.publicKey]]),
      handle(request) {
        handled.push(request.op);
        return sync(request); // Keep metadata intact until peer validation.
      } });
  }
  reopen();
  const controls = {};
  const transport = createPeerClient({ ...scope, deviceId, privateKey: phone.privateKey,
    serverKey: server.publicKey, async exchange(frame) {
      frames.push(wire(frame));
      const reply = wire(await exchange(wire(frame)));
      if (frame.type === 'hello') await controls.onHello?.();
      else {
        results.push(reply.response);
        if (controls.drop) throw Error('lost signed result');
      }
      return reply;
    } });
  const client = createDeviceClient({ deviceId, source, transport,
    sign: bytes => sign(null, bytes, badProof ? server.privateKey : phone.privateKey).toString('base64'),
    state: { read: () => structuredClone(saved), write: doc => { saved = structuredClone(doc); } },
    consume: side => { consumed.push(side.changeId); } });
  await client.enqueue(edit);
  return { client, frames, handled, results, consumed, controls, reopen,
    history: () => openJournal(dir).store.snapshot().history,
    receipt: token => openJournal(dir).receipt(token),
    async checkSpent(commit) {
      assert.equal(commit.type, 'commit');
      const before = handled.length;
      await assert.rejects(exchange(wire(commit)), /Peer exchange refused/);
      assert.equal(handled.length, before);
    } };
}

test('lost push reply survives server reopen with original receipt and continued pull', async t => {
  const f = await fixture(t);
  const initial = f.history().length;
  f.controls.drop = true;
  assert.equal(await f.client.reconnect(), 'retry');
  const [original] = f.results;
  assert.equal(original.status, 'committed');
  assert.equal(original.ack.changeId, edit.changeId);
  assert.ok(f.receipt(original.ack.commit));
  const committed = f.history();
  assert.equal(committed.length, initial + 1);
  assert.equal((await f.client.snapshot()).edits[0].status, 'pending');
  assert.deepEqual(f.handled, ['push']);
  await f.checkSpent(f.frames[1]);

  f.controls.drop = false;
  f.reopen();
  const status = await f.client.reconnect();
  assert.deepEqual(f.frames[3].request, f.frames[1].request);
  assert.notEqual(f.frames[3].challenge, f.frames[1].challenge);
  await f.checkSpent(f.frames[3]);
  assert.deepEqual(f.history(), committed);
  assert.equal(status, 'ok');
  assert.deepEqual(f.results[1], { ...original, replayed: true });
  assert.deepEqual(f.handled, ['push', 'push', 'pull']);
  assert.deepEqual(f.consumed, [edit.changeId]);
  const state = await f.client.snapshot();
  assert.equal(state.edits[0].status, 'committed');
  assert.equal(state.since, original.ack.seq);
});

test('configured revocation returns authenticated quarantine and blocks later sends', async t => {
  const f = await fixture(t, { revoked: true });
  const before = f.history();
  const status = await f.client.reconnect();
  await f.checkSpent(f.frames[1]);
  assert.deepEqual(f.history(), before);
  assert.equal(status, 'quarantined');
  assert.equal(f.results[0].reason, 'revoked-device');
  assert.equal(f.results[0].ack, null);
  const state = await f.client.snapshot();
  assert.equal(state.blocked, true);
  assert.equal(state.edits[0].status, 'quarantined');
  assert.equal(await f.client.reconnect(), 'quarantined');
  assert.equal(f.frames.length, 2);
});

test('invalid inner proof consumes challenge without signed quarantine or write', async t => {
  const f = await fixture(t, { badProof: true });
  const before = f.history();
  assert.equal(await f.client.reconnect(), 'retry');
  assert.deepEqual(f.handled, ['push']);
  await f.checkSpent(f.frames[1]);
  assert.deepEqual(f.results, []);
  assert.deepEqual(f.history(), before);
  const state = await f.client.snapshot();
  assert.equal(state.blocked, false);
  assert.equal(state.edits[0].status, 'pending');
});

test('duplicate offline push stays queued without another journal entry', async t => {
  const f = await fixture(t, { offline: true });
  assert.equal(await f.client.reconnect(), 'queued');
  const before = f.history();
  const status = await f.client.reconnect();
  assert.deepEqual(f.history(), before);
  assert.equal(status, 'queued');
  assert.deepEqual(f.results.filter(r => r.duplicate), [
    { status: 'queued', changeId: edit.changeId, duplicate: true, ack: null } ]);
  assert.equal((await f.client.snapshot()).edits[0].status, 'pending');
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('stop while a valid hello reply is in flight prevents commit disclosure', async t => {
  const f = await fixture(t);
  const before = f.history();
  const arrived = deferred(), release = deferred();
  f.controls.onHello = () => { arrived.resolve(); return release.promise; };
  const pending = f.client.reconnect();
  await arrived.promise;
  f.client.stop();
  release.resolve();
  assert.equal(await pending, 'stopped');
  assert.deepEqual(f.frames.map(frame => frame.type), ['hello']);
  assert.equal(Object.hasOwn(f.frames[0], 'request'), false);
  assert.deepEqual(f.handled, []);
  assert.deepEqual(f.history(), before);
  assert.equal((await f.client.snapshot()).edits[0].status, 'pending');
});
