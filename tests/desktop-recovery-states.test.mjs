import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { isDeepStrictEqual as equal } from 'node:util';
import * as launcher from '../apps/desktop/launcher.mjs';
import { openDataStore } from '../apps/server/store-api.mjs';
import { createDeviceSync } from '../apps/server/device-sync.mjs';
import { openLocalDevice } from '../modules/sync/local-device.mjs';
import { createPeerServer } from '../modules/sync/peer-channel.mjs';
import { openJournal } from '../modules/sync/journal.mjs';

const note = { source: 'current', kind: 'note', id: 'field-log', changeId: 'log-first', base: 0,
  body: { title: 'Observation', project: 'garden', body: 'First bloom', tags: '' } };
const delivery = { device: 'desk', ...note };
const approves = scope => (actual, row) => equal(actual, scope) && equal(row, delivery);

function pin(path) {
  const { dev, ino } = statSync(path, { bigint: true });
  return dev + ':' + ino;
}

async function offline({ data, options, scope }, save = false) {
  const handle = openLocalDevice(options);
  const device = Object.freeze({ snapshot: handle.snapshot, enqueue: handle.enqueue });
  const grant = Object.freeze({ device, scope, authorize: approves(scope) });
  const owner = Object.freeze({ acquire: () => grant, live: value => value === grant });
  try {
    const server = await launcher.startPairedDesktop({ data, port: 0, owner });
    try {
      if (save) {
        const { address, port } = server.address();
        assert.equal(address, '127.0.0.1');
        const origin = 'http://127.0.0.1:' + port;
        const response = await fetch(origin + '/api/change', {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
          headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Aigentry': '1' },
          body: JSON.stringify(note),
        });
        await response.body.cancel();
        assert.equal(response.status, 200);
      }
      return { snapshot: await handle.snapshot(), inspection: await server.inspectDeliveries(grant) };
    } finally {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  } finally { handle.close(); }
}

async function fixture(t, interruption) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'fake009-'));
  let sync;
  t.after(() => {
    try { sync?.close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  const data = join(root, 'data');
  const directory = mkdtempSync(join(root, 'device-'));
  const canonical = mkdtempSync(join(root, 'journal-'));
  const server = generateKeyPairSync('ed25519');
  const client = generateKeyPairSync('ed25519');
  const destination = { serverId: 'linux', storeId: 'journal', generation: 1 };
  const identity = { deviceId: 'desk', source: 'current' };
  const options = Object.freeze({ ...destination, ...identity, directory, directoryId: pin(directory),
    privateKey: client.privateKey, serverKey: server.publicKey });
  openLocalDevice({ ...options, initialize: true }).close();
  const peerScope = { ...destination, privateKey: server.privateKey };
  const publicKey = client.publicKey.export({ type: 'spki', format: 'pem' });
  sync = createDeviceSync(canonical, { devices: [{ ...identity, publicKey }] },
    { scope: peerScope, directoryId: pin(canonical), initialize: true });
  const peer = createPeerServer({ ...peerScope, devices: new Map([['desk', client.publicKey]]), handle: request => {
    admit(request);
    return sync(request);
  } });
  const journal = () => openJournal(join(canonical, 'device-sync'), undefined, 'existing');
  const initial = journal().read();
  const disk = () => openDataStore(data).store.snapshot();
  const scope = Object.freeze({ ...destination, ...identity, originStoreId: openDataStore(data).storeId,
    user: 'synthetic', task: '1368', session: 'fake009', attempt: 1, purpose: 'offline-pending-only' });
  const base = { data, options, scope, port: 0 };
  const saved = await offline(base, true);
  const local = disk();
  assert.deepEqual(local.history.map(row => [row.changeId, row.revision, row.status]),
    [[note.changeId, 1, 'applied']]);
  const read = async () => {
    const state = await offline(base);
    assert.deepEqual(disk(), local);
    return state;
  };
  const baseline = await read();
  assert.deepEqual(baseline, saved);
  assert.deepEqual(baseline.snapshot.edits, [{ delivery, status: 'pending' }]);
  assert.deepEqual(baseline.inspection, [{ changeId: note.changeId, delivery: 'pending' }]);
  assert.deepEqual(journal().read(), initial);

  assert.equal(typeof launcher.runPairedWorker, 'function');
  const frames = [];
  const { signal } = new AbortController();
  let authorized = false, confirmed = false, live = true, ack;
  const offlineGrant = Object.freeze({
    live: () => true,
    authorize(actual, row) {
      authorized = approves(scope)(actual, row);
      return authorized;
    },
  });
  const transport = Object.freeze({
    live: () => live,
    confirm(actual, snapshot) {
      confirmed = live && equal(actual, scope) && equal(snapshot, baseline.snapshot);
      return confirmed;
    },
  });
  function admit(request) {
    assert.ok(live && authorized && confirmed && !signal.aborted);
    if (!request) return;
    const op = ack ? 'pull' : 'push';
    assert.equal(request.op, op);
    const { proof, ...payload } = op === 'push' ? request.delivery : request.query;
    assert.equal(typeof proof, 'string');
    assert.deepEqual(payload, ack ? { device: 'desk', since: 0 } : delivery);
  }
  async function exchange(frame) {
    frames.push(frame.request?.op ?? frame.type);
    admit(frame.request);
    const reply = await peer(frame);
    if (frame.request?.op === 'push') {
      ack = structuredClone(reply.response.ack);
      if (interruption === 'lost reply') throw new Error('Disconnected after peer commit');
      if (interruption === 'revoked transport') live = false;
    }
    return reply;
  }
  function verifyPeer() {
    const log = journal();
    const doc = log.read();
    const seq = initial.seq + 1;
    assert.equal(doc.seq, seq);
    assert.deepEqual(doc.conflicts, []);
    const [entity] = Object.values(doc.entities);
    assert.equal(Object.keys(doc.entities).length, 1);
    assert.deepEqual(entity.head.body, note.body);
    assert.deepEqual(entity.history, [{ changeId: note.changeId, revision: 1, seq }]);
    const commit = log.tokenForSeq(seq);
    assert.ok(log.receipt(commit));
    assert.deepEqual(ack, { changeId: note.changeId, seq, commit });
    return ack;
  }
  const run = () => launcher.runPairedWorker({ ...base, offline: offlineGrant, transport, exchange, signal });
  return { run, frames, verifyPeer, read, options, baseline, journal, initial };
}

const refused = error => error instanceof Error && !(error instanceof TypeError);

test('one approved note stays committed through two offline reopens', async t => {
  const f = await fixture(t);
  await f.run();
  const ack = f.verifyPeer();
  const state = await f.read();
  assert.deepEqual(state.inspection, []);
  assert.equal(state.snapshot.blocked, false);
  assert.equal(state.snapshot.since, ack.seq);
  assert.deepEqual(state.snapshot.edits, [{ delivery, status: 'committed', ack }]);
  assert.deepEqual(await f.read(), state);
  assert.deepEqual(f.frames, ['hello', 'push', 'hello', 'pull']);
  f.verifyPeer();
});

for (const reason of ['lost reply', 'revoked transport']) {
  test(reason + ' after peer commit leaves the note pending without replay', async t => {
    const f = await fixture(t, reason);
    await assert.rejects(f.run(), refused);
    assert.deepEqual(await f.read(), f.baseline);
    assert.deepEqual(f.frames, ['hello', 'push']);
    f.verifyPeer();
  });
}

test('an existing offline device lease prevents recovery and remains usable', async t => {
  const f = await fixture(t);
  const owner = openLocalDevice(f.options);
  try {
    await assert.rejects(f.run(), refused);
    assert.deepEqual(await owner.snapshot(), f.baseline.snapshot);
  } finally { owner.close(); }
  assert.deepEqual(f.frames, []);
  assert.deepEqual(f.journal().read(), f.initial);
  assert.deepEqual(await f.read(), f.baseline);
});
