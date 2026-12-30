import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, cpSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import * as service from '../apps/server/main.mjs';
import * as api from '../apps/server/store-api.mjs';
import { openLocalDevice } from '../modules/sync/local-device.mjs';

const profile = { deviceId: 'phone', source: 'current', serverId: 'linux', storeId: 'journal', generation: 1 };
const changes = [
  { kind: 'note', body: { title: 'Map', project: 'trip', body: 'East', tags: '' } },
  { kind: 'task', body: { title: 'Visit', project: 'trip', status: 'todo', priority: 'mid', note: '' } },
].map(row => ({ ...row, source: 'current', base: 0, id: 'trip-' + row.kind, changeId: 'save-' + row.kind }));
const expected = changes.map(change => ({ status: 'pending', delivery: { device: profile.deviceId, ...change } }));

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'fake021-'));
  const data = join(root, 'data');
  const directory = join(root, 'device');
  t.after(() => {
    try {
      if (statSync(data, { throwIfNoEntry: false })?.isDirectory()) chmodSync(data, 0o700);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  const { storeId: originStoreId } = api.openDataStore(data);
  assert.equal(realpathSync(data), data);
  assert.equal(statSync(data).uid, process.getuid());
  const scope = Object.freeze({ ...profile, originStoreId, user: 'synthetic', task: '1368',
    session: 'fake021', attempt: 1, purpose: 'offline-pending-only' });
  const deviceDir = mkdtempSync(directory);
  const { dev, ino } = statSync(deviceDir, { bigint: true });
  const config = { ...profile, directory: deviceDir, directoryId: dev + ':' + ino,
    privateKey: generateKeyPairSync('ed25519').privateKey, serverKey: generateKeyPairSync('ed25519').publicKey };
  openLocalDevice({ ...config, initialize: true }).close();

  function mode(bits) {
    chmodSync(data, bits);
    assert.equal(statSync(data).mode & 0o7777, bits);
    assert.equal(statSync(join(data, 'store')).mode & 0o7777, 0o700);
  }

  async function serve(start, allow, run) {
    const handle = openLocalDevice(config);
    try {
      const options = { data, port: 0 };
      if (allow) options.editorIntent = Object.freeze({ scope,
        device: Object.freeze({ snapshot: handle.snapshot, enqueue: handle.enqueue }),
        authorize(actual, row) {
          return equal(actual, scope) && expected.some(item => equal(item.delivery, row)) && allow();
        } });
      const server = await start(options);
      try {
        const { address, port } = server.address();
        assert.equal(address, '127.0.0.1');
        const origin = 'http://127.0.0.1:' + port;
        async function request(change) {
          const response = await fetch(origin + (change ? '/api/change' : '/api/state'), {
            signal: AbortSignal.timeout(10000), redirect: 'error',
            ...(change && { method: 'POST', body: JSON.stringify(change),
              headers: { Origin: origin, 'X-Aigentry': '1', 'Content-Type': 'application/json' } }),
          });
          assert.equal(response.status, 200);
          return response.json();
        }
        await run(request, handle, options.editorIntent);
      } finally {
        await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
      }
    } finally { handle.close(); }
  }

  async function persisted() {
    const reader = openLocalDevice(config);
    try { return await edits(reader); } finally { reader.close(); }
  }
  return { data, mode, serve, persisted };
}

async function edits(handle) {
  const doc = await handle.snapshot();
  assert.equal(doc.blocked, false);
  assert.equal(doc.since, 0);
  assert.deepEqual(await handle.changes(), []);
  return doc.edits;
}

async function local(request) {
  const state = await request();
  assert.equal(state.slots, 2);
  assert.deepEqual(state.conflicts, []);
  assert.equal(state.records.length, 2);
  for (const { source, kind, id, body } of changes) {
    assert.deepEqual(state.records.find(row => row.id === id), { source, kind, id, body, revision: 1 });
  }
}

const yes = () => true;
for (const [label, initial, live] of [
  ['0100', 0o100, 0o100], ['0300', 0o300, 0o300],
  ['0700 to 0100 while live', 0o700, 0o100],
  ['0700 to 0300 while live', 0o700, 0o300],
  ['01700', 0o1700, 0o1700],
  ['0500', 0o500, 0o500], ['0700', 0o700, 0o700], ['0700 to 0500 while live', 0o700, 0o500],
]) {
  test('ordinary startServer approved handoff ' + label, async t => {
    const f = fixture(t);
    if (initial === 0o1700) {
      try {
        chmodSync(f.data, initial);
      } catch (error) {
        if (!['ENOTSUP', 'EOPNOTSUPP', 'EINVAL', 'EPERM'].includes(error.code)) throw error;
        return t.skip('sticky directory unavailable ' + error.code);
      }
      if (!(statSync(f.data).mode & 0o1000)) return t.skip('directory sticky bit ignored');
    }
    f.mode(initial);
    const primary = live === 0o100 || live === 0o300;
    let missedReturns = 0;
    const receipts = [];
    const observations = [];
    function observe(stage, rows, count = 2) {
      const wanted = expected.slice(0, count);
      const missed = wanted.filter(item => !rows.some(row => equal(row, item)));
      t.diagnostic('additional ' + label + ' stage=' + stage + ' missed=' + missed.length + '/' + count +
        ' missing=' + missed.map(item => item.delivery.kind).join(',') + ' actual=' + rows.length);
      observations.push({ stage, rows, wanted });
    }
    await f.serve(service.startServer, yes, async (request, handle) => {
      assert.equal(statSync(f.data).mode & 0o7777, initial);
      if (initial !== live) f.mode(live);
      for (const [i, change] of changes.entries()) {
        const { receipt, conflict } = await request(change);
        assert.equal(conflict, false);
        assert.equal(receipt.slot, i + 1);
        assert.equal(receipt.changeId, change.changeId);
        assert.equal(receipt.duplicate, false);
        assert.equal(receipt.durable, true);
        receipts.push(receipt);
        const rows = await edits(handle);
        // Count each change only at its own first authorized return.
        if (primary && !rows.some(row => equal(row, expected[i]))) missedReturns++;
        observe('live-' + change.kind, rows, i + 1);
      }
      if (primary) t.diagnostic('primary ' + label + ' missed=' + missedReturns + '/2 authorized returns');
      await local(request);
    });
    observe('closed', await f.persisted());
    await f.serve(service.startServer, yes, async (request, handle) => {
      await local(request);
      observe('restart', await edits(handle));
      for (const [i, change] of changes.entries()) {
        assert.deepEqual((await request(change)).receipt, { ...receipts[i], duplicate: true });
      }
      await local(request);
      observe('retry', await edits(handle));
    });
    assert.equal(statSync(f.data).mode & 0o7777, live);
    observe('final', await f.persisted());
    for (const { stage, rows, wanted } of observations) assert.deepEqual(rows, wanted, label + ' ' + stage);
  });
}

for (const bits of [0o500, 0o700]) {
  test('ordinary missing grant and explicit denial stay local at ' + bits.toString(8), async t => {
    const f = fixture(t);
    f.mode(bits);
    for (const [i, allow] of [undefined, () => false].entries()) {
      await f.serve(service.startServer, allow, async (request, handle) => {
        assert.equal((await request(changes[i])).receipt.slot, i + 1);
        assert.deepEqual(await edits(handle), []);
      });
    }
    await f.serve(service.startServer, yes, local);
    assert.deepEqual(await f.persisted(), []);
  });
}

test('strict existing root and paired startup retain directory identity', async t => {
  const f = fixture(t);
  const strict = () => api.openDataStore(f.data, { existing: true });
  f.mode(0o500);
  assert.throws(strict, /managed editor unavailable/);
  f.mode(0o700);
  const origin = strict();
  // The landed version exposes only the strict existing-store check. Never substitute
  // the ordinary server for the paired entry point.
  if (!Object.hasOwn(service, 'startPairedServer')) {
    assert.equal(api.bindOrdinaryEditor, undefined);
    assert.equal(api.checkPairedStartup, undefined);
    return;
  }
  f.mode(0o500);
  await assert.rejects(f.serve(service.startPairedServer, yes, () => assert.fail('accepted 0500')),
    /Paired server unavailable/);
  f.mode(0o700);
  await f.serve(service.startPairedServer, yes, async (request, handle, grant) => {
    assert.equal((await request(changes[0])).receipt.slot, 1);
    assert.deepEqual(await edits(handle), expected.slice(0, 1));
    await api.bindOrdinaryEditor(origin, grant);
    api.checkPairedStartup(origin);
    for (const path of [join(f.data, 'store'), f.data]) {
      const original = path + '-original';
      renameSync(path, original);
      cpSync(original, path, { recursive: true });
      assert.throws(() => api.checkPairedStartup(origin), /Invalid paired store/);
      rmSync(path, { recursive: true });
      renameSync(original, path);
      api.checkPairedStartup(origin);
    }
  });
});
