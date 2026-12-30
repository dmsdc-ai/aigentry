import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual as equal } from 'node:util';
import { openDataStore, applyChange, bindOrdinaryEditor, editorService, prepareReplicaImport } from '../apps/server/store-api.mjs';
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
function pin(directory) {
  const { dev, ino } = statSync(directory, { bigint: true });
  return String(dev) + ':' + String(ino);
}


const updates = changes.map(change => ({
  ...change, base: 1, changeId: 'edit-' + change.kind,
  body: { ...change.body, ...(change.kind === 'task' ? { title: 'Pack2' } : { body: 'Maps2' }) },
}));
for (const deviceId of ['linux-editor', 'mac']) {
  for (const mode of ['detach', 'stop', 'stop during challenge', 'peer removal', 'server revocation']) {
    test('paired pending returns on ' + deviceId + ' after ' + mode, async t => {
      const root = mkdtempSync(join(realpathSync(tmpdir()), 'revision-pending-'));
      let sync, device, subscription;
      t.after(() => {
        try { close(); } finally { rmSync(root, { recursive: true, force: true }); }
      });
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
      const writer = provision(deviceId);
      const seed = provision(deviceId === 'mac' ? 'linux-editor' : 'mac');
      const data = join(root, 'editor');
      const binding = { ...destination, deviceId, source: 'current',
        originStoreId: openDataStore(data).storeId, user: 'synthetic', task: '1368',
        session: 'fake017', attempt: 1 };
      const registry = Array.from(devices, ([deviceId, key]) => ({ deviceId, source: 'current',
        publicKey: key.export({ type: 'spki', format: 'pem' }) }));
      const scope = { ...destination, privateKey: owner.privateKey };
      const journal = () => openJournal(join(canonical, 'device-sync'), undefined, 'existing').read();
      const deliveries = updates.map(change => ({ device: deviceId, ...change }));
      const pending = deliveries.map(delivery => ({ delivery, status: 'pending' }));
      const pushes = [], pulls = [], frames = [];
      function close() {
        subscription?.stop();
        subscription = undefined;
        device?.close();
        device = undefined;
        sync?.close();
        sync = undefined;
      }
      function connect(options, phase) {
        const revoked = phase === 'deny' && mode === 'server revocation';
        sync = createDeviceSync(canonical, {
          devices: registry.map(row => ({ ...row, revoked: revoked && row.deviceId === deviceId })),
        }, { scope, directoryId, initialize: phase === 'seed' });
        const keys = new Map(devices);
        const peer = createPeerServer({ ...scope, devices: keys, handle: sync });
        if (phase === 'deny' && mode === 'peer removal') assert.ok(keys.delete(deviceId));
        device = openLocalDevice({ ...options, async exchange(frame) {
          frames.push(frame.type);
          if (frame.request?.op === 'push') {
            const { proof, ...row } = frame.request.delivery;
            pushes.push(row);
          }
          if (frame.request?.op === 'pull') pulls.push(frame.request.query.since);
          const reply = await peer(frame);
          if (phase === 'deny' && mode === 'stop during challenge' && frame.type === 'hello') device.stop();
          return reply;
        } });
      }
      async function attach(expected) {
        const origin = openDataStore(data);
        const scope = Object.freeze({ ...binding, purpose: 'approved-pull-only' });
        const replicaImport = Object.freeze({ device, scope, authorize(actual, side) {
          return equal(actual, scope) && expected.some(row => equal(row, side));
        } });
        await bindOrdinaryEditor(origin, undefined, replicaImport);
        const subscribe = prepareReplicaImport(origin, { replicaImport });
        subscription = await subscribe({ listening: true });
        subscription.activate();
      }

      async function save(options, path, operations) {
        device = openLocalDevice(options);
        const origin = openDataStore(path);
        const approval = Object.freeze({ ...binding, deviceId: options.deviceId, originStoreId: origin.storeId,
          purpose: 'offline-pending-only' });
        const editorIntent = Object.freeze({ scope: approval,
          device: Object.freeze({ snapshot: device.snapshot, enqueue: device.enqueue }),
          authorize(actual, row) {
            return equal(actual, approval) && operations.some(item =>
              equal({ device: options.deviceId, ...item }, row));
          },
        });
        await bindOrdinaryEditor(origin, editorIntent);
        const editor = await editorService(origin, editorIntent);
        try {
          for (const change of operations) {
            const { receipt } = await applyChange({ store: origin.store, editor }, structuredClone(change));
            assert.deepEqual([receipt.status, receipt.durable, receipt.revision], ['applied', true, change.base + 1]);
          }
        } finally { await editor.stop(); }
      }

      await save(seed, join(root, 'source'), changes);
      close();
      connect(seed, 'seed');
      assert.equal(await device.reconnect(), 'ok');
      close();
      const before = journal();
      const parents = changes.map(({ source, kind, id, changeId, body }) => {
        const key = source + '/' + kind + '/s:' + id;
        return { source, kind, id, changeId, body, key, revision: 1, seq: before.entities[key].head.seq };
      });
      connect(writer, 'import');
      await attach(parents);
      assert.equal(await device.reconnect(), 'ok');
      assert.deepEqual(await device.changes(), parents);
      close();

      await save(writer, data, updates);
      const queued = await device.snapshot();
      assert.equal(queued.since, before.seq);
      assert.equal(queued.blocked, false);
      assert.deepEqual(queued.edits, pending);
      close();
      function visible() {
        const { records } = openDataStore(data).store.snapshot();
        assert.equal(records.length, updates.length);
        for (const { id, kind, changeId, body } of updates) {
          const row = records.find(item => item.id === id);
          assert.deepEqual([row.kind, row.changeId, row.body, row.revision], [kind, changeId, body, 2]);
        }
      }
      visible();
      pushes.length = pulls.length = frames.length = 0;
      connect(writer, 'deny');
      await attach([]); // No incoming content is approved on this return path.
      assert.deepEqual(await device.snapshot(), queued);
      if (mode === 'detach') subscription.stop();
      if (mode === 'stop') device.stop();
      const status = await device.reconnect();
      const denied = await device.snapshot();
      assert.deepEqual(await device.changes(), parents);
      close();
      const after = journal();
      const delivered = parents.filter(({ key }) => after.entities[key].history.some(row => row.revision === 2)).length;
      t.diagnostic(JSON.stringify({ deviceId, mode, status, attemptedRows: pending.length,
        pushed: pushes.length, blockedBeforePush: pending.length - pushes.length, delivered,
        since: denied.since }));
      assert.equal(delivered, 0);
      assert.deepEqual(after.entities, before.entities);
      assert.deepEqual(after.changes, before.changes);
      assert.deepEqual(pulls, []);
      visible();

      // Only the server knows this permanent decision until its authenticated reply.
      if (mode === 'server revocation') {
        assert.equal(status, 'quarantined');
        assert.deepEqual(pushes, deliveries.slice(0, 1));
        assert.deepEqual(denied, { ...queued, blocked: true,
          edits: deliveries.map(delivery => ({ delivery, status: 'quarantined' })) });
        const count = frames.length;
        connect(writer, 'reopen');
        assert.equal(await device.reconnect(), 'quarantined');
        assert.deepEqual(await device.snapshot(), denied);
        assert.equal(frames.length, count);
        close();
        return;
      }

      assert.equal(status, mode === 'peer removal' ? 'retry' : 'stopped');
      assert.deepEqual(frames, ['peer removal', 'stop during challenge'].includes(mode) ? ['hello'] : []);
      assert.deepEqual(pushes, []);
      assert.deepEqual(denied, queued);
      // A fresh connection uses the original approved enrollment and a new observer.
      connect(writer, 'resume');
      await attach([]);
      if (mode === 'detach') {
        const previous = subscription;
        previous.stop();
        await attach([]);
        previous.stop();
      }
      assert.deepEqual(await device.snapshot(), queued);
      assert.equal(await device.reconnect(), 'ok');
      const done = await device.snapshot();
      assert.equal(await device.reconnect(), 'ok');
      assert.deepEqual(await device.snapshot(), done);
      close();
      const final = journal();
      assert.deepEqual(pushes, deliveries);
      assert.deepEqual(pulls, [before.seq, final.seq]);
      assert.equal(done.since, final.seq);
      assert.ok(done.since > queued.since);
      assert.equal(done.edits.length, deliveries.length);
      assert.deepEqual(final.conflicts, []);
      for (const [i, delivery] of deliveries.entries()) {
        const { ack } = done.edits[i];
        assert.deepEqual(done.edits[i], { delivery, status: 'committed', ack });
        assert.equal(ack.changeId, delivery.changeId);
        const key = parents[i].key;
        assert.deepEqual(final.entities[key].history, [...before.entities[key].history,
          { revision: 2, changeId: delivery.changeId, seq: ack.seq }]);
        assert.deepEqual(final.entities[key].head.body, delivery.body);
      }
      visible();
      t.diagnostic(JSON.stringify({ deviceId, mode, resumed: pushes.length, since: done.since }));
    });
  }
}
