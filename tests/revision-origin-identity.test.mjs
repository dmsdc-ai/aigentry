import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, chmodSync, cpSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import * as api from '../apps/server/store-api.mjs';
import { openLocalDevice } from '../modules/sync/local-device.mjs';

const profile = { deviceId: 'phone', source: 'current', serverId: 'linux', storeId: 'journal', generation: 1 };
const changes = [
  { kind: 'note', body: { title: 'Map', project: 'trip', body: 'East', tags: '' } },
  { kind: 'task', body: { title: 'Visit', project: 'trip', status: 'todo', priority: 'mid', note: '' } },
].map(row => ({ ...row, source: 'current', base: 0, id: 'trip-' + row.kind, changeId: 'save-' + row.kind }));
const expected = changes.map(change => ({ status: 'pending', delivery: { device: profile.deviceId, ...change } }));

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'fake014-'));
  const data = join(root, 'data');
  const directory = join(root, 'device');
  const { storeId: originStoreId } = api.openDataStore(data);
  t.after(() => {
    chmodSync(data, 0o700);
    rmSync(root, { recursive: true, force: true });
  });
  const scope = Object.freeze({ ...profile, originStoreId, user: 'synthetic', task: '1368',
    session: 'fake014', attempt: 1, purpose: 'offline-pending-only' });
  const deviceDir = mkdtempSync(directory);
  const { dev, ino } = statSync(deviceDir, { bigint: true });
  const config = { ...profile, directory: deviceDir, directoryId: dev + ':' + ino,
    privateKey: generateKeyPairSync('ed25519').privateKey, serverKey: generateKeyPairSync('ed25519').publicKey };
  openLocalDevice({ ...config, initialize: true }).close();


  const store = join(data, 'store');
  mode(data, 0o500);
  assert.equal(statSync(store).mode & 0o7777, 0o700);

  async function session(allow, run) {
    const origin = api.openDataStore(data);
    assert.equal(origin.storeId, originStoreId);
    assert.equal(statSync(data).mode & 0o7777, 0o500);
    const handle = openLocalDevice(config);
    const trace = { calls: 0, denied: 0, invalid: 0 };
    try {
      const grant = Object.freeze({ scope,
        device: Object.freeze({ snapshot: handle.snapshot, enqueue: handle.enqueue }),
        authorize(actual, row) {
          trace.calls++;
          if (!equal(actual, scope) || !expected.some(item => equal(item.delivery, row))) {
            trace.invalid++;
            return false;
          }
          if (allow(trace.calls)) return true;
          trace.denied++;
          return false;
        },
      });
      const editor = await api.editorService(origin, grant);
      assert.ok(editor);
      try {
        const save = change => api.applyChange({ store: origin.store, editor }, structuredClone(change));
        await run({ save, handle, editor, trace, ledger: origin.store });
      } finally { await editor.stop(); }
    } finally {
      handle.close();
      t.diagnostic(JSON.stringify(trace));
      assert.equal(trace.invalid, 0);
    }
  }

  async function persisted(wanted) {
    const reader = openLocalDevice(config);
    try { await queue(t, reader, wanted, 'reopened'); } finally { reader.close(); }
  }
  return { root, data, store, deviceDir, session, persisted };
}

function mode(path, bits) {
  chmodSync(path, bits);
  assert.equal(statSync(path).mode & 0o7777, bits);
}

async function queue(t, handle, wanted, stage) {
  const doc = await handle.snapshot();
  t.diagnostic(stage + ' pending=' + doc.edits.length + ' expected=' + wanted.length);
  assert.equal(doc.blocked, false);
  assert.equal(doc.since, 0);
  assert.deepEqual(await handle.changes(), []);
  assert.deepEqual(doc.edits, wanted);
}

function saved(result, index, duplicate = false) {
  const { receipt, conflict } = result;
  assert.equal(conflict, false);
  assert.equal(receipt.changeId, changes[index].changeId);
  assert.equal(receipt.slot, index + 1);
  assert.equal(receipt.status, 'applied');
  assert.equal(receipt.durable, true);
  assert.equal(receipt.duplicate, duplicate);
}

const yes = () => true;
test('0500 ordinary approved note and task survive restart and retry exactly once', async t => {
  const f = fixture(t);
  await f.session(yes, async ({ save, handle, trace }) => {
    for (const [i, change] of changes.entries()) {
      saved(await save(change), i);
      await queue(t, handle, expected.slice(0, i + 1), change.kind);
    }
    assert.ok(trace.calls >= 2);
  });
  await f.persisted(expected);
  await f.session(yes, async ({ save, editor, handle, ledger }) => {
    await editor.resume();
    await queue(t, handle, expected, 'restart');
    for (const [i, change] of changes.entries()) saved(await save(change), i, true);
    assert.equal(ledger.snapshot().slots, 2);
    await queue(t, handle, expected, 'retry');
  });
  await f.persisted(expected);
});

