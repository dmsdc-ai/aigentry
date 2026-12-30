import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, statSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { isDeepStrictEqual as equal } from 'node:util';
import { Server } from 'node:net';
import { startPairedDesktop, parseArgs } from '../apps/desktop/launcher.mjs';
import { startPairedServer } from '../apps/server/main.mjs';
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
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'fake007-'));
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
    originStoreId: openDataStore(data).storeId, user: 'synthetic', task: '1368', session: 'fake007', attempt: 1 };
  const deliveries = edits.map(change => ({ device: receiver.deviceId, ...change }));
  function grant(online, allowed = () => true) {
    const handle = openLocalDevice(online ? { ...receiver, exchange } : receiver);
    handles.add(handle);
    const scope = Object.freeze({ ...binding, purpose: online ? 'approved-pull-only' : 'offline-pending-only' });
    const device = online ? handle : Object.freeze({ snapshot: handle.snapshot, enqueue: handle.enqueue });
    const value = Object.freeze({ device, scope, authorize(actual, row) {
      decisions.push(row.changeId);
      return allowed(row) && equal(actual, scope) && (online ? sides : deliveries).some(item => equal(item, row));
    } });
    return { handle, value, close() { handles.delete(handle); handle.close(); } };
  }
  return { options: { data, port: 0 }, grant, frames, decisions, journal, initial, sides, deliveries,
    disk: () => openDataStore(data).store.snapshot(), tree: () => files(root) };
}

async function close(server) {
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

async function imported(t) {
  const f = await fixture(t);
  const pull = f.grant(true);
  const server = await startPairedServer({ ...f.options, replicaImport: pull.value });
  try {
    assert.equal(await pull.handle.reconnect(), 'ok');
    assert.deepEqual(await pull.handle.changes(), f.sides);
    assert.equal(f.disk().history.length, 2);
  } finally {
    await close(server);
    pull.close();
  }
  f.frames.length = f.decisions.length = 0;
  return f;
}

async function post(server, change) {
  const { address, port } = server.address();
  assert.equal(address, '127.0.0.1');
  assert.ok(port > 0);
  const origin = 'http://127.0.0.1:' + port;
  return fetch(origin + '/api/change', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
    headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Aigentry': '1' },
    body: JSON.stringify(change),
  });
}

async function refused(t, f, options) {
  const before = f.tree();
  const listen = t.mock.method(Server.prototype, 'listen', () => {
    throw new Error('Unexpected listen');
  });
  let server;
  try {
    await assert.rejects(async () => {
      server = await startPairedDesktop({ ...f.options, ...options });
    }, Error);
    assert.equal(listen.mock.callCount(), 0);
    assert.deepEqual(f.tree(), before);
    assert.deepEqual(f.frames, []);
    assert.deepEqual(f.decisions, []);
  } finally {
    listen.mock.restore();
    if (server?.listening) await close(server);
  }
}

test('desktop queues both existing revisions and requires fresh approval on reopen', async t => {
  const f = await imported(t);
  let current = f.grant(false);
  let attempts = 0;
  const checked = [];
  const owner = Object.freeze({
    acquire() { attempts++; return current?.value; },
    live(grant) { checked.push(grant); return !!current && grant === current.value; },
  });
  const options = { ...f.options, owner };
  const first = current.value;
  const server = await startPairedDesktop(options);
  try {
    assert.equal(attempts, 1);
    assert.ok(checked.length && checked.every(grant => grant === first));
    for (const [i, change] of edits.entries()) {
      const response = await post(server, change);
      assert.equal(response.status, 200);
      const { conflict, receipt } = await response.json();
      assert.deepEqual([conflict, receipt.changeId, receipt.status, receipt.durable, receipt.revision],
        [false, change.changeId, 'applied', true, 2]);
      assert.deepEqual((await current.handle.snapshot()).edits,
        f.deliveries.slice(0, i + 1).map(delivery => ({ delivery, status: 'pending' })));
    }
  } finally { await close(server); }
  assert.equal(server.address(), null);
  assert.equal(attempts, 1);
  assert.deepEqual(new Set(f.decisions), new Set(edits.map(row => row.changeId)));
  const saved = f.disk();
  assert.equal(saved.records.length, 2);
  assert.deepEqual(saved.conflicts, []);
  assert.deepEqual(saved.history.map(row => row.changeId), [...originals, ...edits].map(row => row.changeId));
  for (const change of edits) {
    const row = saved.records.find(item => item.id === change.id);
    assert.deepEqual([row.kind, row.changeId, row.body, row.revision], [change.kind, change.changeId, change.body, 2]);
  }
  const queue = await current.handle.snapshot();
  assert.equal(queue.since, f.initial.seq);
  assert.equal(queue.blocked, false);
  current.close();
  current = undefined;
  f.decisions.length = 0;
  await refused(t, f, { owner });
  assert.equal(attempts, 2);
  checked.length = 0;
  current = f.grant(false);
  assert.notEqual(current.value, first);
  await close(await startPairedDesktop(options));
  assert.equal(attempts, 3);
  assert.ok(checked.length && checked.every(grant => grant === current.value));
  assert.deepEqual(await current.handle.snapshot(), queue);
  assert.deepEqual(f.disk(), saved);
  assert.deepEqual(f.frames, []);
  assert.deepEqual(f.journal(), f.initial);
});

