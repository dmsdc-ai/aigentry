import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual as equal } from 'node:util';
import { startServer } from '../apps/server/main.mjs';
import { openDataStore } from '../apps/server/store-api.mjs';
import { createDeviceSync } from '../apps/server/device-sync.mjs';
import { openLocalDevice } from '../modules/sync/local-device.mjs';
import { createPeerServer } from '../modules/sync/peer-channel.mjs';
import { openJournal } from '../modules/sync/journal.mjs';

const changes = [
  { source: 'current', kind: 'task', id: 'item-one', changeId: 'save-one', base: 0,
    body: { title: 'Pack', project: 'demo', status: 'todo', priority: 'mid', note: '' } },
  { source: 'current', kind: 'note', id: 'item-two', changeId: 'save-two', base: 0,
    body: { title: 'Route', project: 'demo', body: 'Bring maps', tags: '' } },
];
const denied = { ...changes[1], id: 'item-three', changeId: 'save-three',
  body: { ...changes[1].body, body: 'Local only' } };
const deliveries = changes.map(change => ({ device: 'mac', ...change }));
const pending = deliveries.map(delivery => ({ delivery, status: 'pending' }));

function pin(directory) {
  const { dev, ino } = statSync(directory, { bigint: true });
  return String(dev) + ':' + String(ino);
}