test('0500 live revocation leaves the second save local without a replay marker', async t => {
  const f = fixture(t);
  let active = true;
  await f.session(() => active, async ({ save, handle, trace, ledger }) => {
    saved(await save(changes[0]), 0);
    await queue(t, handle, expected.slice(0, 1), 'before revocation');
    active = false;
    saved(await save(changes[1]), 1);
    assert.ok(trace.denied > 0);
    assert.deepEqual(ledger.editorIntents().map(item => item.slot), [1]);
    await queue(t, handle, expected.slice(0, 1), 'revoked');
  });
  await f.session(yes, async ({ editor }) => { await editor.resume(); });
  await f.persisted(expected.slice(0, 1));
});

function contents(path) {
  if (!statSync(path).isDirectory()) return readFileSync(path);
  return readdirSync(path).sort().map(name => [name, contents(join(path, name))]);
}

function identity(path) {
  const { dev, ino } = statSync(path, { bigint: true });
  return [dev, ino];
}

// Make changes only inside the disposable fixture. Restore the live device
// before inspecting its queue or closing the writer lease.
async function altered(f, variant, run, replay = true) {
  const [key, action] = variant.split(' ');
  const path = f[key];
  if (action === 'permissions') {
    const prior = statSync(path).mode & 0o7777;
    mode(path, prior | 0o040);
    try { await run(); } finally { mode(path, prior); }
    return;
  }
  const old = join(f.root, 'original');
  const pin = identity(path);
  const storePin = identity(f.store);
  if (key === 'store') mode(f.data, 0o700);
  renameSync(path, old);
  try {
    if (key === 'data') {
      // Isolate replacement of the parent from replacement of its store.
      mkdirSync(path, { mode: 0o700 });
      mode(old, 0o700);
      renameSync(join(old, 'store'), f.store);
      mode(path, 0o500);
      assert.deepEqual(identity(f.store), storePin);
    } else {
      cpSync(old, path, { recursive: true });
      if (key === 'store') mode(f.data, 0o500);
      assert.deepEqual(contents(path), contents(old));
    }
    assert.notDeepEqual(identity(path), pin);
    assert.equal(statSync(f.data).mode & 0o7777, 0o500);
    assert.equal(statSync(f.store).mode & 0o7777, 0o700);
    const before = contents(path);
    await run();
    if (replay || key === 'deviceDir') assert.deepEqual(contents(path), before, 'unexpected directory write');
  } finally {
    if (key === 'store' || key === 'data') mode(f.data, 0o700);
    if (key === 'data') {
      mode(old, 0o700);
      renameSync(f.store, join(old, 'store'));
    }
    rmSync(path, { recursive: true, force: true });
    renameSync(old, path);
    mode(f.data, 0o500);
    assert.deepEqual(identity(path), pin);
  }
}

for (const variant of ['deviceDir copy', 'data replacement', 'store copy',
  'data permissions', 'store permissions', 'deviceDir permissions']) {
  test('0500 fresh save cannot transfer after ' + variant, async t => {
    const f = fixture(t);
    await f.session(yes, async ({ save, handle, trace, ledger }) => {
      await altered(f, variant, async () => {
        let result, refused = false;
        try {
          result = await save(changes[0]);
        } catch (error) {
          refused = true;
          assert.equal(error.status, 500);
          assert.match(error.message, /task store refused the change/i);
          assert.equal(ledger.snapshot().slots, 0);
          t.diagnostic('local refused=1 saved=0');
        }
        if (!refused) {
          saved(result, 0);
          assert.equal(ledger.snapshot().slots, 1);
          t.diagnostic('local refused=0 saved=1');
        }
        assert.deepEqual(ledger.editorIntents(), []);
        assert.equal(trace.calls, 0);
      }, false);
      await queue(t, handle, [], 'fresh rejected');
    });
    await f.persisted([]);
  });

  test('0500 pending replay rejects ' + variant, async t => {
    const f = fixture(t);
    // Permit the local intent, then withdraw approval before queue publication.
    await f.session(call => call === 1, async ({ save, ledger, handle, trace }) => {
      saved(await save(changes[0]), 0);
      assert.deepEqual(ledger.editorIntents().map(item => item.slot), [1]);
      assert.ok(trace.denied > 0);
      await queue(t, handle, [], 'withheld');
    });
    await f.session(yes, async ({ editor, handle, trace }) => {
      await altered(f, variant, async () => {
        await editor.resume();
        t.diagnostic(variant + ' replay authorization calls=' + trace.calls);
        assert.equal(trace.calls, 0);
      });
      await queue(t, handle, [], 'rejected');
    });
    await f.persisted([]);
    // Same intent must be deliverable once the approved directories return.
    await f.session(yes, async ({ editor, handle, trace }) => {
      await editor.resume();
      assert.ok(trace.calls > 0);
      await queue(t, handle, expected.slice(0, 1), 'restored');
    });
    await f.persisted(expected.slice(0, 1));
  });
}
