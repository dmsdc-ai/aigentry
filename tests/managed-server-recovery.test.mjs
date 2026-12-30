import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { startServer } from '../apps/server/main.mjs';
import { openDataStore } from '../apps/server/store-api.mjs';
import { matchesOfflineLease, openManagedLocalDevice } from '../modules/sync/local-device.mjs';

const task = { changeId: 'save-task', source: 'current', kind: 'task', id: 'item-one', base: 0,
  body: { title: 'Demo One', project: 'demo', status: 'todo', priority: 'mid', note: '' } };
const note = { changeId: 'save-note', source: 'current', kind: 'note', id: 'item-two', base: 0,
  body: { title: 'Demo Two', project: 'demo', body: 'Sample text', tags: '' } };

function fixture(t, change) {
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'managed-http-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function pin(name) {
    const directory = join(root, name);
    fs.mkdirSync(directory, { mode: 0o700 });
    const { dev, ino } = fs.statSync(directory, { bigint: true });
    return { directory, directoryId: String(dev) + ':' + ino };
  }
  const data = join(root, 'data');
  const profile = { deviceId: 'phone', source: 'current', serverId: 'linux',
    storeId: 'journal', generation: 1 };
  const options = { ...profile, ...pin('device'), privateKey: generateKeyPairSync('ed25519').privateKey,
    serverKey: generateKeyPairSync('ed25519').publicKey };
  const vault = pin('vault');
  const { store, storeId } = openDataStore(data);
  const scope = Object.freeze({ ...profile, originStoreId: storeId, user: 'synthetic',
    task: '1368', session: 'fake004', attempt: 1, purpose: 'offline-pending-only' });
  const delivery = { device: profile.deviceId, ...change };
  const state = join(options.directory, 'state.json');
  const head = join(vault.directory, 'head');
  let initialized = false;

  function committed() {
    const fresh = openDataStore(data).store;
    const intents = fresh.editorIntents();
    const snapshot = fresh.snapshot();
    const marker = intents[0]?.marker;
    assert.match(marker ?? '', /^[a-f0-9]{64}$/, 'missing durable managed marker');
    assert.deepEqual(intents, [{ slot: 1, marker, change }]);
    const { base, ...fields } = change;
    const digest = snapshot.records[0]?.digest;
    assert.ok(digest);
    assert.equal(snapshot.slots, 1);
    assert.deepEqual(snapshot.conflicts, []);
    assert.deepEqual(snapshot.records, [{ ...fields, slot: 1, revision: base + 1, digest }]);
    return { intents, snapshot };
  }

  async function session(permit, run) {
    let active = true;
    const owner = Object.freeze({ ...vault, scopeId: 'fake004-1368-1', active: () => active,
      editorScope: Object.freeze({ ...scope }) });
    const handle = openManagedLocalDevice({ ...options, initialize: !initialized }, owner);
    initialized = true;
    let server;
    try {
      const device = Object.freeze({ snapshot: handle.snapshot, enqueue: handle.enqueue });
      assert.ok(matchesOfflineLease(device.snapshot, scope, device.enqueue));
      const calls = { allowed: 0, denied: 0 };
      const editorIntent = Object.freeze({ scope, device, managed: true,
        authorize(actual, row) {
          const ok = active && isDeepStrictEqual(actual, scope) && isDeepStrictEqual(row, delivery)
            && permit(store) === true;
          calls[ok ? 'allowed' : 'denied']++;
          return ok;
        },
      });
      async function start() {
        server = await startServer({ data, port: 0, editorIntent });
      }
      async function post() {
        const origin = 'http://127.0.0.1:' + server.address().port;
        const response = await fetch(origin + '/api/change', {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
          headers: { Origin: origin, 'X-Aigentry': '1', 'Content-Type': 'application/json' },
          body: JSON.stringify(change),
        });
        return { status: response.status, text: await response.text() };
      }
      async function pending(expected) {
        const doc = await handle.snapshot();
        assert.equal(doc.blocked, false);
        assert.equal(doc.since, 0);
        assert.deepEqual(doc.edits, expected ? [{ status: 'pending', delivery }] : []);
      }
      await run({ start, post, pending, calls });
    } finally {
      try {
        if (server) await new Promise(resolve => server.close(resolve));
      } finally {
        handle.close();
        active = false;
      }
    }
  }

  function refused(response, calls, faults) {
    const { status, text } = response;
    const detail = JSON.stringify({ status, ...calls, faults });
    t.diagnostic('false successful saves ' + Number(status >= 200 && status < 300) + '/1 ' + detail);
    assert.ok(status >= 400 && status < 600, 'managed save acknowledged or redirected ' + detail);
    assert.ok(calls.allowed > 0, 'server skipped exact managed approval ' + detail);
    for (const value of [root, change.changeId, change.body.title, 'synthetic publication failure',
      'LOCAL_PUBLICATION_UNCERTAIN', 'entry-2', '.publishing', '"receipt"']) {
      assert.ok(!text.includes(value), 'unredacted managed error or receipt');
    }
  }
  return { session, committed, refused, state, head, vault: vault.directory, directory: options.directory };
}

