import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as drain } from 'node:timers/promises';
import { createDeviceSync } from '../apps/server/device-sync.mjs';
import { openJournal } from '../modules/sync/journal.mjs';
import { openLocalDevice, openManagedLocalDevice } from '../modules/sync/local-device.mjs';
import { createPeerServer } from '../modules/sync/peer-channel.mjs';

const scope = { serverId: 'desktop', storeId: 'journal', generation: 1 };
const intervalMs = 1000;
const task = (changeId, base) => ({ kind: 'task', id: 83, changeId, base, body: { title: changeId } });

function pinnedDirectory(root, name) {
  const directory = mkdtempSync(join(root, name + '-'));
  const { dev, ino } = statSync(directory, { bigint: true });
  return { directory, directoryId: `${dev}:${ino}` };
}

for (const status of ['committed', 'conflict']) {
  test(`managed start replays a ${status} push while its original reply is still held`, async t => {
    const clock = t.mock.timers;
    clock.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'managed-replay-')));
    let sync, alpha, beta, release;
    try {
      const server = generateKeyPairSync('ed25519');
      const keys = { alpha: generateKeyPairSync('ed25519'), beta: generateKeyPairSync('ed25519') };
      const devices = new Map(Object.entries(keys).map(([id, pair]) => [id, pair.publicKey]));
      const remote = mkdtempSync(join(root, 'server-'));
      sync = createDeviceSync(remote, { devices: [...devices].map(([deviceId, key]) => ({
        deviceId, source: 'current', publicKey: key.export({ type: 'spki', format: 'pem' }),
      })) });
      const journal = () => openJournal(join(remote, 'device-sync'));
      const history = () => journal().store.snapshot().history;
      const peer = createPeerServer({ ...scope, devices, privateKey: server.privateKey,
        handle: request => sync(request) });
      const options = deviceId => ({ ...scope, ...pinnedDirectory(root, deviceId), deviceId,
        initialize: true, privateKey: keys[deviceId].privateKey, serverKey: server.publicKey, intervalMs });
      const owner = Object.freeze({ ...pinnedDirectory(root, 'vault'), scopeId: 'fixture-beta',
        active: () => true });
      const frames = [];
      const pushes = [];
      async function exchange(frame) {
        frames.push(frame.request?.op ?? frame.type);
        const reply = await peer(frame);
        if (frame.request?.op === 'push') {
          pushes.push(structuredClone({ frame, result: reply.response }));
          if (pushes.length === 1) return new Promise(resolve => { release = () => resolve(reply); });
        }
        return reply;
      }

      alpha = openLocalDevice({ ...options('alpha'), exchange: frame => peer(frame) });
      beta = openManagedLocalDevice({ ...options('beta'), exchange }, owner);
      assert.equal(await alpha.enqueue(task('seed', 0)), 'pending');
      assert.equal(await alpha.reconnect(), 'ok');
      assert.equal(await beta.reconnect(), 'ok');
      const edit = task('beta-edit', 1);
      assert.equal(await beta.enqueue(edit), 'pending');
      if (status === 'conflict') {
        assert.equal(await alpha.enqueue(task('alpha-edit', 1)), 'pending');
        assert.equal(await alpha.reconnect(), 'ok');
      }
      frames.length = 0;
      const pending = await beta.snapshot();
      const before = history().length;
      let outcome;
      beta.start().then(value => { outcome = value; }, error => { outcome = error; });
      await drain();
      assert.deepEqual(frames, ['hello', 'push']);
      assert.equal(typeof release, 'function');
      assert.equal(outcome, undefined);
      const [first] = pushes;
      assert.equal(first.result.status, status);
      const { ack } = first.result;
      assert.equal(ack.changeId, edit.changeId);
      const receipt = journal().receipt(ack.commit);
      assert.ok(receipt);
      const durable = structuredClone(history());
      assert.equal(durable.length, before + 1);
      if (status === 'conflict') {
        assert.equal(first.result.headChangeId, 'alpha-edit');
        assert.equal(first.result.retainedChangeId, edit.changeId);
      }

      // Never await the held flight. Only the deadline and polling timer can make progress.
      clock.tick(30_001);
      await drain();
      assert.equal(outcome, 'retry');
      assert.deepEqual(await beta.snapshot(), pending);
      clock.tick(intervalMs - 1);
      await drain();
      assert.deepEqual(frames, ['hello', 'push']);
      clock.tick(1);
      await drain();
      assert.deepEqual(frames, ['hello', 'push', 'hello', 'push', 'hello', 'pull']);
      const replay = pushes[1];
      for (const field of ['challenge', 'clientNonce', 'signature']) {
        assert.ok(replay.frame[field]);
        assert.notEqual(replay.frame[field], first.frame[field]);
      }
      assert.deepEqual(replay.frame.request, first.frame.request);
      assert.deepEqual(replay.result, { ...first.result, replayed: true });
      assert.deepEqual(journal().receipt(ack.commit), receipt);
      assert.deepEqual(history(), durable);
      const saved = await beta.snapshot();
      assert.deepEqual(saved.edits, [{ ...pending.edits[0], status, ack }]);
      assert.equal(saved.since, journal().read().seq);
      assert.ok(saved.since >= ack.seq && ack.seq > pending.since);
      const changes = await beta.changes();
      assert.deepEqual(changes.map(row => row.changeId), status === 'conflict'
        ? ['seed', 'alpha-edit', edit.changeId] : ['seed', edit.changeId]);
      const last = changes.at(-1);
      assert.deepEqual(last.body, edit.body);
      assert.equal(last.seq, ack.seq);
      if (status === 'conflict') {
        assert.equal(last.retained, true);
        assert.equal(last.reason, 'stale-base');
      } else assert.equal(last.revision, 2);

      release();
      await drain();
      assert.equal(frames.length, 6);
      assert.deepEqual(await beta.snapshot(), saved);
      assert.deepEqual(await beta.changes(), changes);
      clock.tick(intervalMs);
      await drain();
      assert.deepEqual(frames.slice(6), ['hello', 'pull']);
      beta.stop();
      clock.tick(3 * intervalMs);
      await drain();
      assert.equal(frames.length, 8);
      assert.deepEqual(await beta.snapshot(), saved);
      assert.deepEqual(history(), durable);
    } finally {
      release?.();
      try { beta?.close(); } finally {
        try { alpha?.close(); } finally {
          try { sync?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
        }
      }
    }
  });
}
