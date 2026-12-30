import { fork } from 'node:child_process';
import { once } from 'node:events';
import { isDeepStrictEqual as equal } from 'node:util';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startServer } from '../apps/server/main.mjs';
import { openDataStore } from '../apps/server/store-api.mjs';
import { createDeviceSync } from '../apps/server/device-sync.mjs';
import { openLocalDevice } from '../modules/sync/local-device.mjs';
import { createPeerServer } from '../modules/sync/peer-channel.mjs';
import { openJournal } from '../modules/sync/journal.mjs';

const note = { source: 'current', kind: 'note', id: 'item-two', changeId: 'save-two', base: 0,
  body: { title: 'Route', project: 'demo', body: 'Bring maps', tags: '' } };
const task = { source: 'current', kind: 'task', id: 'item-one', changeId: 'save-one', base: 0,
  body: { title: 'Pack', project: 'demo', status: 'todo', priority: 'mid', note: '' } };

const destination = { serverId: 'linux', storeId: 'journal', generation: 1 };

function pin(path) {
  const { dev, ino } = statSync(path, { bigint: true });
  return `${dev}:${ino}`;
}

function closeServer(server) {
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

async function readEditor(server, storeId) {
  const { address, port } = server.address();
  assert.equal(address, '127.0.0.1');
  const origin = 'http://127.0.0.1:' + port;
  const response = await fetch(origin + '/api/state', {
    headers: { Origin: origin }, redirect: 'error', signal: AbortSignal.timeout(3000),
  });
  assert.equal(response.status, 200);
  const state = await response.json();
  assert.equal(state.storeId, storeId);
  assert.deepEqual(state.conflicts, []);
  assert.doesNotMatch(JSON.stringify(state), /PRIVATE KEY|approved-pull-only|fake005/);
  return state.records;
}

function binding(data, deviceId) {
  return Object.freeze({ ...destination, deviceId, source: 'current',
    originStoreId: openDataStore(data).storeId, user: 'synthetic', task: '1368',
    session: 'fake005', attempt: 1, purpose: 'approved-pull-only' });
}

// Only this fixture's joined child exits. Release its device lease normally,
// then exit inside the guard without returning permission to publish the slot.
async function interrupt() {
  setTimeout(() => process.exit(90), 15000);
  const [{ options, data, expected, cut }] = await once(process, 'message');
  options.privateKey = createPrivateKey(options.privateKey);
  options.serverKey = createPublicKey(options.serverKey);
  const device = openLocalDevice({ ...options, async exchange(frame) {
    const reply = once(process, 'message');
    process.send(frame);
    return (await reply)[0];
  } });
  const scope = binding(data, options.deviceId);
  let calls = 0;
  const replicaImport = Object.freeze({ device, scope, authorize(actual, side) {
    if (!equal(actual, scope) || !equal(side, expected[calls])) process.exit(91);
    if (++calls === cut) {
      device.close();
      process.exit(70 + cut);
    }
    return true;
  } });
  await startServer({ data, port: 0, replicaImport });
  await device.start();
  process.exit(92);
}

async function probe(t, cut) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'reverse-cut-'));
  let sync;
  t.after(() => {
    try { sync?.close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  const data = join(root, 'editor');
  const canonical = mkdtempSync(join(root, 'canonical-'));
  const owner = generateKeyPairSync('ed25519');
  const devices = new Map();
  function provision(deviceId) {
    const directory = mkdtempSync(join(root, deviceId + '-'));
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    devices.set(deviceId, publicKey);
    const options = { ...destination, deviceId, source: 'current', directory,
      directoryId: pin(directory), privateKey, serverKey: owner.publicKey };
    openLocalDevice({ ...options, initialize: true }).close();
    return options;
  }
  const linux = provision('linux-editor');
  const receiver = provision('mac');
  const control = provision('mac-control');
  const registry = Array.from(devices, ([deviceId, key]) => ({ deviceId, source: 'current',
    publicKey: key.export({ type: 'spki', format: 'pem' }) }));
  const scope = { ...destination, privateKey: owner.privateKey };
  sync = createDeviceSync(canonical, { devices: registry },
    { scope, initialize: true, directoryId: pin(canonical) });
  async function seed(changes) {
    const peer = createPeerServer({ ...scope, devices, handle: sync });
    const sender = openLocalDevice({ ...linux, exchange: frame => peer(frame) });
    try {
      for (const change of changes) assert.equal(await sender.enqueue(change), 'pending');
      assert.equal(await sender.start(), 'ok');
      sender.stop();
      const { edits } = await sender.snapshot();
      assert.deepEqual(edits.map(row => [row.status, row.ack?.changeId]),
        changes.map(row => ['committed', row.changeId]));
      return changes.map(({ base, ...change }, i) => ({
        ...change, revision: 1, seq: edits[i].ack.seq, key: 'current/' + change.kind + '/s:' + change.id,
      }));
    } finally { sender.close(); }
  }
  const expected = await seed([task, note]);
  const journal = () => openJournal(join(canonical, 'device-sync')).read();
  const before = journal();
  const canonicalCount = Object.keys(before.entities).length;
  assert.equal(canonicalCount, 2);
  assert.equal(Object.keys(before.changes).length, 2);
  assert.deepEqual(before.conflicts, []);
  const records = expected.map(({ source, kind, id, body, revision }) =>
    ({ source, kind, id, body, revision }));
  const pushes = [];
  function channel(deviceId) {
    const peer = createPeerServer({ ...scope, devices, handle: sync });
    const pulls = [];
    async function exchange(frame) {
      if (frame.request?.op === 'push') pushes.push(frame.deviceId);
      assert.equal(frame.deviceId, deviceId);
      if (frame.request) assert.equal(frame.request.op, 'pull');
      const reply = await peer(frame);
      if (frame.request) {
        assert.equal(reply.response.status, 'ok');
        assert.equal(reply.response.cursor, before.seq);
        pulls.push({ since: frame.request.query.since, changes: structuredClone(reply.response.changes) });
      }
      return reply;
    }
    return { exchange, pulls };
  }

  const initial = channel(receiver.deviceId);
  const child = fork(new URL(import.meta.url), ['--interrupt'], {
    execArgv: [], env: {}, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const joined = once(child, 'close');
  let wireError;
  child.on('message', async frame => {
    try { child.send(await initial.exchange(frame)); }
    catch (error) { wireError = error; child.send(null); }
  });
  child.send({ data, expected, cut, options: { ...receiver,
    privateKey: receiver.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    serverKey: receiver.serverKey.export({ type: 'spki', format: 'pem' }),
  } });
  const exit = await joined;
  if (wireError) throw wireError;
  assert.deepEqual(exit, [70 + cut, null], 'child must exit inside the selected authorization');
  assert.deepEqual(initial.pulls, [{ since: 0, changes: expected }]);
  const interrupted = openDataStore(data).store.snapshot();
  const publicRows = snapshot => snapshot.records.map(({ source, kind, id, body, revision }) =>
    ({ source, kind, id, body, revision }));
  assert.deepEqual(publicRows(interrupted), records.slice(0, cut - 1));
  assert.deepEqual(interrupted.records.map(row => row.changeId), expected.slice(0, cut - 1).map(row => row.changeId));
  assert.equal(interrupted.history.length, cut - 1);
  assert.deepEqual(interrupted.conflicts, []);

  async function observe(options, editor, fresh) {
    const link = channel(options.deviceId);
    const device = openLocalDevice({ ...options, exchange: link.exchange });
    let server;
    try {
      const prior = await device.snapshot();
      assert.deepEqual(prior.edits, []);
      assert.equal(prior.blocked, false);
      if (fresh) assert.equal(prior.since, 0);
      else assert.ok(prior.since === 0 || prior.since === before.seq);
      assert.deepEqual(await device.changes(), fresh ? [] : expected);
      const grant = binding(editor, options.deviceId);
      const approved = [];
      const unauthorized = [];
      const replicaImport = Object.freeze({ device, scope: grant, authorize(actual, side) {
        if (!equal(actual, grant) || !expected.some(row => equal(row, side)) ||
            !link.pulls.some(pull => pull.changes.some(row => equal(row, side)))) {
          unauthorized.push(side.changeId);
          return false;
        }
        approved.push(side.changeId);
        return true;
      } });
      server = await startServer({ data: editor, port: 0, replicaImport });
      assert.deepEqual(await readEditor(server, grant.originStoreId), fresh ? [] : publicRows(interrupted));
      assert.deepEqual(approved, []);
      assert.deepEqual(unauthorized, []);
      assert.deepEqual(link.pulls, []);
      assert.equal(await device.start(), 'ok');
      const firstCursor = (await device.snapshot()).since;
      const firstApproved = approved.slice();
      const rows = await readEditor(server, grant.originStoreId);
      assert.equal(await device.reconnect(), 'ok');
      device.stop();
      const stable = await readEditor(server, grant.originStoreId);
      const state = await device.snapshot();
      const persisted = openDataStore(editor).store.snapshot();
      const missingOrWrong = records.filter(record => !stable.some(row => equal(row, record))).length;
      const duplicates = stable.length - new Set(stable.map(row =>
        JSON.stringify([row.source, row.kind, row.id]))).size;
      t.diagnostic(JSON.stringify({ cut, fresh, canonicalCount, signedSides: initial.pulls[0].changes.length,
        cursorAtOpen: prior.since, cursor: state.since, signedPulls: link.pulls.map(p =>
          ({ since: p.since, sides: p.changes.length })), approved, unauthorized, missingOrWrong,
        duplicates, history: persisted.history.length, pushes: pushes.length }));
      assert.ok(link.pulls.length >= 2);
      assert.deepEqual(link.pulls[0], {
        since: prior.since, changes: prior.since === 0 ? expected : [],
      });
      assert.equal(firstCursor, before.seq);
      for (const pull of link.pulls.slice(1)) {
        assert.deepEqual(pull, { since: before.seq, changes: [] });
      }
      assert.deepEqual(approved, firstApproved);
      assert.deepEqual(unauthorized, [], 'cached sides alone cannot authorize projection');
      assert.deepEqual(pushes, []);
      assert.deepEqual(state.edits, []);
      assert.equal(state.blocked, false);
      assert.equal(state.since, before.seq);
      assert.deepEqual(await device.changes(), expected);
      assert.deepEqual(journal(), before);
      assert.equal(missingOrWrong, 0, 'missing or wrong editor records after authenticated pull');
      assert.equal(duplicates, 0);
      assert.equal(stable.length, 2);
      assert.deepEqual(rows, stable);
      assert.deepEqual(publicRows(persisted), stable);
      assert.deepEqual(persisted.records.map(row => row.changeId).sort(), expected.map(row => row.changeId).sort());
      assert.deepEqual(persisted.conflicts, []);
      assert.equal(persisted.history.length, 2);
      assert.deepEqual(approved, expected.slice(fresh ? 0 : cut - 1).map(side => side.changeId));
    } finally {
      try { if (server) await closeServer(server); }
      finally { device.close(); }
    }
  }

  await observe(control, join(root, 'control-editor'), true);
  await observe(receiver, data, false);
}

if (process.argv[2] === '--interrupt' && process.send) {
  await interrupt();
} else {
  for (const cut of [1, 2]) {
    test('recover after process exit before editor commit ' + cut, { timeout: 60000 },
      t => probe(t, cut));
  }
}
