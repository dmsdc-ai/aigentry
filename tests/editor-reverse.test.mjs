import { setTimeout as delay } from 'node:timers/promises';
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
const deliveries = changes.map(change => ({ device: 'linux-editor', ...change }));
const pending = deliveries.map(delivery => ({ delivery, status: 'pending' }));

function pin(directory) {
  const { dev, ino } = statSync(directory, { bigint: true });
  return String(dev) + ':' + String(ino);
}

test('Linux HTTP creations appear once in Mac GET after automatic recovery and restart', { timeout: 60000 }, async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'editor-reverse-'));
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
  const linux = provision('linux-editor');
  const mac = provision('mac');
  const { storeId: originStoreId } = openDataStore(data);
  const scope = Object.freeze({ ...destination, deviceId: 'linux-editor', source: 'current', originStoreId,
    user: 'synthetic', task: '1368', session: 'fake019', attempt: 1, purpose: 'offline-pending-only' });
  const offline = openLocalDevice(linux);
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
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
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

  const inspection = openLocalDevice(linux);
  try {
    assert.deepEqual(await inspection.snapshot(), { version: 1, deviceId: 'linux-editor', source: 'current',
      since: 0, blocked: false, edits: pending });
    assert.deepEqual(await inspection.changes(), []);
  } finally { inspection.close(); }

  const registry = Array.from(devices, ([deviceId, key]) => ({ deviceId, source: 'current',
    publicKey: key.export({ type: 'spki', format: 'pem' }) }));
  const acks = [];
  const peerScope = { ...destination, privateKey: owner.privateKey };
  let wireError;
  const pulls = [];
  function channel(options, initialize) {
    const sync = createDeviceSync(canonical, { devices: registry },
      { directoryId, initialize, scope: peerScope });
    const peer = createPeerServer({ ...peerScope, devices, handle: sync });
    async function exchange(frame) {
      try {
        assert.equal(frame.deviceId, options.deviceId);
        for (const field of Object.keys(destination)) assert.equal(frame[field], destination[field]);
        assert.doesNotMatch(JSON.stringify(frame), /item-three|save-three|Local only/);
        const request = frame.request;
        if (request?.op === 'push') {
          assert.equal(options, linux, 'Mac must never push');
          const { proof, ...delivery } = request.delivery;
          assert.equal(typeof proof, 'string');
          assert.deepEqual(delivery, deliveries[acks.length]);
        } else if (request) {
          assert.equal(request.op, 'pull');
          assert.equal(request.query.device, options.deviceId);
          assert.equal(typeof request.query.proof, 'string');
        }
        const reply = await peer(frame);
        assert.doesNotMatch(JSON.stringify(reply), /item-three|save-three|Local only/);
        if (request) {
          const { signature, response, ...header } = reply;
          assert.equal(header.type, 'result');
          assert.equal(header.responseDigest, createHash('sha256').update(JSON.stringify(response)).digest('hex'));
          assert.ok(verify(null, Buffer.from(JSON.stringify(header)), owner.publicKey, Buffer.from(signature, 'base64')));
          if (request.op === 'push') {
            assert.equal(response.status, 'committed');
            assert.equal(response.ack.changeId, request.delivery.changeId);
            acks.push(structuredClone(response.ack));
          } else if (options === mac) {
            assert.equal(response.status, 'ok');
            pulls.push({ since: request.query.since, changes: structuredClone(response.changes) });
          }
        }
        return reply;
      } catch (error) {
        // The client translates exchange failures into retry statuses.
        wireError ??= error;
        throw error;
      }
    }
    return { exchange, close: sync.close };
  }

  const upload = channel(linux, true);
  let sent;
  try {
    const sender = openLocalDevice({ ...linux, exchange: upload.exchange });
    try {
      const status = await sender.start();
      sender.stop();
      if (wireError) throw wireError;
      assert.equal(status, 'ok');
      sent = { state: await sender.snapshot(), sides: await sender.changes() };
    } finally { sender.close(); }
  } finally { upload.close(); }
  assert.equal(acks.length, 2);
  assert.deepEqual(sent.state.edits, deliveries.map((delivery, i) =>
    ({ delivery, status: 'committed', ack: acks[i] })));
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

  const macData = join(root, 'mac-editor');
  const macStore = openDataStore(macData).storeId;
  const importScope = Object.freeze({ ...scope, deviceId: mac.deviceId, originStoreId: macStore,
    purpose: 'approved-pull-only' });
  const approved = new Set();
  const records = expected.map(({ source, kind, id, body, revision }) => ({ source, kind, id, body, revision }));
  function score(rows) {
    return records.filter(record => {
      const matches = rows.filter(row => row.source === record.source &&
        row.kind === record.kind && row.id === record.id);
      return !equal(matches, [record]);
    }).length;
  }

  async function observe(restart) {
    const link = channel(mac, false);
    let online = restart;
    let failures = 0;
    const before = pulls.length;
    let device, server, legacy = false;
    try {
      device = openLocalDevice({ ...mac, intervalMs: 100, exchange(frame) {
        if (!online) {
          failures++;
          throw new Error('synthetic link offline');
        }
        return link.exchange(frame);
      } });
      assert.ok(Object.isFrozen(device));
      assert.deepEqual(await device.changes(), restart ? expected : []);
      const replicaImport = Object.freeze({ scope: importScope, device,
        authorize(actual, side) {
          if (!equal(actual, importScope) || !expected.some(row => equal(row, side))) return false;
          approved.add(side.changeId);
          return true;
        },
      });
      const options = { data: macData, port: 0 };
      try {
        server = await startServer({ ...options, replicaImport });
      } catch (error) {
        if (error.message !== 'startServer: unknown option replicaImport') throw error;
        legacy = true;
        server = await startServer(options);
      }
      const { address, port } = server.address();
      assert.equal(address, '127.0.0.1');
      const origin = 'http://127.0.0.1:' + port;
      async function readEditor() {
        const response = await fetch(origin + '/api/state', { headers: { Origin: origin },
          redirect: 'error', signal: AbortSignal.timeout(3000) });
        assert.equal(response.status, 200);
        const state = await response.json();
        assert.equal(state.storeId, macStore);
        assert.deepEqual(state.conflicts, []);
        assert.doesNotMatch(JSON.stringify(state), /item-three|save-three|Local only/);
        return state.records;
      }

      if (!restart) {
        assert.deepEqual(await readEditor(), []);
        assert.equal(await device.start(), 'retry');
        assert.ok(failures > 0);
        assert.deepEqual(await device.changes(), []);
        assert.equal((await device.snapshot()).since, 0);
        online = true; // Only restore transport. The production timer owns the next attempt.
      } else {
        assert.equal(await device.start(), 'ok');
      }
      const deadline = performance.now() + 10000;
      while (pulls.length === before || (await device.snapshot()).since !== doc.seq) {
        if (wireError) throw wireError;
        assert.ok(performance.now() < deadline, 'authenticated pull did not complete');
        await delay(25);
      }
      assert.deepEqual(pulls[before], restart ? { since: doc.seq, changes: [] } :
        { since: 0, changes: expected });
      assert.deepEqual(await device.changes(), expected);
      const snapshot = await device.snapshot();
      assert.equal(snapshot.blocked, false);
      assert.deepEqual(snapshot.edits, []);
      assert.equal(snapshot.since, doc.seq);

      const until = performance.now() + 5000;
      let rows;
      do {
        rows = await readEditor();
        if (score(rows) === 0) break;
        await delay(100);
      } while (performance.now() < until);
      await delay(250);
      const stable = await readEditor();
      assert.deepEqual((await device.snapshot()).edits, []);
      assert.deepEqual(await device.changes(), expected);
      if (wireError) throw wireError;
      return { legacy, rows, stable, missingOrWrong: score(stable) };
    } finally {
      device?.stop();
      try {
        if (server) await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
      } finally {
        try { device?.close(); } finally { link.close(); }
      }
    }
  }

  const first = await observe(false);
  const persisted = openDataStore(macData).store.snapshot();
  const second = await observe(true);
  const reopened = openJournal(journalPath);
  assert.deepEqual(reopened.read(), doc);
  assert.deepEqual(reopened.store.snapshot().history, history);
  assert.deepEqual(openDataStore(data).store.snapshot(), local);
  assert.equal(second.legacy, first.legacy);
  t.diagnostic(JSON.stringify({ legacy: first.legacy, canonical: 2, authenticated: 2,
    approved: 2, missingOrWrong: first.missingOrWrong, restartMissingOrWrong: second.missingOrWrong }));
  for (const result of [first, second]) {
    assert.equal(result.missingOrWrong, 0, 'Mac GET missing or wrong out of two');
    assert.equal(result.stable.length, 2);
    assert.deepEqual(result.rows, result.stable);
  }
  assert.equal(first.legacy, false);
  assert.deepEqual(approved, new Set(changes.map(change => change.changeId)));
  assert.equal(persisted.records.length, 2);
  assert.equal(persisted.history.length, 2);
  assert.deepEqual(openDataStore(macData).store.snapshot(), persisted);
});
