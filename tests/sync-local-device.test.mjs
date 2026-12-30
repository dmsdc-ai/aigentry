import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDeviceSync } from '../apps/server/device-sync.mjs';
import { openJournal } from '../modules/sync/journal.mjs';
import { openLocalDevice } from '../modules/sync/local-device.mjs';
import { createPeerServer } from '../modules/sync/peer-channel.mjs';

const edits = [
  { kind: 'task', id: 71, changeId: 'offline-task', base: 0, body: { title: 'Pack' } },
  { kind: 'note', id: 71, changeId: 'offline-note', base: 0, body: { text: 'Bring maps' } },
];
const deviceId = 'phone';
const scope = { serverId: 'linux', storeId: 'journal' };
const keys = () => generateKeyPairSync('ed25519');

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'local-sync-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = mkdtempSync(join(root, 'client-'));
  const { dev, ino } = statSync(directory, { bigint: true });
  const directoryId = `${dev}:${ino}`;
  return { base: root, directory, directoryId, root: mkdtempSync(join(root, 'server-')),
    phone: keys(), server: keys() };
}

function options(f, generation = 1) {
  return { ...scope, generation, deviceId, directory: f.directory, directoryId: f.directoryId,
    privateKey: f.phone.privateKey, serverKey: f.server.publicKey };
}

function peer(f, generation = 1, revoked = false) {
  const publicKey = f.phone.publicKey.export({ type: 'spki', format: 'pem' });
  const sync = createDeviceSync(f.root, { devices: [{ deviceId, source: 'current', publicKey, revoked }] });
  const exchange = createPeerServer({ ...scope, generation, privateKey: f.server.privateKey,
    devices: new Map([[deviceId, f.phone.publicKey]]), handle: request => sync(request) });
  return { exchange, close: () => sync.close() };
}

const journal = f => openJournal(join(f.root, 'device-sync'));
const history = f => journal(f).store.snapshot().history;

// Each phase exits before the next opens the same directories. Generated
// key bytes travel over private IPC. No client snapshot is passed back in.
async function phase(f, generation) {
  const remote = generation ? peer(f, generation) : null;
  const pushes = [];
  const config = options(f, generation || 1);
  if (generation === 0) config.initialize = true;
  const before = remote && history(f).length;
  if (remote) config.exchange = async frame => {
    const reply = await remote.exchange(frame);
    if (frame.request?.op === 'push') {
      const { request, challenge } = frame;
      pushes.push({ request, challenge, result: reply.response });
      if (request.delivery.changeId === edits[generation - 1]?.changeId &&
          journal(f).receipt(reply.response.ack.commit)) throw Error('lost ACK');
    }
    return reply;
  };
  let client;
  try {
    client = openLocalDevice(config);
    if (!remote) {
      for (const edit of edits) assert.equal(await client.enqueue(edit), 'pending');
    } else {
      assert.equal(await client.reconnect(), generation <= 2 ? 'retry' : 'ok');
    }
    const { edits: rows, since } = await client.snapshot();
    return { pushes, rows, since, changes: await client.changes(), before,
      after: remote && history(f).length };
  } finally {
    try { client?.close(); } finally { remote?.close(); }
  }
}

async function runChild(f, generation) {
  const child = fork(new URL(import.meta.url), ['local-sync-phase'], {
    // The child inherits no environment, so it gets its own private temp folder.
    execArgv: [], env: { TMPDIR: mkdtempSync(join(f.base, 'tmp-')) }, serialization: 'advanced', timeout: 15000,
  });
  const done = once(child, 'close');
  let report;
  child.on('message', value => { report = value; });
  const encode = pair => pair.privateKey.export({ type: 'pkcs8', format: 'der' });
  child.send({ f: { directory: f.directory, directoryId: f.directoryId, root: f.root,
    phone: encode(f.phone), server: encode(f.server) }, generation });
  assert.deepEqual(await done, [0, null], 'child phase ' + generation);
  assert.ok(report);
  return report;
}

