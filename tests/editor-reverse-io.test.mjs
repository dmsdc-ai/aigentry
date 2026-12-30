import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { openDataStore, prepareReplicaImport } from '../apps/server/store-api.mjs';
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

async function fixture(t, changes, mode) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'reverse-io-'));
  const data = join(root, 'editor');
  let device, subscription, sync;
  function disconnect() {
    subscription?.stop();
    device?.close();
  }
  t.after(() => {
    try { disconnect(); }
    finally {
      try { sync?.close(); }
      finally { rmSync(root, { recursive: true, force: true }); }
    }
  });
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
  const registry = Array.from(devices, ([deviceId, key]) => ({ deviceId, source: 'current',
    publicKey: key.export({ type: 'spki', format: 'pem' }) }));
  const scope = { ...destination, privateKey: owner.privateKey };
  sync = createDeviceSync(canonical, { devices: registry },
    { scope, initialize: true, directoryId: pin(canonical) });
  const peer = createPeerServer({ ...scope, devices, handle: sync });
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

  const expected = await seed(changes);
  const journal = () => openJournal(join(canonical, 'device-sync')).read();
  const before = journal();
  const cursor = before.seq;
  const requests = [], signatures = [], calls = [], pulls = [];
  async function exchange(frame) {
    if (frame.request) requests.push(frame.request.op);
    const reply = await peer(frame);
    if (frame.request?.op === 'pull') {
      signatures.push(reply.signature);
      pulls.push({ since: frame.request.query.since, response: structuredClone(reply.response) });
    }
    return reply;
  }
  const editor = openDataStore(data);
  const reference = openDataStore(join(root, 'reference')).store;
  const grant = Object.freeze({ ...destination, deviceId: receiver.deviceId, source: 'current',
    originStoreId: editor.storeId, user: 'synthetic', task: '1368', session: 'fake012',
    attempt: 1, purpose: 'approved-pull-only' });
  const obstruction = join(editor.store.dir, 'change-2');
  let obstructed = false;
  function authorize(actual, side) {
    const fresh = pulls.at(-1)?.response.changes;
    const valid = isDeepStrictEqual(actual, grant) && isDeepStrictEqual(fresh, expected) &&
      expected.some(row => isDeepStrictEqual(row, side));
    calls.push({ pull: pulls.length, side, valid });
    if (!valid || (mode === 'deny' && side.changeId === task.changeId)) return false;
    if (mode === 'fault' && pulls.length === 1 && side.changeId === note.changeId) {
      // The guard returns true. The post-guard journal reread finds a slot
      // without an entry before it can publish the second creation.
      mkdirSync(obstruction, { mode: 0o700 });
      obstructed = true;
    }
    return true;
  }
  async function connect() {
    disconnect();
    device = openLocalDevice({ ...receiver, exchange });
    const replicaImport = Object.freeze({ device, scope: grant, authorize });
    const subscribe = prepareReplicaImport(openDataStore(data), { replicaImport });
    // Exercise the real subscription directly without binding a network socket.
    subscription = await subscribe({ listening: true });
    subscription.activate();
  }
  async function verify(since, approved) {
    const state = await device.snapshot();
    assert.equal(state.since, since);
    assert.equal(state.blocked, false);
    assert.deepEqual(state.edits, []);
    assert.deepEqual(await device.changes(), expected);
    assert.deepEqual(calls, approved.map(([pull, side]) => ({ pull, side, valid: true })));
    assert.deepEqual(requests, pulls.map(() => 'pull'));
    assert.deepEqual(journal(), before);
    const store = openDataStore(data).store;
    assert.deepEqual(store.snapshot(), reference.snapshot());
    assert.deepEqual(store.editorIntents(), []);
  }
  async function pull(since) {
    const count = pulls.length;
    const outcome = await device.reconnect();
    assert.equal(pulls.length, count + 1);
    assert.deepEqual(pulls[count], { since, response: { status: 'ok', deviceId: receiver.deviceId,
      cursor, changes: since === 0 ? expected : [] } });
    assert.equal(typeof signatures[count], 'string');
    assert.equal(new Set(signatures).size, signatures.length);
    return outcome;
  }
  await connect();
  const approved = [];
  if (mode === 'fault') {
    try {
      const outcome = await pull(0);
      assert.equal(obstructed, true);
      assert.throws(() => editor.store.snapshot());
      assert.equal(outcome, 'retry');
    } finally {
      if (obstructed) rmdirSync(obstruction);
    }
    approved.push([1, expected[0]], [1, expected[1]]);
    assert.equal(reference.apply(task).status, 'applied');
    await verify(0, approved);
    await connect();
    await verify(0, approved);
    assert.equal(pulls.length, 1);
  } else if (mode === 'deny') {
    approved.push([1, expected[0]]);
  }
  assert.equal(await pull(0), 'ok');
  approved.push([mode === 'fault' ? 2 : 1, expected[1]]);
  assert.equal(reference.apply(note).status, 'applied');
  await verify(cursor, approved);
  assert.equal(await pull(cursor), 'ok');
  await verify(cursor, approved);
}

test('editor I/O failure retains the cursor and retries only the missing slot on fresh signed replay',
  t => fixture(t, [task, note], 'fault'));

test('invalid editor status skips only that signed creation',
  t => fixture(t, [{ ...task, body: { ...task.body, status: 'later' } }, note], 'invalid'));

test('owner denial allows the next independent signed creation',
  t => fixture(t, [task, note], 'deny'));