test('desktop flags, config and plain options cannot supply approval', async t => {
  const f = await imported(t);
  const { value } = f.grant(false);
  assert.ok(parseArgs(['--paired-editor']).errors.length);
  for (const options of [{}, { pairedEditor: true }, { config: { editorIntent: value } },
    { sync: value }, { editorIntent: value }, { owner: { acquire: () => value, live: () => true } },
    { owner: Object.freeze({ acquire: () => value }) }]) {
    await refused(t, f, options);
  }
});

test('invalid or withdrawn authority fails before listening or modifying data', async t => {
  const f = await imported(t);
  const { value, handle } = f.grant(false);
  async function reject(grant, verdict = true) {
    let calls = 0;
    const owner = Object.freeze({
      acquire() { calls++; return grant; },
      live(candidate) { return candidate === grant && verdict; },
    });
    await refused(t, f, { owner });
    assert.equal(calls, 1);
  }
  await reject(value, false);
  await reject(value, 1);
  await reject(value, Promise.resolve(true));
  await reject(Promise.resolve(value));
  await reject(Object.freeze({}));
  await reject({ ...value });
  for (const patch of [{ purpose: 'approved-pull-only' }, { originStoreId: '0'.repeat(32) }]) {
    await reject(Object.freeze({ ...value, scope: Object.freeze({ ...value.scope, ...patch }) }));
  }
  handle.stop();
  await reject(value);
});

test('revoking row approval prevents a silent local save even while the owner is live', async t => {
  const f = await imported(t);
  let approved = true;
  const { value, handle } = f.grant(false, () => approved);
  // live checks startup identity. The original grant.authorize controls each row and its revocation.
  const owner = Object.freeze({ acquire: () => value, live: grant => grant === value });
  const server = await startPairedDesktop({ ...f.options, owner });
  try {
    const before = f.tree();
    const queue = await handle.snapshot();
    approved = false;
    const denied = await post(server, edits[0]);
    assert.ok(f.decisions.includes(edits[0].changeId));
    assert.deepEqual(await handle.snapshot(), queue);
    assert.deepEqual(f.tree(), before);
    assert.equal(denied.ok, false);
  } finally { await close(server); }
  assert.deepEqual(f.frames, []);
});

test('web payload cannot approve a denied row', async t => {
  const f = await imported(t);
  const { value, handle } = f.grant(false, () => false);
  const owner = Object.freeze({ acquire: () => value, live: grant => grant === value });
  const server = await startPairedDesktop({ ...f.options, owner });
  try {
    const before = f.tree();
    const queue = await handle.snapshot();
    const response = await post(server, { ...edits[1], pairedEditor: true, editorIntent: { scope: value.scope } });
    assert.equal(response.ok, false);
    assert.deepEqual(await handle.snapshot(), queue);
    assert.deepEqual(f.tree(), before);
  } finally { await close(server); }
  assert.deepEqual(f.frames, []);
});

function checkSave(result, row, duplicate, deliveries) {
  assert.equal(result.status, 200);
  assert.equal(result.body.conflict, false);
  assert.deepEqual(result.body.receipt, { ...row, durable: true, duplicate });
  assert.ok(deliveries.includes(result.body.delivery), JSON.stringify(result.body));
}

