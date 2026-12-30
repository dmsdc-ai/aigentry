import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDeviceSync } from '../apps/server/device-sync.mjs';
import { openJournal } from '../modules/sync/journal.mjs';
import { openLocalDevice } from '../modules/sync/local-device.mjs';
import { createPeerServer } from '../modules/sync/peer-channel.mjs';

const scope = { serverId: 'linux', storeId: 'journal', generation: 1 };
const deviceId = 'phone';
const edit = { kind: 'task', id: 77, changeId: 'stable-77', base: 0,
  body: { title: 'Synthetic private marker' } };
const delivery = { device: deviceId, source: 'current', ...edit };
const pending = { delivery, status: 'pending' };
const unavailable = { message: 'Local device unavailable' };
const identity = stat => String(stat.dev) + ':' + String(stat.ino);

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'sync-fault-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = fs.mkdtempSync(join(root, 'client-'));
  const directoryId = identity(fs.statSync(directory, { bigint: true }));
  const phone = generateKeyPairSync('ed25519');
  const server = generateKeyPairSync('ed25519');
  const config = { ...scope, deviceId, directory, directoryId,
    privateKey: phone.privateKey, serverKey: server.publicKey };
  return { root, config, phone, server, path: join(directory, 'state.json') };
}

test('initialization is explicit, pinned and limited to an empty root', async t => {
  const { config, path } = fixture(t);
  const { directory, directoryId, ...rest } = config;
  const unpinned = { ...rest, directory };
  const first = { ...config, initialize: true };
  const stale = directoryId + '0';
  for (const options of [config, { ...config, initialize: false },
    { ...unpinned, initialize: true }, { ...first, directoryId: stale },
    { ...first, directoryId: 1 }, { ...first, extra: true },
    ...[null, 1, 'true', {}, []].map(initialize => ({ ...config, initialize }))]) {
    assert.throws(() => openLocalDevice(options), unavailable);
    assert.deepEqual(fs.readdirSync(directory), []);
  }
  const client = openLocalDevice(first);
  try { assert.equal(await client.enqueue(edit), 'pending'); }
  finally { client.close(); }
  const bytes = fs.readFileSync(path);
  for (const options of [first, unpinned, { ...config, directoryId: stale },
    { ...config, initialize: 0 }, { ...config, initialize: 'false' }]) {
    assert.throws(() => openLocalDevice(options), unavailable);
    assert.deepEqual(fs.readFileSync(path), bytes);
  }
  const reopened = openLocalDevice({ ...config, initialize: false });
  try { assert.deepEqual((await reopened.snapshot()).edits, [pending]); }
  finally { reopened.close(); }
  fs.unlinkSync(path);
  for (const options of [config, first]) {
    assert.throws(() => openLocalDevice(options), unavailable);
    assert.equal(fs.existsSync(path), false);
  }
});

test('strict reopen refuses a cleared root and a replacement at the same path', async t => {
  const { config, root } = fixture(t);
  const { directory } = config;
  const client = openLocalDevice({ ...config, initialize: true });
  try { await client.enqueue(edit); } finally { client.close(); }
  // Retain the original inode so the replacement cannot reuse its number.
  const moved = join(root, 'original');
  fs.renameSync(directory, moved);
  fs.mkdirSync(directory, { mode: 0o700 });
  for (const options of [config, { ...config, initialize: true }]) {
    assert.throws(() => openLocalDevice(options), unavailable);
    assert.deepEqual(fs.readdirSync(directory), []);
  }
  fs.rmdirSync(directory);
  fs.renameSync(moved, directory);
  const recovered = openLocalDevice(config);
  try { assert.deepEqual((await recovered.snapshot()).edits, [pending]); }
  finally { recovered.close(); }
  for (const file of fs.readdirSync(directory)) fs.unlinkSync(join(directory, file));
  assert.throws(() => openLocalDevice(config), unavailable);
  assert.deepEqual(fs.readdirSync(directory), []);
});

// Match the client publication and its exact directory descriptor identity.
// Restore the builtins before lease cleanup, including on assertion failure.
async function fault(f, phase, action, onFlush = () => {}) {
  const { renameSync, fsyncSync } = fs;
  let renamed = false, hits = 0;
  function fail() {
    hits++;
    throw Object.assign(new Error(edit.body.title), { code: 'EIO' });
  }
  fs.renameSync = (from, to) => {
    if (to !== f.path || hits) return renameSync(from, to);
    if (phase === 'rename') fail();
    renameSync(from, to);
    renamed = true;
  };
  fs.fsyncSync = fd => {
    if (renamed && !hits) {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (stat.isDirectory() && identity(stat) === f.config.directoryId) {
        onFlush();
        fail();
      }
    }
    return fsyncSync(fd);
  };
  syncBuiltinESMExports();
  try {
    const result = await action();
    assert.equal(hits, 1);
    assert.equal(renamed, phase === 'flush');
    return result;
  } finally {
    Object.assign(fs, { renameSync, fsyncSync });
    syncBuiltinESMExports();
  }
}

