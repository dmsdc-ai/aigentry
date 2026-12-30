import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, statSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { isDeepStrictEqual as equal } from 'node:util';
import { startServer, startPairedServer } from '../apps/server/main.mjs';
import { openDataStore } from '../apps/server/store-api.mjs';
import { createDeviceSync } from '../apps/server/device-sync.mjs';
import { openLocalDevice } from '../modules/sync/local-device.mjs';
import { createPeerServer } from '../modules/sync/peer-channel.mjs';
import { openJournal } from '../modules/sync/journal.mjs';

const destination = { serverId: 'linux', storeId: 'journal', generation: 1 };
const originals = [
  { kind: 'task', body: { title: 'Visit', project: 'trip', status: 'todo', priority: 'mid', note: '' } },
  { kind: 'note', body: { title: 'Map', project: 'trip', body: 'East', tags: '' } },
].map(row => ({ ...row, source: 'current', id: 'trip-' + row.kind, base: 0, changeId: 'new-' + row.kind }));
const edits = originals.map(row => ({ ...row, base: 1, changeId: 'rev-' + row.kind,
  body: { ...row.body, title: row.body.title + ' revised' } }));

function pin(path) {
  const { dev, ino } = statSync(path, { bigint: true });
  return dev + ':' + ino;
}

function files(path) {
  return readdirSync(path, { withFileTypes: true }).map(entry => {
    const child = join(path, entry.name);
    return [entry.name, entry.isDirectory() ? files(child) : readFileSync(child)];
  });
}

async function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'fake011-'));
  const data = join(root, 'data');
  const owner = generateKeyPairSync('ed25519');
  const devices = new Map();
  const handles = new Set();
  let sync;
  t.after(() => {
    for (const handle of handles) handle.close();
    sync?.close();
    rmSync(root, { recursive: true, force: true });
  });
  function provision(deviceId) {
    const directory = mkdtempSync(join(root, 'device-'));
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    devices.set(deviceId, publicKey);
    const options = { ...destination, directory, directoryId: pin(directory), privateKey,
      serverKey: owner.publicKey, deviceId, source: 'current' };
    openLocalDevice({ ...options, initialize: true }).close();
    return options;
  }
  const sender = provision('mac');
  const receiver = provision('linux-editor');
  const canonical = mkdtempSync(join(root, 'journal-'));
  const scope = { ...destination, privateKey: owner.privateKey };
  const registry = Array.from(devices, ([deviceId, key]) => ({ deviceId, source: 'current',
    publicKey: key.export({ type: 'spki', format: 'pem' }) }));
  sync = createDeviceSync(canonical, { devices: registry },
    { scope, directoryId: pin(canonical), initialize: true });
  const peer = createPeerServer({ ...scope, devices, handle: sync });
  const writer = openLocalDevice({ ...sender, exchange: peer });
  try {
    for (const change of originals) assert.equal(await writer.enqueue(change), 'pending');
    assert.equal(await writer.reconnect(), 'ok');
  } finally { writer.close(); }
  const journal = () => openJournal(join(canonical, 'device-sync'), undefined, 'existing').read();
  const initial = journal();
  const sides = originals.map(({ source, kind, id, body, changeId }) => {
    const key = source + '/' + kind + '/s:' + id;
    return { source, kind, id, body, changeId, key, revision: 1, seq: initial.entities[key].head.seq };
  });
  const frames = [], decisions = [];
  function exchange(frame) {
    frames.push(structuredClone(frame));
    return peer(frame);
  }
  const binding = { ...destination, source: 'current', deviceId: receiver.deviceId,
    originStoreId: openDataStore(data).storeId, user: 'synthetic', task: '1368', session: 'fake011', attempt: 1 };
  const deliveries = edits.map(change => ({ device: receiver.deviceId, ...change }));
  function grant(online) {
    const handle = openLocalDevice(online ? { ...receiver, exchange } : receiver);
    handles.add(handle);
    const scope = Object.freeze({ ...binding, purpose: online ? 'approved-pull-only' : 'offline-pending-only' });
    const device = online ? handle : Object.freeze({ snapshot: handle.snapshot, enqueue: handle.enqueue });
    const value = Object.freeze({ device, scope, authorize(actual, row) {
      decisions.push(row.changeId);
      return equal(actual, scope) && (online ? sides : deliveries).some(item => equal(item, row));
    } });
    return { handle, value, close() { handles.delete(handle); handle.close(); } };
  }
  return { options: { data, port: 0 }, grant, frames, decisions, journal, initial, sides, deliveries,
    disk: () => openDataStore(data).store.snapshot(), tree: () => files(root) };
}

