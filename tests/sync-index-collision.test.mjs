import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeviceSync } from '../apps/server/device-sync.mjs';
import { safeSyncData } from '../modules/sync/device-client.mjs';
import { createJournaledCoordinator, openJournal } from '../modules/sync/journal.mjs';
import { __internals } from '../modules/sync/replica.mjs';

const { canonical, proofPayload, pullPayload } = __internals;
const collision = 'redential'; // The internal c: prefix makes this normalize to credential.

function fixture(t) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'sync-index-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const device = 'writer', source = 'current';
  const entry = { deviceId: device, source, publicKey: publicKey.export({ type: 'spki', format: 'pem' }) };
  const bytes = payload => Buffer.from(canonical(payload));
  const proof = payload => sign(null, bytes(payload), privateKey).toString('base64');
  const identity = { ...entry, verify: (payload, signature) =>
    verify(null, bytes(payload), publicKey, Buffer.from(signature, 'base64')) };
  function edit(changeId, body = { title: 'first' }, base = 0) {
    const delivery = { device, source, kind: 'note', id: 1, base, changeId, body };
    return { ...delivery, proof: proof(proofPayload(delivery)) };
  }
  const query = { device, since: 0, proof: proof(pullPayload(device, 0)) };
  return { root, entry, edit, query,
    boot: () => createJournaledCoordinator({ dir: root, identities: [identity] }) };
}

for (const id of ['ordinary', collision]) {
  test('signed commit and original receipt survive restart for ' + id, async t => {
    const { root, entry, edit, query } = fixture(t);
    const open = () => createDeviceSync(root, { devices: [entry] });
    const journal = () => openJournal(join(root, 'device-sync'));
    let send = open();
    try {
      const push = () => send({ op: 'push', delivery: edit(id) });
      const result = await push();
      assert.equal(result.status, 'committed');
      assert.equal(result.ack.changeId, id);
      const receipt = journal().receipt(result.ack.commit);
      assert.equal(receipt?.durable, true);
      const before = journal().store.snapshot().slots;
      for (const restart of [false, true]) {
        if (restart) {
          send.close();
          send = open();
        }
        const retry = await push();
        assert.equal(retry.replayed, true);
        assert.deepEqual(retry.ack, result.ack);
        assert.deepEqual(journal().receipt(retry.ack.commit), receipt);
        const pulled = await send({ op: 'pull', query });
        assert.equal(pulled.status, 'ok');
        assert.deepEqual(pulled.changes.map(c => [c.changeId, c.body]), [[id, { title: 'first' }]]);
        assert.equal(journal().store.snapshot().slots, before);
      }
    } finally {
      send.close();
    }
  });
}

test('private bodies cannot reserve the colliding ID or override replay decisions', async t => {
  const { root, entry, edit, query } = fixture(t);
  const send = createDeviceSync(root, { devices: [entry] });
  try {
    const push = body => send({ op: 'push', delivery: edit(collision, body) });
    const slots = () => openJournal(join(root, 'device-sync')).store.snapshot().slots;
    const before = slots();
    const privateBody = { items: [{ credential: 'synthetic' }] };
    for (const body of [privateBody, { changes: { 'c:redential': 'synthetic' } }]) {
      const denied = await push(body);
      assert.equal(denied.status, 'rejected');
      assert.equal(denied.reason, 'invalid-body');
      assert.equal(denied.ack, null);
      assert.equal(slots(), before);
    }
    const clean = await push();
    assert.equal(clean.status, 'committed');
    const after = slots();
    const changed = await push(privateBody);
    assert.equal(changed.status, 'quarantined');
    assert.equal(changed.reason, 'tampered-replay');
    assert.equal(changed.ack, null);
    assert.equal(slots(), after);
    const pulled = await send({ op: 'pull', query });
    assert.deepEqual(pulled.changes.map(c => c.body), [{ title: 'first' }]);
  } finally {
    send.close();
  }
});

test('offline collision drains once after restart and survives a later revision', t => {
  const { boot, edit } = fixture(t);
  const first = boot().coordinator;
  first.goOffline();
  const queued = first.push(edit(collision));
  assert.equal(queued.status, 'queued');
  assert.equal(queued.ack, null);
  const next = boot().coordinator;
  assert.equal(next.isOnline(), false);
  assert.deepEqual(next.pending().map(p => p.changeId), [collision]);
  assert.equal(next.push(edit(collision)).duplicate, true);
  const { flushed, heldCount } = next.reconnect();
  assert.equal(heldCount, 0);
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].status, 'committed');
  assert.equal(flushed[0].ack.changeId, collision);
  assert.equal(next.push(edit('later', { title: 'second' }, 1)).revision, 2);
  const { coordinator, journal } = boot();
  assert.deepEqual(coordinator.pending(), []);
  assert.deepEqual(coordinator.reconnect().flushed, []);
  const retry = coordinator.push(edit(collision));
  assert.equal(retry.replayed, true);
  assert.deepEqual(retry.ack, flushed[0].ack);
  assert.equal(journal.receipt(retry.ack.commit)?.durable, true);
  const [entity] = coordinator.snapshot().entities;
  assert.deepEqual(entity.history.map(h => h.changeId), [collision, 'later']);
  assert.deepEqual(entity.body, { title: 'second' });
});

test('checkpoint preserves the colliding retained side and its original receipt', t => {
  const { boot, edit, query } = fixture(t);
  const { coordinator, journal } = boot();
  assert.equal(coordinator.push(edit('head')).status, 'committed');
  const stale = edit(collision, { title: 'other side' });
  const conflict = coordinator.push(stale);
  assert.equal(conflict.status, 'conflict');
  assert.equal(conflict.retainedChangeId, collision);
  assert.equal(coordinator.push(edit('advance', { title: 'latest' }, 1)).revision, 2);
  assert.equal(journal.store.compact().compacted, true);
  const restored = boot();
  const retry = restored.coordinator.push(stale);
  assert.equal(retry.status, 'conflict');
  assert.equal(retry.replayed, true);
  assert.deepEqual(retry.ack, conflict.ack);
  assert.equal(restored.journal.receipt(retry.ack.commit)?.durable, true);
  const pulled = restored.coordinator.pull(query);
  assert.equal(pulled.status, 'ok');
  assert.deepEqual(pulled.changes.map(c => [c.changeId, c.body, c.revision]), [
    [collision, stale.body, null], ['advance', { title: 'latest' }, 2],
  ]);
  assert.equal(pulled.changes[0].retained, true);
  assert.equal(pulled.changes[0].reason, 'stale-base');
});

test('only replica index names get the exception and row values remain screened', () => {
  const key = 'current/note/n:1';
  const row = { deviceId: 'writer', payloadDigest: 'digest', key, seq: 2,
    result: { status: 'committed', key, revision: 1 } };
  const doc = { changes: { 'c:redential': row } };
  assert.equal(safeSyncData(doc, { replica: true }), true);
  assert.equal(safeSyncData(doc), false);
  assert.equal(safeSyncData({ body: doc }, { replica: true }), false);
  row.seq = -1;
  assert.equal(safeSyncData(doc, { replica: true }), false);
  row.seq = 2;
  row.result.extra = [{ password: 'synthetic' }];
  assert.equal(safeSyncData(doc, { replica: true }), false);
});