for (const [index, change] of edits.entries()) {
  for (const scenario of ['immediate retry', 'restart retry', 'changed payload',
    'owner revoked', 'row revoked', 'withdraw after publication']) {
    test('desktop ' + change.kind + ' same-ID save: ' + scenario, async t => {
      const f = await imported(t);
      const delivery = f.deliveries[index];
      const withdrawal = scenario === 'withdraw after publication';
      let live = true, allowed = true, withdrew = false;
      let grant = f.grant(false, row => {
        if (withdrawal && f.disk().history.some(entry => entry.changeId === row.changeId)) {
          withdrew = true;
          allowed = false;
        }
        return allowed;
      });
      const first = grant.value;
      const acquired = [];
      const owner = Object.freeze({
        acquire() { acquired.push(grant.value); return grant.value; },
        live(candidate) { return live && candidate === grant.value; },
      });
      const start = () => startPairedDesktop({ ...f.options, owner });
      let server = await start();
      async function send(payload) {
        const response = await post(server, payload);
        return { status: response.status, body: await response.json() };
      }
      async function checkState(saved, pending) {
        assert.deepEqual(f.disk(), saved);
        const queue = await grant.handle.snapshot();
        assert.equal(queue.blocked, false);
        assert.equal(queue.since, f.initial.seq);
        assert.deepEqual(queue.edits, pending ? [{ delivery, status: 'pending' }] : []);
        assert.deepEqual(f.frames, []);
        assert.deepEqual(f.journal(), f.initial);
      }
      try {
        // Only the test oracle sees the first response. Retry from the original request alone.
        const original = await send(change);
        const saved = f.disk();
        assert.deepEqual(saved.history.map(row => row.changeId),
          [...originals, change].map(row => row.changeId));
        assert.deepEqual(saved.conflicts, []);
        const row = saved.history.at(-1);
        assert.deepEqual([row.source, row.kind, row.id, row.base, row.revision, row.status],
          [change.source, change.kind, change.id, 1, 2, 'applied']);
        const record = saved.records.find(item => item.id === change.id);
        assert.deepEqual([record.changeId, record.body, record.slot, record.digest],
          [change.changeId, change.body, row.slot, row.digest]);
        assert.equal(withdrew, withdrawal);
        await checkState(saved, !withdrawal);

        if (withdrawal) {
          const denied = await send(change);
          assert.ok(denied.status >= 400 && denied.status < 600);
          assert.equal(denied.body.receipt, undefined);
          await checkState(saved, false);
        }
        if (withdrawal || scenario === 'restart retry') {
          await close(server);
          await checkState(saved, !withdrawal);
          grant.close();
          allowed = true;
          grant = f.grant(false);
          assert.notEqual(grant.value, first);
          server = await start();
          assert.equal(acquired.length, 2);
          assert.equal(acquired[0], first);
          assert.equal(acquired[1], grant.value);
          await checkState(saved, true);
        }

        let payload = change;
        if (scenario === 'changed payload') {
          payload = { ...change, body: { ...change.body, title: 'Different title' } };
          // Allow both bodies so the fixture cannot mask failure to compare fingerprints.
          f.deliveries.push({ ...delivery, body: payload.body });
        }
        if (scenario === 'owner revoked') live = false;
        if (scenario === 'row revoked') allowed = false;
        f.decisions.length = 0;
        const retry = await send(payload);
        await checkState(saved, true);
        if (!live || !allowed || payload !== change) {
          assert.ok(retry.status >= 400 && retry.status < 600);
          assert.equal(retry.body.receipt, undefined);
          if (scenario === 'row revoked') assert.ok(f.decisions.includes(change.changeId));
        } else {
          checkSave(retry, row, true, ['pending']);
        }
        checkSave(original, row, false, withdrawal ? ['local', 'uncertain'] : ['pending']);
      } finally {
        if (server.listening) await close(server);
        grant.close();
      }
    });
  }
}

async function requestEditorState(server) {
  const { address, port } = server.address();
  assert.equal(address, '127.0.0.1');
  const origin = 'http://127.0.0.1:' + port;
  return fetch(origin + '/api/state', {
    redirect: 'error', signal: AbortSignal.timeout(3000), headers: { Origin: origin },
  });
}

async function checkEditorState(server, f, storeId, desktop) {
  const response = await requestEditorState(server);
  assert.equal(response.status, 200);
  const { slots, records } = f.disk();
  // Allow only the public projection, including after push markers have been written.
  assert.deepEqual(await response.json(), {
    schemaVersion: 1, slots, storeId, conflicts: [],
    records: records.map(({ source, kind, id, revision, body }) => ({ source, kind, id, revision, body })),
    sessions: [], hosts: [], devices: [], capabilities: { sessions: false },
    ...(desktop ? { desktopEditor: true } : {}),
  });
}

