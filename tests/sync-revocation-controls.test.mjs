import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createDeviceSync } from '../apps/server/device-sync.mjs';
import { createJournaledCoordinator, openJournal } from '../modules/sync/journal.mjs';
import { __internals } from '../modules/sync/replica.mjs';

const refused = /^device sync initialization refused$/;
const deny = entry => ({ ...entry, revoked: true });
const bytes = payload => Buffer.from(__internals.canonical(payload));

function device(deviceId) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const entry = { deviceId, source: 'current', publicKey: publicKey.export({ type: 'spki', format: 'pem' }) };
  const proof = payload => sign(null, bytes(payload), privateKey).toString('base64');
  return {
    entry,
    identity: { ...entry, verify: (payload, signature) =>
      verify(null, bytes(payload), publicKey, Buffer.from(signature, 'base64')) },
    pull: { op: 'pull', query: { device: deviceId, since: 0, proof: proof(__internals.pullPayload(deviceId, 0)) } },
    push(id) {
      const delivery = { device: deviceId, source: entry.source, kind: 'task', id, base: 0,
        changeId: 'edit-' + id, body: { text: 'from ' + deviceId } };
      delivery.proof = proof(__internals.proofPayload(delivery));
      return { op: 'push', delivery };
    },
  };
}

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'sync-controls-')));
  const dir = join(root, 'device-sync');
  const [a, b, peer] = ['a', 'b', 'peer'].map(device);
  const approved = [a.entry, b.entry, peer.entry];
  let active;
  function open(devices = approved) {
    active?.close();
    active = createDeviceSync(root, { devices });
    return active;
  }
  t.after(() => {
    try { active?.close(); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  return { dir, a, b, peer, approved, open };
}

async function denied(send, client, id) {
  const pull = await send(client.pull);
  assert.equal(pull.status, 'quarantined', client.entry.deviceId + ' regained read access');
  assert.deepEqual(pull.changes, []);
  const push = await send(client.push(id));
  assert.equal(push.status, 'quarantined');
  assert.equal(push.ack, null);
}

test('invalid final member releases ownership and leaves earlier approvals intact', async t => {
  const { dir, a, b, peer, open } = fixture(t);
  assert.throws(() => open([deny(a.entry), { ...b.entry, revoked: 'false' }]), { message: refused });
  const seed = open();
  assert.equal((await seed(peer.push(1))).status, 'committed');
  seed.close();
  const before = openJournal(dir).read();
  assert.throws(() => open([deny(a.entry), peer.entry, device('b').entry]), { message: refused });
  assert.deepEqual(openJournal(dir).read(), before);
  const next = open();
  assert.equal((await next(a.push(2))).status, 'committed');
  assert.deepEqual((await next(b.pull)).changes.map(row => row.changeId).sort(), ['edit-1', 'edit-2']);
});

test('healthy batch holds denied edits and flushes peer work once across stale reopens', async t => {
  const { dir, a, b, peer, approved, open } = fixture(t);
  const fresh = device('fresh');
  const { coordinator, journal } = createJournaledCoordinator({ dir, identities: [a.identity, b.identity, peer.identity] });
  const { ack } = coordinator.apply(peer.push(1).delivery);
  const receipt = journal.receipt(ack.commit);
  coordinator.goOffline();
  for (const message of [a.push(2), peer.push(3), b.push(4)]) {
    assert.equal(coordinator.apply(message.delivery).status, 'queued');
  }
  const before = journal.read();
  const stale = [...approved, fresh.entry];
  const revoked = [deny(b.entry), peer.entry, deny(fresh.entry), deny(a.entry)];
  for (const devices of [revoked, stale, stale]) {
    const send = open(devices);
    await denied(send, a, 5);
    await denied(send, b, 6);
    await denied(send, fresh, 7);
    const pull = await send(peer.pull);
    assert.equal(pull.status, 'ok');
    assert.deepEqual(pull.changes.map(row => row.changeId).sort(), ['edit-1', 'edit-3']);
    send.close();
    const current = openJournal(dir);
    const after = current.read();
    assert.deepEqual(after.pending, []);
    assert.deepEqual(after.held.map(({ heldAtSeq, reason, ...edit }) => edit),
      before.pending.filter(edit => edit.device !== 'peer'));
    assert.deepEqual(after.devices['d:peer'], before.devices['d:peer']);
    assert.deepEqual(current.receipt(ack.commit), receipt);
    for (const client of [a, b, fresh]) {
      const row = after.devices['d:' + client.entry.deviceId];
      assert.equal(row.status, 'revoked');
      assert.equal(row.quarantined, true);
      assert.equal(row.source, client.entry.source);
      assert.equal(row.spkiSha256, __internals.fingerprint(client.identity));
    }
  }
  assert.equal((await open()(peer.push(8))).status, 'committed');
});

for (const failAt of [1, 3]) {
  test('journal EIO on batch publication ' + failAt + ' cannot restore stale access', async t => {
    const { dir, a, b, peer, open } = fixture(t);
    const seed = open();
    assert.equal((await seed(peer.push(1))).status, 'committed');
    for (const client of [a, b]) assert.equal((await seed(client.pull)).status, 'ok');
    seed.close();

    // Each existing denial publishes intent then completion. Fail before
    // the first intent or immediately after one complete denial.
    const rename = fs.renameSync;
    let count = 0;
    try {
      fs.renameSync = (from, to) => {
        if (dirname(to) === dir && ++count === failAt) {
          throw Object.assign(new Error('synthetic journal failure'), { code: 'EIO' });
        }
        return rename(from, to);
      };
      syncBuiltinESMExports();
      assert.throws(() => open([deny(a.entry), deny(b.entry), peer.entry]), { message: refused });
    } finally {
      fs.renameSync = rename;
      syncBuiltinESMExports();
    }
    assert.equal(count, failAt);
    for (let attempt = 0; attempt < 2; attempt++) {
      let send;
      try { send = open(); }
      catch (error) {
        assert.match(error.message, refused);
        continue;
      }
      await denied(send, a, 2);
      await denied(send, b, 3);
      assert.deepEqual((await send(peer.pull)).changes.map(row => row.changeId), ['edit-1']);
    }
  });
}