test('offline HTTP creations reach the canonical journal only after separate transfer approval', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'editor-canonical-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, 'editor');
  const canonical = mkdtempSync(join(root, 'canonical-'));
  const directoryId = pin(canonical);
  const destination = { serverId: 'linux', storeId: 'journal', generation: 1 };
  const owner = generateKeyPairSync('ed25519');
  const devices = new Map();
  function provision(deviceId) {
    const directory = mkdtempSync(join(root, deviceId + '-'));
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    devices.set(deviceId, publicKey);
    const options = { ...destination, deviceId, source: 'current', privateKey,
      serverKey: owner.publicKey, directory, directoryId: pin(directory) };
    openLocalDevice({ ...options, initialize: true }).close();
    return options;
  }
  const mac = provision('mac');
  const reader = provision('reader');
  const { storeId: originStoreId } = openDataStore(data);
  const scope = Object.freeze({ ...destination, deviceId: 'mac', source: 'current', originStoreId,
    user: 'synthetic', task: '1368', session: 'fake010', attempt: 1, purpose: 'offline-pending-only' });
  const offline = openLocalDevice(mac);
  const decisions = new Set();
  try {
    const editorIntent = Object.freeze({ scope,
      device: Object.freeze({ snapshot: offline.snapshot, enqueue: offline.enqueue }),
      authorize(actual, row) {
        if (!equal(actual, scope)) return false;
        decisions.add(row.changeId);
        return deliveries.some(expected => equal(row, expected));
      },
    });
    const server = await startServer({ data, port: 0, editorIntent });
    try {
      const { address, port } = server.address();
      assert.equal(address, '127.0.0.1');
      const origin = 'http://127.0.0.1:' + port;
      for (const change of [changes[0], denied, changes[1]]) {
        const response = await fetch(origin + '/api/change', {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
          headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Aigentry': '1' },
          body: JSON.stringify(change),
        });
        assert.equal(response.status, 200);
        const { receipt, conflict } = await response.json();
        assert.equal(conflict, false);
        assert.equal(receipt.changeId, change.changeId);
        assert.equal(receipt.status, 'applied');
        assert.equal(receipt.durable, true);
        assert.equal(receipt.duplicate, false);
      }
    } finally {
      await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  } finally { offline.close(); }
  assert.deepEqual(decisions, new Set(['save-one', 'save-two', 'save-three']));
  const local = openDataStore(data).store.snapshot();
  assert.equal(local.records.length, 3);
  assert.deepEqual(local.records.find(row => row.id === denied.id).body, denied.body);

  const inspection = openLocalDevice(mac);
  try {
    assert.deepEqual(await inspection.snapshot(), { version: 1, deviceId: 'mac', source: 'current',
      since: 0, blocked: false, edits: pending });
    assert.deepEqual(await inspection.changes(), []);
  } finally { inspection.close(); }

  // A separate synthetic decision gates the exchange itself. No editor grant is reused.
  const transfer = Object.freeze({ ...destination, originStoreId, source: 'current',
    sender: 'mac', recipient: 'reader', purpose: 'canonical-transfer',
    rows: structuredClone(deliveries) });
  const registry = Array.from(devices, ([deviceId, key]) => ({ deviceId, source: 'current',
    publicKey: key.export({ type: 'spki', format: 'pem' }) }));
  const acks = [];
  async function connect(options, initialize, expectedEdits, approval) {
    assert.equal(approval, transfer);
    assert.equal(approval.purpose, 'canonical-transfer');
    assert.equal(approval.originStoreId, originStoreId);
    assert.equal(approval.source, options.source);
    assert.deepEqual(approval.rows, deliveries);
    const peerScope = { ...destination, privateKey: owner.privateKey };
    const sync = createDeviceSync(canonical, { devices: registry },
      { directoryId, initialize, scope: peerScope });
    try {
      const exchange = createPeerServer({ ...peerScope, devices, handle: sync });
      const client = openLocalDevice({ ...options, async exchange(frame) {
        assert.equal(frame.deviceId, options.deviceId);
        assert.ok([transfer.sender, transfer.recipient].includes(frame.deviceId));
        for (const field of Object.keys(destination)) assert.equal(frame[field], transfer[field]);
        assert.ok(!JSON.stringify(frame).includes(denied.body.body));
        const push = frame.request?.op === 'push';
        if (push) {
          assert.equal(frame.deviceId, transfer.sender);
          const { proof, ...row } = frame.request.delivery;
          assert.equal(typeof proof, 'string');
          assert.deepEqual(row, transfer.rows[acks.length]);
        }
        if (frame.request?.op === 'pull') {
          const { proof, since, device, ...extra } = frame.request.query;
          assert.equal(typeof proof, 'string');
          assert.equal(device, options.deviceId);
          assert.ok(Number.isSafeInteger(since));
          assert.deepEqual(extra, {});
        }
        const reply = await exchange(frame);
        assert.ok(!JSON.stringify(reply).includes(denied.body.body));
        if (push) {
          const { signature, response, ...header } = reply;
          assert.equal(header.type, 'result');
          assert.equal(header.responseDigest, createHash('sha256').update(JSON.stringify(response)).digest('hex'));
          assert.ok(verify(null, Buffer.from(JSON.stringify(header)), owner.publicKey, Buffer.from(signature, 'base64')));
          assert.equal(response.status, 'committed');
          assert.equal(response.ack.changeId, frame.request.delivery.changeId);
          acks.push(structuredClone(response.ack));
        }
        return reply;
      } });
      try {
        assert.deepEqual((await client.snapshot()).edits, expectedEdits);
        assert.equal(await client.reconnect(), 'ok');
        return { state: await client.snapshot(), sides: await client.changes() };
      } finally { client.close(); }
    } finally { sync.close(); }
  }

  await assert.rejects(connect(mac, true, pending, scope), assert.AssertionError);
  const sent = await connect(mac, true, pending, transfer);
  assert.equal(acks.length, 2);
  const committed = deliveries.map((delivery, i) => ({ delivery, status: 'committed', ack: acks[i] }));
  assert.deepEqual(sent.state.edits, committed);
  const journalPath = join(canonical, 'device-sync');
  const journal = openJournal(journalPath);
  const doc = journal.read();
  const history = journal.store.snapshot().history;
  assert.equal(Object.keys(doc.entities).length, 2);
  assert.equal(Object.keys(doc.changes).length, 2);
  assert.deepEqual(doc.conflicts, []);
  const expected = changes.map(({ source, kind, id, body, changeId }, i) => {
    const { seq, commit } = acks[i];
    assert.equal(journal.tokenForSeq(seq), commit);
    assert.ok(journal.receipt(commit));
    const key = source + '/' + kind + '/s:' + id;
    const entity = doc.entities[key];
    assert.deepEqual(entity.history, [{ revision: 1, changeId, seq }]);
    assert.deepEqual(entity.head.body, body);
    assert.deepEqual(entity.retained, []);
    return { key, source, kind, id, body, changeId, seq, revision: 1 };
  });
  assert.deepEqual(sent.sides, expected);
  assert.equal(sent.state.since, doc.seq);
  const pulled = await connect(reader, false, [], transfer);
  assert.deepEqual(pulled.sides, expected);
  assert.equal(pulled.state.since, doc.seq);
  assert.deepEqual(pulled.state.edits, []);
  assert.deepEqual(await connect(mac, false, committed, transfer), sent);
  assert.equal(acks.length, 2);
  const reopened = openJournal(journalPath);
  assert.deepEqual(reopened.read(), doc);
  assert.deepEqual(reopened.store.snapshot().history, history);
});
