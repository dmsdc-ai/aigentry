import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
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
const local = { ...note, changeId: 'local-save', body: { ...note.body, body: 'Mac private marker' } };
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
  assert.doesNotMatch(JSON.stringify(state), /PRIVATE KEY|approved-pull-only|fake020/);
  return state.records;
}

function fixture(t, onPull) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'reverse-safety-'));
  const data = join(root, 'editor');
  const canonical = mkdtempSync(join(root, 'canonical-'));
  const owner = generateKeyPairSync('ed25519');
  const devices = new Map();
  let server, closing, mac, sync;
  t.after(async () => {
    try {
      if (closing) await closing;
      else if (server) await closeServer(server);
    } finally {
      mac?.close();
      sync?.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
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
  const registry = Array.from(devices, ([deviceId, key]) => ({ deviceId, source: 'current',
    publicKey: key.export({ type: 'spki', format: 'pem' }) }));
  const scope = { ...destination, privateKey: owner.privateKey };
  sync = createDeviceSync(canonical, { devices: registry },
    { scope, initialize: true, directoryId: pin(canonical) });
  const peer = createPeerServer({ ...scope, devices, handle: sync });
  const pulls = [];
  const frames = [];
  async function exchange(frame) {
    frames.push(JSON.stringify(frame));
    const reply = await peer(frame);
    frames.push(JSON.stringify(reply));
    if (frame.request?.op === 'pull') onPull();
    if (frame.request) pulls.push({ op: frame.request.op, since: frame.request.query?.since,
      status: reply.response.status, changes: structuredClone(reply.response.changes) });
    return reply;
  }
  function reopen() {
    mac?.close();
    mac = openLocalDevice({ ...receiver, exchange });
    return mac;
  }
  async function seed(changes) {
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
  return { data, pulls, frames, reopen, seed,
    journal: () => openJournal(join(canonical, 'device-sync')).read(),
    async listen(replicaImport) { server = await startServer({ data, port: 0, replicaImport }); },
    close() { closing ??= closeServer(server); },
    async records(storeId) {
      if (closing) await closing;
      if (!server || closing) {
        server = await startServer({ data, port: 0 });
        closing = undefined;
      }
      return readEditor(server, storeId);
    },
  };
}

const invalid = ['copied handle', 'wrong device', 'wrong generation', 'wrong editor', 'wrong purpose'];
for (const mode of [...invalid, 'deny', 'throw', 'promise', 'revoke', 'server close', 'device stop',
  'occupied', 'changeId collision', 'cached']) {
  test('reverse pull safety / ' + mode, { timeout: 30000 }, async t => {
    let allowed = true;
    const f = fixture(t, () => {
      // Revoke after the peer signs the reply, before the client receives it.
      if (mode === 'revoke') allowed = false;
    });
    const { store, storeId } = openDataStore(f.data);
    const collision = mode === 'occupied' || mode === 'changeId collision';
    const existing = mode === 'changeId collision' ? { ...local, id: 'other', changeId: note.changeId } : local;
    if (collision) assert.equal(store.apply(existing).status, 'applied');
    const before = store.snapshot();
    const expected = await f.seed(collision ? [note, task] : [note]);
    const canonical = f.journal();
    let device = f.reopen();
    const cursor = expected.at(-1).seq;
    if (mode === 'cached') {
      assert.equal(await device.start(), 'ok');
      device.stop();
      assert.deepEqual(await device.changes(), expected);
      device = f.reopen();
    }
    const scope = Object.freeze({ ...destination, deviceId: 'mac', source: 'current',
      originStoreId: storeId, user: 'synthetic', task: '1368', session: 'fake020', attempt: 1,
      purpose: 'approved-pull-only' });
    const overrides = {
      'wrong device': { deviceId: 'linux-editor' },
      'wrong generation': { generation: 2 },
      'wrong editor': { originStoreId: storeId.replace(/^./, digit => digit === '0' ? '1' : '0') },
      'wrong purpose': { purpose: 'offline-pending-only' },
    };
    const calls = [];
    const grant = Object.freeze({
      scope: Object.freeze({ ...scope, ...overrides[mode] }),
      device: mode === 'copied handle' ? Object.freeze({ ...device }) : device,
      authorize(actual, side) {
        calls.push({ actual, side, frozen: Object.isFrozen(side) && Object.isFrozen(side.body) });
        if (mode === 'deny') return false;
        if (mode === 'throw') throw new Error('synthetic denial');
        if (mode === 'promise') return Promise.resolve(true);
        if (mode === 'server close') f.close();
        if (mode === 'device stop') device.stop();
        return allowed;
      },
    });
    try { await f.listen(grant); }
    catch (error) {
      if (!invalid.includes(mode)) throw error;
      assert.doesNotMatch(error.message, /PRIVATE KEY|Mac private marker/);
    }
    if (mode !== 'cached') assert.deepEqual(f.frames, []);
    assert.equal(f.pulls.length, mode === 'cached' ? 1 : 0);
    const status = await device.start();
    if (mode === 'revoke') assert.equal(allowed, false);
    device.stop();
    if (mode === 'device stop') assert.ok(['ok', 'stopped'].includes(status));
    else assert.equal(status, 'ok');
    const first = { op: 'pull', since: 0, status: 'ok', changes: expected };
    assert.deepEqual(f.pulls, mode === 'cached' ? [first, { ...first, since: cursor, changes: [] }] : [first]);
    assert.doesNotMatch(f.frames.join('\n'), /Mac private marker|local-save|PRIVATE KEY|fake020|approved-pull-only/);
    assert.deepEqual(await device.changes(), expected);
    const state = await device.snapshot();
    assert.equal(state.since, cursor);
    assert.equal(state.blocked, false);
    assert.deepEqual(state.edits, []);
    if (invalid.includes(mode) || mode === 'cached') assert.deepEqual(calls, []);
    else {
      assert.ok(calls.length > 0);
      for (const { actual, side, frozen } of calls) {
        assert.deepEqual(actual, scope);
        assert.equal(frozen, true);
        assert.deepEqual(side, expected.find(row => row.changeId === side.changeId));
      }
    }
    const rows = await f.records(storeId);
    const after = openDataStore(f.data).store.snapshot();
    if (collision) {
      // A fresh independent task in the same pull proves the grant was active.
      assert.deepEqual(after.records.find(row => row.kind === 'note'), before.records[0]);
      assert.deepEqual(after.history[0], before.history[0]);
      assert.equal(after.history.length, 2);
      assert.equal(after.history[1].changeId, task.changeId);
      assert.deepEqual(after.conflicts, []);
      assert.equal(rows.length, 2);
      for (const { source, kind, id, body } of [existing, task]) {
        assert.deepEqual(rows.find(row => row.kind === kind), { source, kind, id, body, revision: 1 });
      }
    } else {
      assert.deepEqual(rows, []);
      assert.deepEqual(after, before);
    }
    f.close();
    device = f.reopen();
    assert.deepEqual(await device.changes(), expected);
    assert.deepEqual(await device.snapshot(), state);
    assert.deepEqual(await f.records(storeId), rows);
    const reopened = openDataStore(f.data).store;
    assert.deepEqual(reopened.snapshot(), after);
    assert.deepEqual(reopened.editorIntents(), []);
    assert.deepEqual(f.journal(), canonical);
  });
}
