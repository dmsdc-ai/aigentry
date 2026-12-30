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

const changes = [
  { kind: 'task', body: { title: 'Pack', project: 'trip', status: 'todo', priority: 'mid', note: '' } },
  { kind: 'note', body: { title: 'Route', project: 'trip', body: 'North', tags: '' } },
].map(row => ({ ...row, source: 'current', id: 'trip-' + row.kind, base: 0, changeId: 'new-' + row.kind }));
const deliveries = changes.map(change => ({ device: 'mac', ...change }));
const pending = deliveries.map(delivery => ({ delivery, status: 'pending' }));

function pin(path) {
  const { dev, ino } = statSync(path, { bigint: true });
  return dev + ':' + ino;
}

async function offline({ data, options, scope }, save = false) {
  const handle = openLocalDevice(options);
  const device = Object.freeze({ snapshot: handle.snapshot, enqueue: handle.enqueue });
  const grant = Object.freeze({ device, scope, authorize: (actual, row) =>
    equal(actual, scope) && deliveries.some(item => equal(item, row)) });
  const owner = Object.freeze({ acquire: () => grant, live: value => value === grant });
  try {
    const server = await launcher.startPairedDesktop({ data, port: 0, owner });
    try {
      if (save) {
        const { address, port } = server.address();
        assert.equal(address, '127.0.0.1');
        const origin = 'http://127.0.0.1:' + port;
        for (const change of changes) {
          const response = await fetch(origin + '/api/change', {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
            headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Aigentry': '1' },
            body: JSON.stringify(change),
          });
          await response.body.cancel();
          assert.equal(response.status, 200);
        }
      }
      return { snapshot: await handle.snapshot(), inspection: await server.inspectDeliveries(grant) };
    } finally {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  } finally { handle.close(); }
}

async function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'fake008-'));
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
  const identity = { deviceId: 'mac', source: 'current' };
  const options = Object.freeze({ ...destination, ...identity, directory, directoryId: pin(directory),
    privateKey: client.privateKey, serverKey: server.publicKey });
  openLocalDevice({ ...options, initialize: true }).close();
  const peerScope = { ...destination, privateKey: server.privateKey };
  const publicKey = client.publicKey.export({ type: 'spki', format: 'pem' });
  sync = createDeviceSync(canonical, { devices: [{ ...identity, publicKey }] },
    { scope: peerScope, directoryId: pin(canonical), initialize: true });
  const peer = createPeerServer({ ...peerScope, devices: new Map([['mac', client.publicKey]]), handle: sync });
  const journal = () => openJournal(join(canonical, 'device-sync'), undefined, 'existing');
  const initial = journal().read();
  const disk = () => openDataStore(data).store.snapshot();
  const scope = Object.freeze({ ...destination, ...identity, originStoreId: openDataStore(data).storeId,
    user: 'synthetic', task: '1368', session: 'fake008', attempt: 1, purpose: 'offline-pending-only' });
  const base = { data, options, scope, port: 0 };
  const saved = await offline(base, true);
  const local = disk();
  assert.deepEqual(local.history.map(row => [row.changeId, row.revision, row.status]),
    changes.map(row => [row.changeId, 1, 'applied']));
  const read = async () => {
    const state = await offline(base);
    assert.deepEqual(disk(), local);
    return state;
  };
  const baseline = await read();
  assert.deepEqual(baseline, saved);
  assert.deepEqual(baseline.snapshot.edits, pending);
  assert.deepEqual(baseline.inspection, changes.map(({ changeId }) => ({ changeId, delivery: 'pending' })));
  assert.deepEqual(journal().read(), initial);
  return { base, read, baseline, initial, journal, peer };
}

function activation(f, mode = 'approved') {
  const controller = new AbortController();
  let offlineLive = mode !== 'offline denied';
  let transportLive = mode !== 'transport denied';
  const authorized = new Set();
  let confirmed = false;
  const challenges = [];
  const frames = [];
  const acks = [];
  const offline = Object.freeze({
    live: () => offlineLive,
    authorize(scope, row) {
      if (!offlineLive || !equal(scope, f.base.scope) || !deliveries.some(item => equal(item, row)) ||
          (mode === 'row denied' && row.kind === 'note')) return false;
      authorized.add(row.changeId);
      return true;
    },
  });
  const transport = Object.freeze({
    live: () => transportLive,
    confirm(scope, snapshot) {
      confirmed = transportLive && mode !== 'snapshot denied' &&
        equal(scope, f.base.scope) && equal(snapshot, f.baseline.snapshot);
      return confirmed;
    },
  });
  async function exchange(frame) {
    const permitted = offlineLive && transportLive && confirmed && authorized.size === 2 &&
      !controller.signal.aborted;
    frames.push({ frame: structuredClone(frame), permitted });
    if (!permitted) throw new Error('Unauthorized exchange');
    const reply = await f.peer(frame);
    if (reply.type === 'challenge') {
      challenges.push(reply.type);
      if (mode === 'revoke offline') offlineLive = false;
      if (mode === 'revoke transport') transportLive = false;
      if (mode === 'abort') controller.abort();
    }
    if (frame.request?.op === 'push') acks.push(structuredClone(reply.response.ack));
    return reply;
  }
  const input = { ...f.base, offline, transport, exchange, signal: controller.signal };
  return { run: () => launcher.runPairedWorker(input), frames, acks, challenges };
}

