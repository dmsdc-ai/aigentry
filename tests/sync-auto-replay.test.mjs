import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as drain } from 'node:timers/promises';
import { createDeviceSync } from '../apps/server/device-sync.mjs';
import { openJournal } from '../modules/sync/journal.mjs';
import { openLocalDevice } from '../modules/sync/local-device.mjs';
import { createPeerServer } from '../modules/sync/peer-channel.mjs';

const scope = { serverId: 'offline', storeId: 'journal', generation: 1 };
const deviceId = 'phone';
const intervalMs = 1000;
const edit = { kind: 'note', id: 71, changeId: 'offline-note', base: 0, body: { text: 'Maps' } };

for (const fault of ['dropped', 'expired']) {
  test(`one start replays a committed push after a ${fault} reply and stop cancels polling`, async t => {
    const clock = t.mock.timers;
    clock.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'auto-replay-')));
    const phone = generateKeyPairSync('ed25519');
    const server = generateKeyPairSync('ed25519');
    let client, sync, release;
    try {
      const directory = mkdtempSync(join(root, 'client-'));
      const { dev, ino } = statSync(directory, { bigint: true });
      const remote = mkdtempSync(join(root, 'server-'));
      const publicKey = phone.publicKey.export({ type: 'spki', format: 'pem' });
      sync = createDeviceSync(remote, { devices: [{ deviceId, source: 'current', publicKey }] });
      const journal = () => openJournal(join(remote, 'device-sync'));
      const historySize = () => journal().store.snapshot().history.length;
      const before = historySize();
      const freshPeer = () => createPeerServer({ ...scope, privateKey: server.privateKey,
        devices: new Map([[deviceId, phone.publicKey]]), handle: request => sync(request) });
      let peer = freshPeer();
      const frames = [];
      const pushes = [];
      async function exchange(frame) {
        frames.push(frame.request?.op ?? frame.type);
        if (!peer && frame.type === 'hello') peer = freshPeer();
        const reply = await peer(frame);
        if (frame.request?.op === 'push') {
          pushes.push({ frame, result: reply.response });
          if (pushes.length === 1) {
            peer = undefined;
            if (fault === 'dropped') throw Error('lost push reply');
            return new Promise(resolve => { release = () => resolve(reply); });
          }
        }
        return reply;
      }

      client = openLocalDevice({ ...scope, deviceId, directory, directoryId: `${dev}:${ino}`,
        initialize: true, privateKey: phone.privateKey, serverKey: server.publicKey,
        intervalMs, exchange });
      assert.equal(await client.enqueue(edit), 'pending');
      // Observe settlement without joining the flight while its reply is held.
      let outcome;
      client.start().then(status => { outcome = status; }, error => { outcome = error; });
      await drain();
      assert.deepEqual(frames, ['hello', 'push']);
      const [first] = pushes;
      assert.equal(first.result.status, 'committed');
      const { ack } = first.result;
      assert.ok(journal().receipt(ack.commit));
      assert.equal(historySize(), before + 1);
      const pending = await client.snapshot();
      assert.equal(pending.since, 0);
      assert.equal(pending.edits[0].status, 'pending');
      assert.deepEqual(await client.changes(), []);

      if (fault === 'expired') {
        assert.equal(outcome, undefined);
        clock.tick(30_001);
        await drain();
        release();
        await drain();
        assert.deepEqual(await client.snapshot(), pending);
      }
      assert.equal(outcome, 'retry');
      clock.tick(intervalMs - 1);
      await drain();
      assert.deepEqual(frames, ['hello', 'push']);
      clock.tick(1);
      await drain();
      assert.deepEqual(frames, ['hello', 'push', 'hello', 'push', 'hello', 'pull']);
      const replay = pushes[1];
      assert.notEqual(replay.frame.challenge, first.frame.challenge);
      assert.deepEqual(replay.frame.request, first.frame.request);
      assert.deepEqual(replay.result, { ...first.result, replayed: true });
      const doc = journal().read();
      assert.equal(historySize(), before + 1);
      const key = 'current/note/n:71';
      assert.deepEqual(doc.entities[key].history, [{ revision: 1, changeId: edit.changeId, seq: ack.seq }]);
      const saved = await client.snapshot();
      assert.deepEqual(saved.edits, [{ ...pending.edits[0], status: 'committed', ack }]);
      assert.equal(saved.since, doc.seq);
      assert.ok(saved.since >= ack.seq && ack.seq > 0);
      assert.deepEqual(await client.changes(), [{ key, source: 'current', kind: edit.kind,
        id: edit.id, body: edit.body, changeId: edit.changeId, seq: ack.seq, revision: 1 }]);

      // Establish that polling is still live before testing cancellation.
      clock.tick(intervalMs);
      await drain();
      assert.deepEqual(frames.slice(6), ['hello', 'pull']);
      client.stop();
      clock.tick(3 * intervalMs);
      await drain();
      assert.equal(frames.length, 8);
      assert.deepEqual(await client.snapshot(), saved);
    } finally {
      release?.();
      try { client?.close(); } finally {
        try { sync?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
      }
    }
  });
}
