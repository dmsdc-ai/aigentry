import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeviceSync } from '../apps/server/device-sync.mjs';
import { createDeviceClient } from '../modules/sync/device-client.mjs';
import { __internals } from '../modules/sync/replica.mjs';

const source = 'current';
const edit = (changeId, id = 1, base = 0, body = { text: changeId }) =>
  ({ changeId, kind: 'task', id, base, body });
const pending = input => ({ delivery: { device: 'a', source, ...input }, status: 'pending' });

function device(deviceId) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const proof = bytes => sign(null, bytes, privateKey).toString('base64');
  return {
    entry: { deviceId, source, publicKey: publicKey.export({ type: 'spki', format: 'pem' }) },
    sign: proof,
    push(input) {
      const delivery = { device: deviceId, source, ...input };
      delivery.proof = proof(Buffer.from(__internals.canonical(delivery)));
      return { op: 'push', delivery };
    },
  };
}

// Exercise the real journal in process. No listener or external identity.
async function fixture(t, edits = []) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sync-size-')));
  let send;
  t.after(() => {
    try { send?.close?.(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  const local = device('a'), peer = device('b');
  send = createDeviceSync(root, { devices: [local.entry, peer.entry] });
  const remote = await send(peer.push(edit('remote', 9)));
  assert.equal(remote.status, 'committed');
  let saved = { version: 1, deviceId: 'a', source, blocked: false, since: 0, edits: edits.map(pending) };
  const state = { read: () => structuredClone(saved), write: doc => { saved = structuredClone(doc); } };
  const calls = [], consumed = [];
  function open(push = send) {
    return createDeviceClient({
      deviceId: 'a', source, state, sign: local.sign,
      consume: side => { consumed.push(side.changeId); },
      transport(message) {
        if (message.op === 'push') {
          calls.push(message.delivery.changeId);
          return push(message);
        }
        calls.push(['pull', message.query.since]);
        return send(message);
      },
    });
  }
  return { open, state, calls, consumed, local, send, cursor: remote.ack.seq };
}

// A retained body starts at depth 5 in the replica and 6 inside the store wrapper.
let deep = {};
for (let i = 0; i < 27; i++) deep = { child: deep };
const oversized = edit('large', 1, 0, { text: 'x'.repeat(1_045_000) });
const nested = edit('deep', 1, 1, deep); // Missing base forces retention.

for (const input of [oversized, nested]) {
  test(input.changeId + ' fits signed push but must receive a permanent denial', async t => {
    const f = await fixture(t);
    const message = f.local.push(input);
    assert.ok(Buffer.byteLength(JSON.stringify(message)) <= 1024 * 1024);
    if (input === oversized) {
      assert.equal(Buffer.byteLength(input.body.text), 1_045_000);
      assert.ok(Buffer.byteLength(JSON.stringify(input.body)) > 1024 * 1024 - 4096);
    }
    const reply = await f.send(message);
    assert.equal(reply.status, 'rejected');
    assert.equal(reply.reason, 'invalid-body');
    assert.equal(reply.ack, null);
    assert.equal((await f.send(f.local.push(edit('valid')))).revision, 1);
  });

  test(input.changeId + ' must fail enqueue without changing existing edits', async t => {
    const f = await fixture(t, [edit('previous', 2)]);
    const before = f.state.read();
    await assert.rejects(f.open().enqueue(input), /Invalid sync data/);
    assert.deepEqual(f.state.read(), before);
    assert.deepEqual(f.calls, []);
  });

  test(input.changeId + ' in saved state preserves dependent edits and allows independent progress', async t => {
    const dependent = edit('dependent', 1, input.base + 1);
    const independent = edit('independent', '1');
    const f = await fixture(t, [input, dependent, independent]);
    await f.open().reconnect();
    const first = f.state.read();
    assert.deepEqual(first.edits.map(row => row.delivery), [input, dependent, independent].map(x => pending(x).delivery));
    assert.deepEqual(first.edits.map(row => row.status), ['rejected', 'pending', 'committed']);
    assert.ok(first.since >= f.cursor);
    assert.deepEqual(f.consumed, ['remote', 'independent']);
    assert.ok(!f.calls.includes('dependent'));
    f.calls.length = 0;
    await f.open().reconnect();
    assert.deepEqual(f.calls, [['pull', first.since]]);
    assert.deepEqual(f.state.read(), first);
    assert.deepEqual(f.consumed, ['remote', 'independent']);
  });
}

for (const status of ['queued', 'rejected']) {
  test(status + ' with explicit null ACK allows independent pull and keeps retries intact', async t => {
    const f = await fixture(t, [edit('first'), edit('dependent', 1, 1)]);
    const before = f.state.read();
    const defer = () => ({ status, changeId: 'first', ack: null,
      ...(status === 'rejected' ? { reason: 'capacity' } : {}) });
    const result = await f.open(defer).reconnect();
    if (status === 'queued') assert.equal(result, 'queued');
    assert.deepEqual(f.state.read().edits, before.edits);
    assert.deepEqual(f.calls, ['first', ['pull', 0]]);
    assert.deepEqual(f.consumed, ['remote']);
    assert.equal(f.state.read().since, f.cursor);
    assert.equal(await f.open().reconnect(), 'ok');
    assert.deepEqual(f.calls.slice(2), ['first', 'dependent', ['pull', f.cursor]]);
    assert.deepEqual(f.state.read().edits.map(row => row.status), ['committed', 'committed']);
    assert.equal(f.consumed.filter(id => id === 'remote').length, 1);
  });
}

for (const failure of ['lost', 'mismatched', 'missing']) {
  test(failure + ' ACK after commit prevents pull until receipt replay', async t => {
    const f = await fixture(t, [edit('first'), edit('dependent', 1, 1)]);
    const before = f.state.read();
    let receipt;
    const client = f.open(async message => {
      const reply = await f.send(message);
      receipt = reply.ack;
      if (failure === 'lost') throw new Error('lost reply');
      return { ...reply, ack: failure === 'missing' ? null : { ...receipt, changeId: 'other' } };
    });
    assert.equal(await client.reconnect(), 'retry');
    assert.equal(receipt.changeId, 'first');
    assert.deepEqual(f.calls, ['first']);
    assert.deepEqual(f.consumed, []);
    assert.deepEqual(f.state.read(), before);
    const replay = [];
    assert.equal(await f.open(async message => {
      const reply = await f.send(message);
      replay.push(reply.ack);
      return reply;
    }).reconnect(), 'ok');
    assert.deepEqual(replay[0], receipt);
    assert.deepEqual(f.calls, ['first', 'first', 'dependent', ['pull', 0]]);
    assert.deepEqual(f.state.read().edits.map(row => row.status), ['committed', 'committed']);
  });
}
