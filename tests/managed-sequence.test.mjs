import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { startServer } from '../apps/server/main.mjs';
import { openDataStore, validateChange } from '../apps/server/store-api.mjs';
import { openManagedLocalDevice } from '../modules/sync/local-device.mjs';

// Store normalization sorts the flat body keys before hashing.
const task = { changeId: 'save-one', source: 'current', kind: 'task', id: 'item-one', base: 0,
  body: { note: '', priority: 'mid', project: 'demo', status: 'todo', title: 'One' } };
const note = { changeId: 'save-two', source: 'current', kind: 'note', id: 'item-two', base: 0,
  body: { body: 'Synthetic text', project: 'demo', tags: '', title: 'Two' } };
const seed = { ...task, changeId: 'save-seed', id: 'item-seed', body: { ...task.body, title: 'Seed' } };
const update = { ...seed, changeId: 'edit-seed', base: 1, body: { ...seed.body, title: 'Rejected edit' } };
const delivery = change => ({ device: 'phone', ...change });
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function evidence(dir) {
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    .map(entry => {
      const path = join(dir, entry.name);
      return [entry.name, entry.isDirectory() ? evidence(path) : readFileSync(path)];
    });
}

async function fixture(t, permitted) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'managed-sequence-'));
  let server, handle, active = true;
  t.after(async () => {
    try {
      if (server) await new Promise((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
    } finally {
      try { handle?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
    }
  });
  function pin(prefix) {
    const directory = mkdtempSync(join(root, prefix));
    const { dev, ino } = statSync(directory, { bigint: true });
    return { directory, directoryId: dev + ':' + ino };
  }
  const data = join(root, 'data');
  const { store, storeId } = openDataStore(data);
  const profile = { deviceId: 'phone', source: 'current', serverId: 'linux', storeId: 'journal', generation: 1 };
  const scope = Object.freeze({ user: 'synthetic', task: '1368', session: 'fake023', attempt: 1,
    purpose: 'offline-pending-only', originStoreId: storeId, ...profile });
  const config = { ...pin('device-'), ...profile, privateKey: generateKeyPairSync('ed25519').privateKey,
    serverKey: generateKeyPairSync('ed25519').publicKey };
  const owner = Object.freeze({ ...pin('vault-'), scopeId: 'fake023-1368-1', active: () => active,
    editorScope: Object.freeze({ ...scope }) });
  handle = openManagedLocalDevice({ ...config, initialize: true }, owner);
  const { snapshot, enqueue } = handle;
  const approvals = new Set();
  const editorIntent = Object.freeze({ managed: true, scope, device: Object.freeze({ snapshot, enqueue }),
    authorize(actual, row) {
      if (!active || !isDeepStrictEqual(actual, scope) ||
          !permitted.some(change => isDeepStrictEqual(row, delivery(change)))) return false;
      approvals.add(row.changeId);
      return true;
    } });
  server = await startServer({ data, port: 0, editorIntent });
  const { address, port } = server.address();
  assert.equal(address, '127.0.0.1');
  const origin = 'http://127.0.0.1:' + port;
  async function post(change) {
    const response = await fetch(origin + '/api/change', { method: 'POST', redirect: 'error',
      headers: { Origin: origin, 'X-Aigentry': '1', 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(30000), body: JSON.stringify(change) });
    return { status: response.status, text: await response.text() };
  }
  async function refused(change) {
    const before = evidence(root);
    const response = await post(change);
    assert.deepEqual(evidence(root), before, 'refusal changed persisted evidence');
    assert.ok(response.status >= 400 && response.status < 600);
    assert.ok(!response.text.includes(root));
    assert.doesNotMatch(response.text, /Rejected edit|Synthetic text|fake023|item-|save-|\.mjs:/);
  }
  async function persisted(changes) {
    const { slots, records, conflicts } = store.snapshot();
    assert.equal(slots, changes.length);
    assert.equal(records.length, slots);
    assert.deepEqual(conflicts, []);
    const intents = changes.map((change, i) => {
      const slot = i + 1;
      const digest = hash(change.body);
      const marker = hash([Object.values(scope), slot, delivery(change)]);
      const { base, ...fields } = change;
      assert.deepEqual(records.find(row => row.slot === slot), { ...fields, slot, revision: 1, digest });
      assert.ok(approvals.has(change.changeId));
      return { change, slot, marker, digest };
    });
    assert.deepEqual(store.managedIntents(), intents);
    const doc = await handle.snapshot();
    assert.equal(doc.since, 0);
    assert.equal(doc.blocked, false);
    assert.deepEqual(doc.edits, changes.map(change => ({ status: 'pending', delivery: delivery(change) })));
  }
  async function reopen() {
    await new Promise((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
    server = undefined;
    handle.close();
    handle = openManagedLocalDevice({ ...config, initialize: false }, owner);
  }
  return { post, refused, persisted, reopen, disk: () => evidence(root), revoke() { active = false; } };
}

function saved(response, change, slot, duplicate) {
  assert.equal(response.status, 200, change.changeId + ' HTTP ' + response.status);
  const { body, ...fields } = change;
  assert.deepEqual(JSON.parse(response.text), { conflict: false, receipt: { ...fields, slot, duplicate,
    status: 'applied', durable: true, head: 0, revision: 1, digest: hash(body) } });
}

test('a valid but unsupported update leaves the same listener usable for task and note saves', async t => {
  const f = await fixture(t, [seed, update, task, note]);
  saved(await f.post(seed), seed, 1, false);
  await f.persisted([seed]);
  assert.deepEqual(validateChange(update), update);
  await f.refused(update);
  await f.persisted([seed]);
  const first = await f.post(task);
  const second = await f.post(note);
  assert.deepEqual([first.status, second.status], [200, 200]);
  saved(first, task, 2, false);
  saved(second, note, 3, false);
  await f.persisted([seed, task, note]);
});

test('concurrent exact grants commit distinct creates and preserve both receipts on retry', async t => {
  const f = await fixture(t, [task, note]);
  const responses = await Promise.all([f.post(task), f.post(note)]);
  assert.deepEqual(responses.map(r => r.status), [200, 200]);
  const order = JSON.parse(responses[0].text).receipt.slot === 1 ? [task, note] : [note, task];
  for (const [i, change] of [task, note].entries()) saved(responses[i], change, order.indexOf(change) + 1, false);
  await f.persisted(order);
  const before = f.disk();
  const retries = await Promise.all(order.map(f.post));
  retries.forEach((response, i) => saved(response, order[i], i + 1, true));
  assert.deepEqual(f.disk(), before);
  await f.reopen();
  await f.persisted(order);
});

test('two simultaneous copies produce one creation and one duplicate on disk', async t => {
  const f = await fixture(t, [note]);
  const pair = await Promise.all([f.post(note), f.post(note)]);
  assert.deepEqual(pair.map(r => r.status), [200, 200]);
  const original = pair.findIndex(r => JSON.parse(r.text).receipt.duplicate === false);
  assert.ok(original >= 0);
  saved(pair[original], note, 1, false);
  saved(pair[1 - original], note, 1, true);
  await f.persisted([note]);
  const before = f.disk();
  saved(await f.post(note), note, 1, true);
  assert.deepEqual(f.disk(), before);
  await f.reopen();
  await f.persisted([note]);
});

test('revoked ownership refuses both duplicate and new writes on the live listener', async t => {
  const f = await fixture(t, [task, note]);
  saved(await f.post(task), task, 1, false);
  await f.persisted([task]);
  f.revoke();
  await f.refused(task);
  await f.refused(note);
});