for (const phase of ['rename', 'flush']) {
  test('enqueue failure at ' + phase + ' reconciles one stable change ID', async t => {
    const f = fixture(t);
    const client = openLocalDevice({ ...f.config, initialize: true });
    const before = fs.readFileSync(f.path);
    try {
      await fault(f, phase, () => assert.rejects(client.enqueue(edit), error => {
        assert.ok(!String(error).includes(edit.body.title));
        assert.ok(!JSON.stringify(error).includes(edit.body.title));
        if (phase === 'flush') assert.equal(error.code, 'LOCAL_PUBLICATION_UNCERTAIN');
        else {
          assert.equal(error.message, unavailable.message);
          assert.notEqual(error.code, 'LOCAL_PUBLICATION_UNCERTAIN');
        }
        return true;
      }));
      if (phase === 'rename') assert.deepEqual(fs.readFileSync(f.path), before);
      else await assert.rejects(client.enqueue({ ...edit, changeId: 'another' }));
    } finally { client.close(); }
    const reopened = openLocalDevice(f.config);
    try {
      assert.deepEqual((await reopened.snapshot()).edits, phase === 'flush' ? [pending] : []);
      assert.equal(await reopened.enqueue(edit), 'pending');
      assert.deepEqual((await reopened.snapshot()).edits, [pending]);
    } finally { reopened.close(); }
  });
}

for (const [phase, method, stop] of [
  ['rename', 'reconnect', false],
  ['flush', 'reconnect', false],
  ['flush', 'start', false],
  ['flush', 'start', true],
]) {
  test(method + ' signed ACK at ' + phase + (stop ? ' during stop' : ''), async t => {
    const f = fixture(t);
    const root = fs.mkdtempSync(join(f.root, 'server-'));
    const publicKey = f.phone.publicKey.export({ type: 'spki', format: 'pem' });
    const sync = createDeviceSync(root, { devices: [{ deviceId, source: 'current', publicKey }] });
    const exchange = createPeerServer({ ...scope, privateKey: f.server.privateKey,
      devices: new Map([[deviceId, f.phone.publicKey]]), handle: request => sync(request) });
    const journal = () => openJournal(join(root, 'device-sync'));
    const pushes = [];
    let frames = 0;
    const config = { ...f.config, intervalMs: 17, async exchange(frame) {
      frames++;
      const reply = await exchange(frame);
      if (frame.request?.op === 'push') pushes.push(reply.response);
      return reply;
    } };
    let client;
    try {
      client = openLocalDevice({ ...config, initialize: true });
      assert.equal(await client.enqueue(edit), 'pending');
      const before = fs.readFileSync(f.path);
      const timer = t.mock.method(globalThis, 'setTimeout');
      const status = await fault(f, phase, () => client[method](), () => {
        if (stop) client.stop();
      });
      assert.equal(status, phase === 'flush' ? 'uncertain' : 'retry');
      assert.equal(pushes.length, 1);
      const { ack } = pushes[0];
      assert.equal(pushes[0].status, 'committed');
      assert.equal(ack.changeId, edit.changeId);
      assert.ok(journal().receipt(ack.commit));
      if (phase === 'flush') {
        assert.equal(timer.mock.calls.some(call => call.arguments[1] === config.intervalMs), false);
        const count = frames;
        await new Promise(resolve => setTimeout(resolve, 60));
        assert.equal(frames, count);
        await assert.rejects(client.snapshot());
      } else assert.deepEqual(fs.readFileSync(f.path), before);
      timer.mock.restore();
      client.close();
      client = openLocalDevice(config);
      const committed = { delivery, status: 'committed', ack };
      const initial = await client.snapshot();
      assert.deepEqual(initial.edits, [phase === 'flush' ? committed : pending]);
      assert.equal(initial.since, 0);
      assert.deepEqual(await client.changes(), []);
      assert.equal(await client.reconnect(), 'ok');
      assert.equal(pushes.length, phase === 'flush' ? 1 : 2);
      if (phase === 'rename') assert.deepEqual(pushes[1], { ...pushes[0], replayed: true });
      client.close();
      client = openLocalDevice(config);
      const saved = await client.snapshot();
      assert.deepEqual(saved.edits, [committed]);
      assert.equal(saved.since, ack.seq);
      assert.deepEqual(await client.changes(), [{ key: 'current/task/n:77', source: 'current',
        kind: edit.kind, id: edit.id, body: edit.body, changeId: edit.changeId,
        seq: ack.seq, revision: 1 }]);
      const doc = journal().read();
      assert.equal(Object.keys(doc.changes).length, 1);
      assert.deepEqual(doc.entities['current/task/n:77'].history,
        [{ revision: 1, changeId: edit.changeId, seq: ack.seq }]);
    } finally {
      try { client?.close(); } finally { sync.close(); }
    }
  });
}
