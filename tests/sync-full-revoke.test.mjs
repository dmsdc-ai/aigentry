import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeviceSync } from '../apps/server/device-sync.mjs';
import { createJournaledCoordinator } from '../modules/sync/journal.mjs';
import { createDeviceClient } from '../modules/sync/device-client.mjs';
import { __internals } from '../modules/sync/replica.mjs';

const cap = 1_044_480;
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const edit = (changeId, id, text, base = 0) => ({ changeId, kind: 'task', id, base, body: { text } });

function device(deviceId) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const entry = { deviceId, source: 'current', publicKey: publicKey.export({ type: 'spki', format: 'pem' }) };
  const proof = data => sign(null, data, privateKey).toString('base64');
  const signed = payload => proof(Buffer.from(__internals.canonical(payload)));
  return {
    entry, sign: proof,
    push(input) {
      const delivery = { device: deviceId, source: entry.source, ...input };
      delivery.proof = signed(__internals.proofPayload(delivery));
      return { op: 'push', delivery };
    },
    pull() {
      const signature = signed(__internals.pullPayload(deviceId, 0));
      return { op: 'pull', query: { device: deviceId, since: 0, proof: signature } };
    },
  };
}

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sync-full-')));
  let active;
  function close() {
    active?.close();
    active = undefined;
  }
  t.after(() => {
    try { close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  return {
    open(...devices) {
      close();
      active = createDeviceSync(root, { devices });
      return active;
    },
    read() {
      close();
      const { journal } = createJournaledCoordinator({ dir: join(root, 'device-sync') });
      return journal.store.snapshot().records[0].body;
    },
  };
}

for (const shared of [false, true]) {
  test('revocation survives full journal restart ' + (shared ? 'with peer' : 'alone'), async t => {
    const a = device('a'), b = device('b');
    const peers = shared ? [b.entry] : [];
    async function seed(f) {
      const send = f.open(a.entry, ...peers);
      if (shared) assert.equal((await send(b.push(edit('peer', 2, 'keep')))).status, 'committed');
      return send;
    }

    // Measure actual framing on a separate identical journal. ASCII adds one byte per character.
    const probe = fixture(t);
    const measure = await seed(probe);
    assert.equal((await measure(a.push(edit('edge', 1, '')))).status, 'committed');
    const padding = cap - bytes(probe.read());
    const f = fixture(t);
    const send = await seed(f);
    let input = edit('edge', 1, 'x'.repeat(padding));
    const request = a.push(input);
    assert.ok(bytes(request) <= 1024 * 1024);
    let reply = await send(request);
    const full = reply.status === 'committed';
    if (!full) {
      assert.equal(reply.status, 'rejected');
      assert.ok(['invalid-body', 'capacity'].includes(reply.reason));
      assert.equal(reply.ack, null);
      assert.equal(reply.changeId, 'edge');
      input = edit('small', 1, 'short');
      reply = await send(a.push(input));
      assert.equal(reply.status, 'committed');
    }
    assert.equal(reply.ack.changeId, input.changeId);
    const before = f.read();
    if (full) assert.equal(bytes(before), cap);
    else assert.ok(!Object.hasOwn(before.doc.changes, 'c:edge'));
    assert.equal(before.doc.devices['d:a'].status, 'approved');
    t.diagnostic('stored bytes ' + bytes(before) + ', admission ' + input.changeId);

    // A refused startup alone proves nothing about what survives the next open.
    try {
      f.open({ ...a.entry, revoked: true }, ...peers);
    } catch (error) {
      assert.match(error.message, /device sync initialization refused/);
      t.diagnostic(error.message);
    }
    const restarted = f.open(a.entry, ...peers);
    const denied = await restarted(a.pull());
    if (shared) {
      const peer = await restarted(b.pull());
      assert.equal(peer.status, 'ok');
      assert.deepEqual(peer.changes.map(row => row.changeId), ['peer', input.changeId]);
      assert.equal(peer.changes[0].body.text, 'keep');
      assert.ok(peer.changes[1].body.text === input.body.text);
    }
    const after = f.read().doc;
    assert.deepEqual(after.entities, before.doc.entities);
    assert.deepEqual(after.changes, before.doc.changes);
    const record = after.devices['d:a'];
    assert.deepEqual([record.status, record.quarantined, denied.status], ['revoked', true, 'quarantined']);
    assert.deepEqual(denied.changes, []);
    const blocked = await f.open(a.entry, ...peers)(a.push(edit('late', 3, 'blocked')));
    assert.equal(blocked.status, 'quarantined');
    assert.equal(blocked.ack, null);
  });
}

test('stop during real shared capacity refusal keeps pending work until explicit reconnect', async t => {
  const f = fixture(t), a = device('a'), b = device('b');
  const send = f.open(a.entry, b.entry);
  assert.equal((await send(b.push(edit('fill', 1, 'x'.repeat(600_000))))).status, 'committed');
  let saved = null, refusal;
  const calls = [], consumed = [];
  const client = createDeviceClient({
    deviceId: 'a', source: 'current', sign: a.sign,
    state: { read: () => saved, write: doc => { saved = doc; } },
    consume: row => { consumed.push(row.changeId); },
    async transport(message) {
      calls.push(message.delivery?.changeId ?? message.op);
      if (calls.length > 1) return send(message);
      try {
        refusal = await send(message);
        return refusal;
      } catch (error) {
        refusal = error;
        throw error;
      } finally {
        client.stop();
      }
    },
  });
  t.after(() => client.stop());
  assert.equal(await client.enqueue(edit('waiting', 2, 'y'.repeat(500_000))), 'pending');
  assert.equal(await client.enqueue(edit('later', 3, 'later')), 'pending');
  const before = await client.snapshot();
  assert.equal(await client.start(), 'stopped');
  t.diagnostic('capacity response ' + refusal.status);
  if (refusal instanceof Error) assert.equal(refusal.status, 503);
  else {
    assert.equal(refusal.status, 'rejected');
    assert.equal(refusal.reason, 'capacity');
    assert.equal(refusal.ack, null);
  }
  assert.deepEqual(calls, ['waiting']);
  assert.deepEqual(consumed, []);
  assert.deepEqual(await client.snapshot(), before);
  const remote = await send(b.pull());
  assert.deepEqual(remote.changes.map(row => row.changeId), ['fill']);
  assert.equal((await send(b.push(edit('free', 1, 'short', 1)))).revision, 2);
  assert.equal(await client.reconnect(), 'ok');
  assert.deepEqual(calls, ['waiting', 'waiting', 'later', 'pull']);
  assert.deepEqual(consumed, ['free', 'waiting', 'later']);
  assert.deepEqual((await client.snapshot()).edits.map(row => row.status), ['committed', 'committed']);
});