test('only the paired desktop advertises editor mode and exposes owner inspection', async t => {
  const { startServer } = await import('../apps/server/main.mjs');
  const f = await imported(t);
  const storeId = openDataStore(f.options.data).storeId;
  const regular = await startServer(f.options);
  try {
    assert.equal('inspectDeliveries' in regular, false);
    await checkEditorState(regular, f, storeId, false);
  } finally { await close(regular); }

  const { value } = f.grant(false);
  const paired = await startPairedServer({ ...f.options, editorIntent: value });
  try {
    assert.equal('inspectDeliveries' in paired, false);
    await checkEditorState(paired, f, storeId, false);
  } finally { await close(paired); }
  const owner = Object.freeze({ acquire: () => value, live: candidate => candidate === value });
  const server = await startPairedDesktop({ ...f.options, owner });
  try {
    await checkEditorState(server, f, storeId, true);
    for (const change of edits) {
      const response = await post(server, change);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).delivery, 'pending');
      await checkEditorState(server, f, storeId, true);
    }
  } finally { await close(server); }
});

for (const withdraw of [false, true]) {
  test('desktop inspects task and note through close and reopen' +
    (withdraw ? ' after post-write withdrawal' : ''), async t => {
    const f = await imported(t);
    let grant = f.grant(false, row => !withdraw ||
      !f.disk().history.some(entry => entry.changeId === row.changeId));
    const first = grant.value;
    const owner = Object.freeze({ acquire: () => grant.value, live: candidate => candidate === grant.value });
    const start = () => startPairedDesktop({ ...f.options, owner });
    let server = await start();
    async function inspect(count, delivery) {
      const before = f.tree();
      assert.deepEqual(await server.inspectDeliveries(grant.value),
        edits.slice(0, count).map(({ changeId }) => ({ changeId, delivery })));
      assert.deepEqual(f.tree(), before);
      assert.deepEqual((await grant.handle.snapshot()).edits, delivery === 'local' ? [] :
        f.deliveries.slice(0, count).map(delivery => ({ delivery, status: 'pending' })));
      assert.deepEqual(f.frames, []);
      assert.deepEqual(f.journal(), f.initial);
    }
    try {
      const state = withdraw ? 'local' : 'pending';
      await inspect(0, state);
      for (const [i, change] of edits.entries()) {
        const response = await post(server, change);
        checkSave({ status: response.status, body: await response.json() },
          f.disk().history.at(-1), false, withdraw ? ['local', 'uncertain'] : ['pending']);
        await inspect(i + 1, state);
      }
      await assert.rejects(server.inspectDeliveries(Object.freeze({ ...first })), Error);
      const saved = f.disk();
      await close(server);
      await inspect(edits.length, state);
      grant.close();
      grant = f.grant(false);
      assert.notEqual(grant.value, first);
      server = await start();
      await assert.rejects(server.inspectDeliveries(first), Error);
      await inspect(edits.length, 'pending');
      assert.deepEqual(f.disk(), saved);
    } finally {
      if (server.listening) await close(server);
      grant.close();
    }
  });
}

for (const loss of ['device stop', 'owner loss during inspection', 'owner loss during state read']) {
  test('desktop protects pending details on ' + loss, async t => {
    const f = await imported(t);
    const { value, handle } = f.grant(false, row => row.kind === 'task');
    let live = true, revokeOnYield = false;
    const owner = Object.freeze({
      acquire: () => value,
      live(candidate) {
        // Admission succeeds synchronously. Revoke before the awaited read resumes.
        if (revokeOnYield) {
          revokeOnYield = false;
          queueMicrotask(() => { live = false; });
        }
        return live && candidate === value;
      },
    });
    const server = await startPairedDesktop({ ...f.options, owner });
    try {
      const accepted = await post(server, edits[0]);
      assert.equal(accepted.status, 200);
      assert.equal((await accepted.json()).delivery, 'pending');
      const before = f.tree();
      const denied = await post(server, edits[1]);
      assert.equal(denied.ok, false);
      assert.equal((await denied.json()).receipt, undefined);
      assert.deepEqual(await server.inspectDeliveries(value),
        [{ changeId: edits[0].changeId, delivery: 'pending' }]);
      assert.deepEqual(f.tree(), before);
      if (loss === 'device stop') handle.stop();
      else {
        revokeOnYield = true;
        if (loss === 'owner loss during state read') {
          const response = await requestEditorState(server);
          assert.equal(response.status, 503);
          assert.deepEqual(await response.json(), { error: 'desktop request refused' });
        } else {
          await assert.rejects(server.inspectDeliveries(value), Error);
        }
        assert.equal(live, false);
      }
      await assert.rejects(server.inspectDeliveries(value), Error);
      assert.deepEqual(f.frames, []);
      assert.deepEqual(f.journal(), f.initial);
    } finally { await close(server); }
  });
}

