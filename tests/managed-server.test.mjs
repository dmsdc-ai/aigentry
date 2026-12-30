import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync,
  rmSync, statSync } from 'node:fs';
import { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { startServer } from '../apps/server/main.mjs';
import { openDataStore } from '../apps/server/store-api.mjs';
import { openLocalDevice, openManagedLocalDevice } from '../modules/sync/local-device.mjs';

const task = { changeId: 'save-task', source: 'current', kind: 'task', id: 'item-one', base: 0,
  body: { title: 'One', project: 'demo', status: 'todo', priority: 'mid', note: '' } };
const note = { changeId: 'save-note', source: 'current', kind: 'note', id: 'item-two', base: 0,
  body: { title: 'Two', project: 'demo', body: 'Private sample', tags: '' } };
const delivery = change => ({ device: 'phone', ...change });
const update = { ...task, changeId: 'update-one', base: 1, body: { ...task.body, title: 'Edited' } };
const collision = { ...update, changeId: 'collision', base: 0 };

function fixture(t, legacy = false) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'managed-server-'));
  function pin(prefix) {
    const directory = mkdtempSync(join(root, prefix));
    const { dev, ino } = statSync(directory, { bigint: true });
    return { directory, directoryId: dev + ':' + ino };
  }
  const data = join(root, 'data');
  const profile = { deviceId: 'phone', source: 'current', serverId: 'linux',
    storeId: 'journal', generation: 1 };
  const options = { ...pin('device-'), ...profile,
    privateKey: generateKeyPairSync('ed25519').privateKey,
    serverKey: generateKeyPairSync('ed25519').publicKey };
  const { store, storeId } = openDataStore(data);
  const scope = Object.freeze({ ...profile, originStoreId: storeId, user: 'synthetic',
    task: '1368', session: 'fake026', attempt: 1, purpose: 'offline-pending-only' });
  const f = { t, data, root, store, scope, active: true, allow: () => true, calls: [] };
  const owner = Object.freeze({ ...pin('vault-'), scopeId: 'fake026-1368-1', active: () => f.active,
    editorScope: Object.freeze({ ...scope }) });
  let server;
  f.open = initialize => {
    const config = { ...options, initialize };
    f.handle = legacy ? openLocalDevice(config) : openManagedLocalDevice(config, owner);
    const { snapshot, enqueue } = f.handle;
    f.grant = { managed: true, scope, device: Object.freeze({ snapshot, enqueue }),
      authorize(actual, row) {
        if (!isDeepStrictEqual(actual, scope) ||
            ![task, note, update, collision].some(change => isDeepStrictEqual(delivery(change), row))) return false;
        f.calls.push(row.changeId);
        return f.allow(row);
      } };
  };
  f.start = async () => {
    server = await startServer({ data, port: 0, editorIntent: Object.freeze(f.grant) });
  };
  f.post = async (change, route = '/api/change') => {
    const { address, port } = server.address();
    assert.equal(address, '127.0.0.1');
    const origin = 'http://127.0.0.1:' + port;
    const response = await fetch(origin + route, { method: 'POST', redirect: 'error',
      headers: { Origin: origin, 'X-Aigentry': '1', 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(30000), body: JSON.stringify(change) });
    return { status: response.status, ok: response.ok, text: await response.text() };
  };
  f.close = async () => {
    if (server) await new Promise((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
    server = undefined;
    f.handle?.close();
    f.handle = undefined;
  };
  f.evidence = () => [options.directory, owner.directory].map(dir =>
    readdirSync(dir).sort().map(name => [name, readFileSync(join(dir, name))]));
  f.local = () => ({ ...store.snapshot(), intents: store.editorIntents() });
  t.after(async () => {
    try { await f.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  f.open(true);
  return f;
}

function checkFailure(f, response) {
  assert.ok(response.status >= 400 && response.status < 600, 'expected HTTP refusal');
  assert.ok(!response.text.includes(f.root));
  assert.doesNotMatch(response.text, /Private sample|private approval detail|fake026-1368-1|at .*\.mjs:/);
}

function replaceDirectory(f, path) {
  const saved = path + '.saved';
  renameSync(path, saved);
  openDataStore(f.data);
  f.saved = path === f.data ? join(saved, 'store') : saved;
  f.originalEntries = readdirSync(f.saved).sort();
}

// Keep the same attempts on both revisions. A refused startup is counted separately
// from an HTTP rejection. Transport errors and incomplete observations fail the run.
const cases = [
  { name: 'denied exact approval', setup(f) { f.allow = () => false; }, requireCall: true },
  { name: 'approval throws', setup(f) { f.allow = () => { throw Error('private approval detail'); }; },
    requireCall: true },
  { name: 'invalid origin', boot: true, setup(f) {
    f.grant.scope = Object.freeze({ ...f.scope, originStoreId: 'other' });
  } },
  { name: 'wrong device generation', boot: true, setup(f) {
    f.grant.scope = Object.freeze({ ...f.scope, generation: 2 });
  } },
  { name: 'revoked before listen', boot: true, setup(f) { f.active = false; } },
  { name: 'revoked after listen', live(f) { f.active = false; } },
  { name: 'missing device', boot: true, setup(f) { delete f.grant.device; } },
  { name: 'unsupported queued revision', boot: true, async setup(f) {
    assert.equal(await f.handle.enqueue(update), 'pending');
  } },
  { name: 'ordinary device substitution', boot: true, legacy: true },
  { name: 'missing authorization', boot: true, setup(f) { delete f.grant.authorize; } },
  { name: 'malformed managed flag', boot: true, setup(f) { f.grant.managed = 'true'; } },
  { name: 'recognized pair without flag', setup(f) {
    delete f.grant.managed;
    f.allow = () => false;
  }, requireCall: true },
  { name: 'stale store', live(f) { replaceDirectory(f, join(f.data, 'store')); } },
  { name: 'stale data root', live(f) { replaceDirectory(f, f.data); } },
  { name: 'data root no longer private', live(f) { chmodSync(f.data, 0o755); } },
  { name: 'unsupported update', seed: [task], change: update },
  { name: 'occupied base zero', seed: [task], change: collision },
  { name: 'resolve existing conflict', seed: [task, collision], route: '/api/resolve',
    change: { ...update, slot: 2 } },
  { name: 'duplicate with altered content', first: task, change: { ...collision, changeId: task.changeId } },
  { name: 'duplicate after approval withdrawn', first: note, live(f) { f.allow = () => false; } },
  { name: 'duplicate after owner revoked', first: note, live(f) { f.active = false; } },
  { name: 'duplicate without intent', seed: [note] },
];

test('fixed managed refusal matrix', async t => {
  let attempted = 0, refusedStartup = 0, falseSuccesses = 0, appends = 0;
  for (const c of cases) await t.test(c.name, async sub => {
    const f = fixture(sub, c.legacy);
    for (const change of c.seed ?? []) f.store.apply(change);
    if (c.route) assert.equal(f.local().conflicts[0].slot, 2);
    await c.setup?.(f);
    let before = f.local(), evidence = f.evidence();
    const listen = sub.mock.method(Server.prototype, 'listen');
    let refusal;
    try { await f.start(); } catch (error) { refusal = error; }
    const listens = listen.mock.callCount();
    listen.mock.restore();
    if (refusal) {
      assert.ok(c.boot && refusal instanceof Error, 'unexpected startup failure');
      refusedStartup++;
      sub.diagnostic('startup refused, listen calls=' + listens);
      assert.equal(listens, 0);
      assert.deepEqual(f.local(), before);
      assert.deepEqual(f.evidence(), evidence);
      return;
    }
    if (c.first) {
      assert.equal((await f.post(c.first)).status, 200);
      before = f.local();
      evidence = f.evidence();
      f.calls.length = 0;
    }
    c.live?.(f);
    const response = await f.post(c.change ?? note, c.route);
    attempted++;
    if (response.ok) falseSuccesses++;
    const after = f.local();
    const delta = after.slots - before.slots;
    appends += Math.max(0, delta);
    const rows = f.active ? (await f.handle.snapshot()).edits : undefined;
    sub.diagnostic(JSON.stringify({ status: response.status, slotDelta: delta,
      intents: after.intents.length, pending: rows?.length ?? 'revoked',
      deviceChanged: !isDeepStrictEqual(evidence, f.evidence()), approvals: f.calls.length }));
    if (f.saved) assert.deepEqual(readdirSync(f.saved).sort(), f.originalEntries);
    assert.deepEqual(after, before, 'refused write changed the store');
    assert.deepEqual(f.evidence(), evidence, 'refused write changed device or recovery evidence');
    assert.ok(!c.boot, 'invalid startup reached listen');
    checkFailure(f, response);
    if (c.requireCall) assert.ok(f.calls.includes(note.changeId));
  });
  t.diagnostic(JSON.stringify({ planned: cases.length, attempted, refusedStartup, falseSuccesses, appends }));
  assert.equal(attempted + refusedStartup, cases.length);
  assert.equal(falseSuccesses, 0);
  assert.equal(appends, 0);
});

async function checkSaved(f, changes) {
  const { slots, records, conflicts, intents } = f.local();
  const doc = await f.handle.snapshot();
  assert.equal(slots, changes.length);
  assert.equal(records.length, slots);
  assert.deepEqual(conflicts, []);
  assert.equal(intents.length, slots);
  assert.equal(doc.since, 0);
  assert.equal(doc.blocked, false);
  assert.deepEqual(doc.edits, changes.map(change => ({ status: 'pending', delivery: delivery(change) })));
  for (const [i, change] of changes.entries()) {
    const slot = i + 1;
    const { marker } = intents[i];
    assert.match(marker, /^[a-f0-9]{64}$/);
    assert.deepEqual(intents[i], { marker, slot, change });
    const { base, ...fields } = change;
    const record = records.find(row => row.slot === slot);
    assert.deepEqual(record, { ...fields, slot, revision: base + 1, digest: record.digest });
  }
}

async function save(f, change, slot, duplicate) {
  const calls = f.calls.length;
  const response = await f.post(change);
  assert.equal(response.status, 200);
  f.t.diagnostic(JSON.stringify({ kind: change.kind, duplicate, status: response.status,
    slots: f.local().slots, intents: f.local().intents.length, pending: (await f.handle.snapshot()).edits.length }));
  const { receipt, conflict } = JSON.parse(response.text);
  assert.equal(conflict, false);
  assert.equal(receipt.status, 'applied');
  assert.equal(receipt.durable, true);
  assert.equal(receipt.slot, slot);
  assert.equal(receipt.changeId, change.changeId);
  assert.equal(receipt.duplicate, duplicate);
  assert.equal(f.local().intents.length, (await f.handle.snapshot()).edits.length);
  assert.ok(f.calls.slice(calls).includes(change.changeId), 'save must check exact approval');
  return receipt;
}

test('approved task and note persist exactly once across HTTP retries and fresh open', async t => {
  const f = fixture(t);
  const changes = [task, note];
  const receipts = [];
  await f.start();
  for (const [i, change] of changes.entries()) {
    receipts.push(await save(f, change, i + 1, false));
    await checkSaved(f, changes.slice(0, i + 1));
  }
  const committed = f.local();
  for (const reopen of [false, true]) {
    if (reopen) {
      await f.close();
      f.open(false);
      await checkSaved(f, changes); // Replay must not mask missing persisted rows.
      await f.start();
    }
    const evidence = f.evidence();
    for (const [i, change] of changes.entries()) {
      assert.deepEqual(await save(f, change, i + 1, true), { ...receipts[i], duplicate: true });
      assert.deepEqual(f.local(), committed);
      assert.deepEqual(f.evidence(), evidence);
      await checkSaved(f, changes);
    }
  }
});

test('withheld handoff retains the intent and requires approved replay before listen', async t => {
  const f = fixture(t);
  await f.start();
  const evidence = f.evidence();
  let withheld = false;
  f.allow = () => {
    if (f.store.editorIntents().length) withheld = true;
    return !withheld;
  };
  const result = await f.post(note);
  const committed = f.local();
  t.diagnostic(JSON.stringify({ status: result.status, withheld, slots: committed.slots,
    intents: committed.intents.length, pending: (await f.handle.snapshot()).edits.length }));
  checkFailure(f, result);
  assert.ok(withheld);
  assert.equal(committed.slots, 1);
  assert.equal(committed.intents.length, 1);
  assert.deepEqual(committed.intents[0].change, note);
  assert.match(committed.intents[0].marker, /^[a-f0-9]{64}$/);
  assert.deepEqual(f.evidence(), evidence);
  await f.close();

  f.open(false);
  f.allow = () => false;
  const listen = t.mock.method(Server.prototype, 'listen');
  await assert.rejects(f.start());
  assert.equal(listen.mock.callCount(), 0);
  assert.deepEqual(f.local(), committed);
  assert.deepEqual((await f.handle.snapshot()).edits, []);
  await f.close();

  f.open(false);
  let replayBeforeListen = false;
  f.allow = () => {
    replayBeforeListen = listen.mock.callCount() === 0;
    return true;
  };
  await f.start();
  listen.mock.restore();
  assert.ok(replayBeforeListen);
  await checkSaved(f, [note]);
  await save(f, note, 1, true);
  assert.deepEqual(f.local(), committed);
  await checkSaved(f, [note]);
});