const allow = () => true;

async function successfulSave(f, client, duplicate) {
  const before = client.calls.allowed;
  const response = await client.post();
  assert.equal(response.status, 200);
  assert.ok(client.calls.allowed > before, 'HTTP success skipped current managed approval');
  const { receipt, conflict } = JSON.parse(response.text);
  assert.equal(conflict, false);
  assert.equal(receipt.status, 'applied');
  assert.equal(receipt.durable, true);
  assert.equal(receipt.duplicate, duplicate);
  assert.equal(receipt.slot, 1);
  const saved = f.committed();
  assert.equal(receipt.changeId, saved.intents[0].change.changeId);
  assert.equal(receipt.digest, saved.snapshot.records[0].digest);
  await client.pending(true);
  return saved;
}

for (const change of [task, note]) {
  test('managed HTTP persists one ' + change.kind + ' across a fresh retry', async t => {
    const f = fixture(t, change);
    let saved;
    await f.session(allow, async client => {
      await client.start();
      saved = await successfulSave(f, client, false);
    });
    const head = fs.readFileSync(f.head);
    await f.session(allow, async client => {
      await client.pending(true);
      await client.start();
      assert.deepEqual(await successfulSave(f, client, true), saved);
    });
    assert.deepEqual(fs.readFileSync(f.head), head);
  });
}

for (const late of [false, true]) {
  test(late ? 'HTTP refuses uncertainty after head rename' : 'HTTP refuses failed state rename', async t => {
    const f = fixture(t, task);
    const from = late ? join(f.vault, '.pending') : join(f.directory, '.next');
    const to = late ? f.head : f.state;
    let saved, evidence;
    function capture() {
      return [f.directory, f.vault].map(dir => fs.readdirSync(dir).sort()
        .filter(name => !name.startsWith('.writer-'))
        .map(name => [name, fs.readFileSync(join(dir, name))]));
    }
    await f.session(allow, async ({ start, post, calls }) => {
      await start();
      const prior = fs.readFileSync(to);
      const { renameSync } = fs;
      let faults = 0, response;
      try {
        fs.renameSync = (source, destination) => {
          if (source !== from || destination !== to) return renameSync(source, destination);
          if (late) renameSync(source, destination);
          faults++;
          evidence = capture();
          throw Object.assign(new Error('synthetic publication failure'), { code: 'EIO' });
        };
        syncBuiltinESMExports();
        response = await post();
      } finally {
        fs.renameSync = renameSync;
        syncBuiltinESMExports();
      }
      f.refused(response, calls, faults);
      assert.equal(faults, 1, 'POST must reach the selected managed publication boundary');
      assert.equal(fs.readFileSync(to).equals(prior), !late);
      assert.ok(fs.existsSync(join(f.vault, 'entry-2')));
      assert.ok(fs.existsSync(late ? join(f.vault, '.publishing') : from));
      assert.deepEqual(capture(), evidence);
      saved = f.committed();
    });
    assert.deepEqual(capture(), evidence);
    assert.deepEqual(f.committed(), saved);
  });
}

test('interrupted HTTP save survives denied boot and replays once before authorized listen', async t => {
  const f = fixture(t, note);
  let saved, initialHead, initialState;
  // Observe the durable slot instead of assuming a fixed number of preflight checks.
  await f.session(store => store.editorIntents().length === 0, async client => {
    await client.start();
    initialHead = fs.readFileSync(f.head);
    initialState = fs.readFileSync(f.state);
    f.refused(await client.post(), client.calls);
    assert.ok(client.calls.denied > 0, 'expected loss of approval after local commit');
    saved = f.committed();
    await client.pending(false);
  });

  for (const approved of [false, true]) {
    await f.session(() => approved, async client => {
      await client.pending(false);
      assert.deepEqual(fs.readFileSync(f.head), initialHead);
      assert.deepEqual(fs.readFileSync(f.state), initialState);
      assert.deepEqual(f.committed(), saved);
      const { listen } = Server.prototype;
      const publications = [];
      try {
        Server.prototype.listen = function (...args) {
          publications.push(fs.readFileSync(f.head));
          return listen.apply(this, args);
        };
        if (approved) await client.start();
        else await assert.rejects(client.start, 'unauthorized replay must reject startup');
      } finally {
        Server.prototype.listen = listen;
      }
      if (!approved) {
        assert.ok(client.calls.denied > 0);
        assert.deepEqual(publications, [], 'unauthorized replay attempted to listen');
        await client.pending(false);
        return;
      }
      assert.ok(client.calls.allowed > 0);
      await client.pending(true);
      const recovered = fs.readFileSync(f.head);
      assert.notDeepEqual(recovered, initialHead);
      assert.deepEqual(publications, [recovered], 'listen preceded durable replay');
      assert.deepEqual(await successfulSave(f, client, true), saved);
      assert.deepEqual(fs.readFileSync(f.head), recovered);
    });
    assert.deepEqual(f.committed(), saved);
  }
  await f.session(allow, async client => {
    await client.pending(true);
    await client.start();
    await client.pending(true);
  });
  assert.deepEqual(f.committed(), saved);
});