if (process.send && process.argv[2] === 'local-sync-phase') {
  const [{ f, generation }] = await once(process, 'message');
  for (const name of ['phone', 'server']) {
    const privateKey = createPrivateKey({ key: f[name], type: 'pkcs8', format: 'der' });
    f[name] = { privateKey, publicKey: createPublicKey(privateKey) };
  }
  try {
    process.send(await phase(f, generation));
  } finally {
    process.disconnect();
  }
} else {
  test('offline task and note survive process restarts and one lost ACK each', async t => {
    const f = fixture(t);
    const offline = await runChild(f, 0);
    const first = await runChild(f, 1);
    const second = await runChild(f, 2);
    const recovered = await runChild(f, 3);
    // Each lost response was recorded before the client could receive it.
    const originalAcks = [first, second].map(phase => phase.pushes.at(-1).result.ack);
    for (const [i, state] of [offline, first, second, recovered].entries()) {
      assert.deepEqual(state.rows, edits.map((edit, index) => ({
        delivery: { device: deviceId, source: 'current', ...edit },
        status: i > index + 1 ? 'committed' : 'pending',
        ...(i > index + 1 ? { ack: originalAcks[index] } : {}),
      })));
      if (i < 3) {
        assert.equal(state.since, 0);
        assert.deepEqual(state.changes, []);
      }
    }
    assert.deepEqual([first, second, recovered].map(p => p.pushes.length), [1, 2, 1]);
    assert.deepEqual([first.after, second.before, second.after, recovered.before, recovered.after],
      [1, 1, 2, 2, 2].map(n => first.before + n));

    const store = journal(f);
    const doc = store.read();
    assert.equal(Object.keys(doc.entities).length, 2);
    assert.equal(Object.keys(doc.changes).length, 2);
    const expected = edits.map(({ kind, id, body, changeId }, i) => {
      const original = [first, second][i].pushes.at(-1);
      const replay = [second, recovered][i].pushes[0];
      assert.equal(original.result.status, 'committed');
      assert.equal(original.result.ack.changeId, changeId);
      assert.ok(store.receipt(original.result.ack.commit));
      assert.ok(original.challenge && replay.challenge);
      assert.notEqual(replay.challenge, original.challenge);
      assert.deepEqual(replay.request, original.request);
      assert.deepEqual(replay.result, { ...original.result, replayed: true });
      const key = 'current/' + kind + '/n:' + id;
      const seq = original.result.ack.seq;
      const entity = doc.entities[key];
      assert.deepEqual(entity.history, [{ revision: 1, changeId, seq }]);
      assert.deepEqual(entity.head.body, body);
      assert.deepEqual(entity.retained, []);
      return { key, source: 'current', kind, id, body, changeId, seq, revision: 1 };
    });
    assert.deepEqual(recovered.changes, expected);
    assert.equal(recovered.since, doc.seq);
    const reopened = openLocalDevice(options(f, 3));
    try {
      assert.deepEqual(await reopened.changes(), expected);
      assert.deepEqual((await reopened.snapshot()).edits, recovered.rows);
      assert.equal((await reopened.snapshot()).since, doc.seq);
    } finally { reopened.close(); }
    const again = await runChild(f, 4);
    assert.deepEqual(again.pushes, []);
    assert.deepEqual(again.rows, recovered.rows);
    assert.deepEqual(again.changes, expected);
    assert.equal(again.after, recovered.after);
  });

  test('automatic retry retains the original head and stale edit across reopen', async t => {
    const f = fixture(t);
    const remote = peer(f);
    let offline = true;
    const client = openLocalDevice({ ...options(f), initialize: true, intervalMs: 25, async exchange(frame) {
      if (offline) throw Error('offline');
      return remote.exchange(frame);
    } });
    const stale = { ...edits[0], changeId: 'stale', body: { title: 'Unpack' } };
    let sides;
    try {
      await client.enqueue(edits[0]);
      await client.enqueue(stale);
      assert.equal(await client.start(), 'retry');
      offline = false;
      for (let i = 0; i < 200; i++) {
        await new Promise(resolve => setTimeout(resolve, 25));
        sides = await client.changes();
        if (sides.length === 2 && (await client.snapshot()).since === sides[1].seq) break;
      }
      client.stop();
      assert.deepEqual((await client.snapshot()).edits.map(row => row.status), ['committed', 'conflict']);
      assert.equal(sides.length, 2);
      assert.deepEqual(sides.map(side => side.body), [edits[0].body, stale.body]);
      assert.equal(sides[1].retained, true);
      assert.equal(sides[1].reason, 'stale-base');
      assert.equal(sides[1].changeId, stale.changeId);
      assert.ok(sides[1].seq > sides[0].seq);
      assert.equal((await client.snapshot()).since, sides[1].seq);
    } finally { client.close(); remote.close(); }
    const reopened = openLocalDevice(options(f));
    try { assert.deepEqual(await reopened.changes(), sides); }
    finally { reopened.close(); }
  });

  test('stop during challenge prevents disclosure and leaves the edit pending', async t => {
    const f = fixture(t);
    const remote = peer(f);
    const frames = [];
    const client = openLocalDevice({ ...options(f), initialize: true, async exchange(frame) {
      frames.push(frame.type);
      const reply = await remote.exchange(frame);
      client.stop();
      return reply;
    } });
    try {
      await client.enqueue(edits[0]);
      assert.equal(await client.start(), 'stopped');
      assert.deepEqual(frames, ['hello']);
      assert.equal((await client.snapshot()).edits[0].status, 'pending');
    } finally { client.close(); remote.close(); }
  });

  test('authenticated revocation persists and prevents any further exchange', async t => {
    const f = fixture(t);
    const remote = peer(f, 1, true);
    let calls = 0;
    const config = { ...options(f), async exchange(frame) {
      calls++;
      return remote.exchange(frame);
    } };
    let client = openLocalDevice({ ...config, initialize: true });
    try {
      await client.enqueue(edits[0]);
      assert.equal(await client.reconnect(), 'quarantined');
      client.close();
      client = openLocalDevice(config);
      assert.equal(await client.enqueue(edits[1]), 'quarantined');
      assert.equal(await client.reconnect(), 'quarantined');
      const state = await client.snapshot();
      assert.equal(state.blocked, true);
      assert.deepEqual(state.edits.map(row => row.status), ['quarantined', 'quarantined']);
      assert.equal(calls, 2);
      assert.deepEqual(await client.changes(), []);
    } finally { client.close(); remote.close(); }
  });

  test('rejects credential fields without echoing values and refuses identity changes', async t => {
    const f = fixture(t);
    const config = options(f);
    const client = openLocalDevice({ ...config, initialize: true });
    try {
      const body = { nested: [{ access_token: 'redaction-canary' }] };
      await assert.rejects(async () => client.enqueue({ ...edits[0], body }), error => {
        assert.doesNotMatch(String(error), /redaction-canary/);
        return true;
      });
      assert.deepEqual((await client.snapshot()).edits, []);
      await client.enqueue(edits[0]);
    } finally { client.close(); }
    for (const change of [{ storeId: 'other' }, { serverId: 'other' },
      { serverKey: keys().publicKey }, { privateKey: keys().privateKey }]) {
      assert.throws(() => openLocalDevice({ ...config, ...change }));
    }
    const reopened = openLocalDevice(config);
    try { assert.equal(await reopened.enqueue(edits[0]), 'pending'); }
    finally { reopened.close(); }
  });
}