async function close(server) {
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

async function refusal(f, start, options) {
  const before = f.tree();
  let server;
  try {
    await assert.rejects(async () => { server = await start(options); }, Error);
  } finally { if (server) await close(server); }
  assert.deepEqual(f.frames, []);
  assert.deepEqual(f.decisions, []);
  assert.deepEqual(f.tree(), before);
  assert.deepEqual(f.journal(), f.initial);
}

test('JS entry points are distinct and neither accepts a pairing flag', async t => {
  assert.notEqual(startPairedServer, startServer);
  const f = await fixture(t);
  const { value } = f.grant(true);
  for (const start of [startServer, startPairedServer]) {
    await refusal(f, start, { ...f.options, replicaImport: value, paired: true });
  }
  await refusal(f, startPairedServer, f.options);
});

for (const field of ['editorIntent', 'replicaImport']) {
  for (const reason of ['mutable', 'wrong purpose', 'wrong origin', 'wrong generation', 'invalid attempt',
    'accessor', 'inherited', 'stopped', 'closed', 'other grant malformed',
    ...(field === 'editorIntent' ? ['managed'] : [])]) {
    test('paired refuses ' + field + ' / ' + reason + ' before dispatch', async t => {
      const f = await fixture(t);
      const online = field === 'replicaImport';
      const { value, handle, close } = f.grant(online);
      const options = { ...f.options, [field]: value };
      const patch = {
        'wrong purpose': { purpose: online ? 'offline-pending-only' : 'approved-pull-only' },
        'wrong origin': { originStoreId: '0'.repeat(32) },
        'wrong generation': { generation: 2 },
        'invalid attempt': { attempt: 0 },
      }[reason];
      let reads = 0;
      if (patch) options[field] = Object.freeze({ ...value, scope: Object.freeze({ ...value.scope, ...patch }) });
      if (reason === 'mutable') options[field] = { ...value };
      if (reason === 'managed') options[field] = Object.freeze({ ...value, managed: true });
      if (reason === 'accessor') Object.defineProperty(options, field, { get() { reads++; return value; } });
      if (reason === 'inherited') {
        delete options[field];
        Object.setPrototypeOf(options, { [field]: value });
      }
      if (reason === 'other grant malformed') options[online ? 'editorIntent' : 'replicaImport'] = Object.freeze({});
      if (reason === 'stopped') handle.stop();
      if (reason === 'closed') close();
      await refusal(f, startPairedServer, options);
      assert.equal(reads, 0);
      if (reason !== 'closed') {
        assert.equal((await handle.snapshot()).since, 0);
        assert.deepEqual(await handle.changes(), []);
      }
    });
  }
}

test('paired replica detaches before pull, reattaches once, then stops without consuming more', async t => {
  const f = await fixture(t);
  const { value, handle } = f.grant(true);
  const options = { ...f.options, replicaImport: value };
  const first = await startPairedServer(options);
  await close(first);
  assert.equal(await handle.reconnect(), 'stopped');
  assert.deepEqual(f.frames, []);
  assert.equal((await handle.snapshot()).since, 0);
  assert.deepEqual(f.disk().history, []);
  const second = await startPairedServer(options);
  try {
    assert.equal(await handle.reconnect(), 'ok');
    assert.deepEqual(await handle.changes(), f.sides);
    assert.equal((await handle.snapshot()).since, f.initial.seq);
    const before = f.disk();
    assert.equal(before.history.length, 2);
    assert.equal(await handle.reconnect(), 'ok');
    assert.deepEqual(f.disk(), before);
    assert.deepEqual(f.frames.filter(frame => frame.request).map(({ request }) =>
      [request.op, request.query.since]), [['pull', 0], ['pull', f.initial.seq]]);
    const count = f.frames.length;
    handle.stop();
    assert.equal(await handle.reconnect(), 'stopped');
    assert.equal(f.frames.length, count);
    assert.deepEqual(f.disk(), before);
  } finally { await close(second); }
  assert.deepEqual(f.journal(), f.initial);
});

for (const [mode, start] of [['default', startServer], ['paired', startPairedServer]]) {
  test(mode + ' replica and editor preserve both local revisions, only paired queues returns', async t => {
    const f = await fixture(t);
    const online = f.grant(true);
    const receiver = await start({ ...f.options, replicaImport: online.value });
    try {
      assert.equal(await online.handle.reconnect(), 'ok');
      assert.deepEqual(await online.handle.changes(), f.sides);
      assert.equal((await online.handle.snapshot()).since, f.initial.seq);
      assert.deepEqual(new Set(f.decisions), new Set(originals.map(row => row.changeId)));
      assert.equal(f.disk().history.length, 2);
    } finally { await close(receiver); online.close(); }
    f.frames.length = f.decisions.length = 0;
    const offline = f.grant(false);
    const options = { ...f.options, editorIntent: offline.value };
    const server = await start(options);
    try {
      const { address, port } = server.address();
      assert.equal(address, '127.0.0.1');
      const origin = 'http://127.0.0.1:' + port;
      for (const change of edits) {
        for (const duplicate of [false, true]) {
          const response = await fetch(origin + '/api/change', {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
            headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Aigentry': '1' },
            body: JSON.stringify(change),
          });
          assert.equal(response.status, 200);
          const { conflict, receipt } = await response.json();
          assert.deepEqual([conflict, receipt.changeId, receipt.status, receipt.durable, receipt.revision,
            receipt.duplicate], [false, change.changeId, 'applied', true, 2, duplicate]);
        }
      }
    } finally { await close(server); }
    const saved = f.disk();
    assert.equal(saved.records.length, 2);
    assert.deepEqual(saved.conflicts, []);
    assert.deepEqual(saved.history.map(row => row.changeId), [...originals, ...edits].map(row => row.changeId));
    for (const change of edits) {
      const row = saved.records.find(item => item.id === change.id);
      assert.deepEqual([row.kind, row.changeId, row.body, row.revision], [change.kind, change.changeId, change.body, 2]);
    }
    const queue = await offline.handle.snapshot();
    assert.equal(queue.since, f.initial.seq);
    assert.equal(queue.blocked, false);
    const pending = mode === 'paired' ? f.deliveries.map(delivery => ({ delivery, status: 'pending' })) : [];
    assert.deepEqual(queue.edits, pending);
    assert.deepEqual(new Set(f.decisions), new Set(pending.map(row => row.delivery.changeId)));
    await close(await start(options));
    assert.deepEqual(await offline.handle.snapshot(), queue);
    assert.deepEqual(f.disk(), saved);
    assert.deepEqual(f.frames, []);
    assert.deepEqual(f.journal(), f.initial);
  });
}

test('paired rejects a stale editor alongside a live replica and leaves the replica reusable', async t => {
  const f = await fixture(t);
  const stale = f.grant(false);
  stale.close();
  const online = f.grant(true);
  const options = { ...f.options, replicaImport: online.value };
  await refusal(f, startPairedServer, { ...options, editorIntent: stale.value });
  assert.equal((await online.handle.snapshot()).since, 0);
  const server = await startPairedServer(options);
  try {
    assert.equal(await online.handle.reconnect(), 'ok');
    assert.deepEqual(await online.handle.changes(), f.sides);
    assert.equal((await online.handle.snapshot()).since, f.initial.seq);
    assert.equal(f.disk().history.length, 2);
  } finally { await close(server); }
});