function stranded({ snapshot }) {
  return snapshot.edits.filter(row => row.status === 'pending').length;
}

function verify(f, state, attempts) {
  const journal = f.journal();
  const doc = journal.read();
  assert.equal(doc.seq, f.initial.seq + 2);
  assert.equal(Object.keys(doc.entities).length, 2);
  assert.deepEqual(doc.conflicts, []);
  assert.deepEqual(state.inspection, []);
  assert.equal(state.snapshot.blocked, false);
  assert.equal(state.snapshot.since, doc.seq);
  const frames = attempts.flatMap(a => a.frames);
  assert.ok(frames.every(entry => entry.permitted));
  assert.deepEqual(frames.map(({ frame }) => frame.type), ['hello', 'commit', 'hello', 'commit', 'hello', 'commit']);
  const requests = frames.filter(({ frame }) => frame.type === 'commit').map(({ frame }) => frame.request);
  assert.deepEqual(requests.map(request => request.op), ['push', 'push', 'pull']);
  const { proof, ...query } = requests[2].query;
  assert.equal(typeof proof, 'string');
  assert.deepEqual(query, { device: 'mac', since: f.baseline.snapshot.since });
  const acks = attempts.flatMap(a => a.acks);
  assert.equal(acks.length, 2);
  assert.deepEqual(state.snapshot.edits, deliveries.map((delivery, i) => {
    const { proof, ...sent } = requests[i].delivery;
    assert.equal(typeof proof, 'string');
    assert.deepEqual(sent, delivery);
    const { source, kind, id, body, changeId } = delivery;
    const entity = doc.entities[source + '/' + kind + '/s:' + id];
    const seq = f.initial.seq + i + 1;
    assert.deepEqual(entity.history, [{ revision: 1, changeId, seq }]);
    assert.deepEqual(entity.head.body, body);
    const commit = journal.tokenForSeq(seq);
    assert.ok(journal.receipt(commit));
    const ack = { changeId, seq, commit };
    assert.deepEqual(acks[i], ack);
    return { delivery, status: 'committed', ack };
  }));
}

const available = typeof launcher.runPairedWorker === 'function';
test('stranded approved edits after one host recovery', async t => {
  const f = await fixture(t);
  const before = stranded(f.baseline);
  t.diagnostic('offline reopen pending=' + before + ' runPairedWorker available=' + available);
  assert.equal(before, 2);
  assert.ok(available, 'Missing launcher.runPairedWorker after offline baseline');
  const attempt = activation(f);
  await attempt.run();
  const state = await f.read();
  const after = stranded(state);
  const reduction = 100 * (before - after) / before;
  t.diagnostic('one recovery pending=' + after + ' reduction=' + reduction + '%');
  assert.equal(after, 0);
  assert.ok(reduction >= 86);
  verify(f, state, [attempt]);
});

test('concurrent activations admit a single writer', { skip: !available }, async t => {
  const f = await fixture(t);
  const attempts = [activation(f), activation(f)];
  const results = await Promise.allSettled(attempts.map(a => a.run()));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const loser = results.findIndex(result => result.status === 'rejected');
  assert.ok(results[loser].reason instanceof Error && !(results[loser].reason instanceof TypeError));
  assert.deepEqual(attempts[loser].frames, []);
  verify(f, await f.read(), attempts);
});

for (const mode of ['offline denied', 'transport denied', 'row denied', 'snapshot denied',
  'revoke offline', 'revoke transport', 'abort']) {
  test('no disclosure or commit on ' + mode, { skip: !available }, async t => {
    const f = await fixture(t);
    const attempt = activation(f, mode);
    await assert.rejects(attempt.run(), error => error instanceof Error && !(error instanceof TypeError));
    const challenge = mode.startsWith('revoke') || mode === 'abort';
    assert.deepEqual(attempt.challenges, challenge ? ['challenge'] : []);
    assert.deepEqual(attempt.frames.map(({ frame }) => frame.type), challenge ? ['hello'] : []);
    for (const { frame, permitted } of attempt.frames) {
      assert.ok(permitted);
      assert.equal(frame.request, undefined);
    }
    assert.deepEqual(f.journal().read(), f.initial);
    assert.deepEqual(await f.read(), f.baseline);
  });
}