test('owner loss after publication redacts the desktop save response', async t => {
  const f = await imported(t);
  let live = true, published = false;
  const { value } = f.grant(false, row => {
    if (f.disk().history.some(entry => entry.changeId === row.changeId)) {
      published = true;
      live = false;
      return false;
    }
    return true;
  });
  const owner = Object.freeze({ acquire: () => value, live: candidate => live && candidate === value });
  const server = await startPairedDesktop({ ...f.options, owner });
  try {
    const response = await post(server, edits[0]);
    assert.equal(published, true);
    assert.equal(f.disk().history.at(-1).changeId, edits[0].changeId);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: 'desktop request refused' });
    await assert.rejects(server.inspectDeliveries(value), Error);
    assert.deepEqual(f.frames, []);
    assert.deepEqual(f.journal(), f.initial);
  } finally { await close(server); }
});

const creation = { ...originals[1], id: 'fresh-note', changeId: 'create-fresh-note' };
for (const change of [...edits, creation]) {
  test('desktop recovers a lost receipt after signed reconnect for ' + change.changeId, async t => {
    // A creation needs an untouched receiver. The peer already has the two originals.
    const f = change.base === 0 ? await fixture(t) : await imported(t);
    const first = f.grant(false);
    const delivery = { device: first.value.scope.deviceId, ...change };
    if (change.base === 0) f.deliveries.push(delivery);
    const start = value => startPairedDesktop({ ...f.options, owner: Object.freeze({
      acquire: () => value, live: candidate => candidate === value,
    }) });
    const server = await start(first.value);
    try {
      const response = await post(server, change);
      await response.body.cancel(); // Discard the acknowledgement before reading the receipt.
      assert.equal(response.status, 200);
      assert.deepEqual((await first.handle.snapshot()).edits, [{ delivery, status: 'pending' }]);
      assert.deepEqual(f.frames, []);
    } finally {
      await close(server);
      first.close();
    }
    const saved = f.disk();
    const row = saved.history.at(-1);
    assert.deepEqual([row.changeId, row.slot, row.revision, row.status],
      [change.changeId, change.base === 0 ? 1 : 3, change.base + 1, 'applied']);

    // Use only the device handle with the fixture's in-memory signed peer.
    const online = f.grant(true);
    let committed;
    try {
      assert.equal(await online.handle.reconnect(), 'ok');
      committed = await online.handle.snapshot();
    } finally { online.close(); }
    const frames = structuredClone(f.frames);
    assert.ok(frames.length > 0);
    const journal = f.journal();
    assert.equal(journal.seq, f.initial.seq + 1);
    assert.equal(committed.since, journal.seq);
    assert.equal(committed.blocked, false);
    const ack = committed.edits[0].ack;
    assert.deepEqual([ack.changeId, ack.seq], [change.changeId, journal.seq]);
    assert.ok(typeof ack.commit === 'string' && ack.commit.length > 0);
    assert.deepEqual(committed.edits, [{ delivery, status: 'committed', ack }]);

    let allowed = true;
    const fresh = f.grant(false, () => allowed);
    assert.notEqual(fresh.value, first.value);
    async function unchanged() {
      assert.deepEqual(await fresh.handle.snapshot(), committed);
      assert.deepEqual(f.disk(), saved);
      assert.deepEqual(f.journal(), journal);
      assert.deepEqual(f.frames, frames);
    }
    async function retry(editor, payload) {
      const response = await post(editor, payload);
      const body = await response.json();
      await unchanged();
      return { status: response.status, body };
    }
    async function denied(editor, payload) {
      const result = await retry(editor, payload);
      assert.ok(result.status >= 400 && result.status < 600);
      assert.equal(result.body.receipt, undefined);
    }
    try {
      await unchanged();
      const { device, scope } = fresh.value;
      const otherScope = Object.freeze({ ...scope, user: 'another-user' });
      const other = await start(Object.freeze({ device, scope: otherScope,
        authorize: (actual, candidate) => equal(actual, otherScope) && equal(candidate, delivery),
      }));
      try { await denied(other, change); } finally { await close(other); }

      const editor = await start(fresh.value);
      try {
        allowed = false;
        await denied(editor, change);
        allowed = true;
        const collision = { ...change, body: { ...change.body, title: 'Different title' } };
        f.deliveries.push({ ...delivery, body: collision.body });
        await denied(editor, collision);
        f.decisions.length = 0;
        const result = await retry(editor, change);
        checkSave(result, row, true, ['local']);
        assert.ok(f.decisions.includes(change.changeId));
      } finally { await close(editor); }
      await unchanged();
    } finally { fresh.close(); }
  });
}
