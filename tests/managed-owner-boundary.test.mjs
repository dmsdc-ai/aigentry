import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { startServer } from '../apps/server/main.mjs';
import { applyChange, editorService, openDataStore } from '../apps/server/store-api.mjs';
import { openManagedLocalDevice, restoreManagedLocalDevice } from '../modules/sync/local-device.mjs';

const freeze = Object.freeze;
const profile = { deviceId: 'phone', source: 'current', serverId: 'linux', storeId: 'journal', generation: 1 };
const change = { changeId: 'owner-save', source: 'current', kind: 'note', id: 'owner-note', base: 0,
  body: { title: 'One', project: 'demo', body: 'Synthetic', tags: '' } };
const delivery = { device: profile.deviceId, ...change };
const reordered = record => freeze(Object.fromEntries(Object.entries(record).reverse()));
const unavailable = { message: 'Local device unavailable' };

function evidence(dir) {
  return readdirSync(dir).sort().map(name => {
    const path = join(dir, name);
    return [name, statSync(path).isDirectory() ? evidence(path) : readFileSync(path)];
  });
}

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'owner-boundary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function pin() {
    const directory = mkdtempSync(join(root, 'pin-'));
    const { dev, ino } = statSync(directory, { bigint: true });
    return { directory, directoryId: dev + ':' + ino };
  }
  const origin = openDataStore(join(root, 'one'));
  const second = openDataStore(join(root, 'two'));
  assert.notEqual(origin.storeId, second.storeId);
  const scope = freeze({ user: 'synthetic', task: 'c', session: 'a-b', attempt: 1,
    purpose: 'offline-pending-only', originStoreId: origin.storeId, ...profile });
  const options = { ...pin(), ...profile, privateKey: generateKeyPairSync('ed25519').privateKey,
    serverKey: generateKeyPairSync('ed25519').publicKey };
  const f = { origin, second, scope, options, disk: () => evidence(root),
    active: true, checks: 0, approvals: 0 };
  f.legacy = freeze({ ...pin(), scopeId: 'a-b-c-1', active() { f.checks++; return f.active; } });
  f.owner = freeze({ ...f.legacy, scopeId: 'enrollment-01', editorScope: scope });
  f.open = (owner, initialize = true) => openManagedLocalDevice({ ...options, initialize }, owner);
  return f;
}

function grant(f, handle, scope, flagged, permissive = false) {
  const { snapshot, enqueue } = handle;
  return freeze({ scope, device: freeze({ snapshot, enqueue }), ...(flagged ? { managed: true } : {}),
    authorize(actual, row) {
      f.approvals++;
      return permissive || (isDeepStrictEqual(actual, f.scope) && isDeepStrictEqual(row, delivery));
    } });
}

const close = server => new Promise((resolve, reject) =>
  server.close(error => error ? reject(error) : resolve()));

async function refused(t, f, handle, scope, entry, flagged, origin = f.origin) {
  const editorIntent = grant(f, handle, scope, flagged, true);
  const before = f.disk();
  const approvals = f.approvals;
  const listen = t.mock.method(Server.prototype, 'listen');
  let server, editor, error;
  try {
    if (entry === 'server') server = await startServer({ data: origin.root, port: 0, editorIntent });
    else editor = await editorService(origin, editorIntent);
  } catch (cause) {
    error = cause;
  } finally {
    listen.mock.restore();
    if (server) await close(server);
    if (editor) await editor.stop();
  }
  assert.equal(f.approvals, approvals);
  assert.deepEqual(f.disk(), before);
  assert.equal(listen.mock.callCount(), 0, 'unverified owner reached listen');
  assert.ok(error instanceof Error, 'unverified owner admitted or silently ignored');
  assert.equal(error.message, 'managed ' + entry + ' unavailable');
}

const split = { session: 'a', task: 'b-c' };
const variations = {
  unchanged: {}, split, user: { user: 'other' }, originStoreId: null,
};
const fields = { ...variations, task: { task: 'd' }, session: { session: 'b' }, attempt: { attempt: 2 },
  purpose: { purpose: 'other' }, deviceId: { deviceId: 'tablet' }, source: { source: 'legacy' },
  serverId: { serverId: 'other' }, storeId: { storeId: 'other' }, generation: { generation: 2 } };

for (const entry of ['editor', 'server']) for (const flagged of [true, false]) {
  const mode = entry + (flagged ? ' flagged' : ' unflagged');
  for (const legacy of [true, false]) {
    for (const [name, patch] of Object.entries(legacy ? variations : fields)) {
      if (!legacy && name === 'unchanged') continue;
      test((legacy ? 'legacy four-field ' : 'attested mismatch ') + mode + ' ' + name, async t => {
        const f = fixture(t);
        const origin = patch === null ? f.second : f.origin;
        const scope = freeze({ ...f.scope, ...patch, originStoreId: origin.storeId });
        if (legacy) assert.equal([scope.session, scope.task, scope.attempt].join('-'), f.legacy.scopeId);
        const handle = f.open(legacy ? f.legacy : f.owner);
        try {
          assert.deepEqual((await handle.snapshot()).edits, []);
          assert.deepEqual(origin.store.editorIntents(), []);
          assert.equal(origin.store.snapshot().slots, 0);
          await refused(t, f, handle, scope, entry, flagged, origin);
        } finally { handle.close(); }
      });
    }
  }

  test('opaque enrollment accepts reordered ' + mode + ' after reopen', async t => {
    const f = fixture(t);
    f.open(f.owner).close();
    const handle = f.open(reordered({ ...f.owner, editorScope: reordered(f.scope) }), false);
    const intent = grant(f, handle, freeze({ ...f.scope }), flagged);
    let server, editor;
    try {
      const before = f.disk();
      if (entry === 'server') {
        server = await startServer({ data: f.origin.root, port: 0, editorIntent: intent });
        assert.equal(server.listening, true);
      } else {
        editor = await editorService(f.origin, intent);
        await editor.resume();
        editor.check();
      }
      assert.equal(f.approvals, 0);
      assert.deepEqual(f.disk(), before);
      if (server) {
        const url = 'http://127.0.0.1:' + server.address().port;
        const response = await fetch(url + '/api/change', { method: 'POST', redirect: 'error',
          headers: { Origin: url, 'X-Aigentry': '1', 'Content-Type': 'application/json', Connection: 'close' },
          signal: AbortSignal.timeout(15000), body: JSON.stringify(change) });
        await response.text();
        assert.equal(response.status, 200);
      } else {
        const result = await applyChange({ ...f.origin, editor }, structuredClone(change));
        assert.equal(result.receipt.status, 'applied');
      }
      assert.ok(f.approvals > 0);
      assert.equal(f.origin.store.snapshot().slots, 1);
      assert.equal(f.origin.store.editorIntents().length, 1);
      assert.deepEqual((await handle.snapshot()).edits, [{ status: 'pending', delivery }]);
    } finally {
      try { if (server) await close(server); else await editor?.stop(); }
      finally { handle.close(); }
    }
  });
}

function rejectDevice(f, owner, initialize = false, options = f.options,
  api = { openManagedLocalDevice, restoreManagedLocalDevice }) {
  const before = f.disk();
  assert.throws(() => api.openManagedLocalDevice({ ...options, initialize }, owner).close(), unavailable);
  assert.deepEqual(f.disk(), before);
  if (!initialize) {
    assert.throws(() => api.restoreManagedLocalDevice({ ...options }, owner), unavailable);
    assert.deepEqual(f.disk(), before);
  }
}

test('malformed enrollment rejected before callbacks or initialization', t => {
  const f = fixture(t);
  const { user, ...missing } = f.scope;
  let reads = 0;
  const read = () => { reads++; return user; };
  const invalid = [
    undefined, null, { ...f.scope }, freeze(missing), freeze({ ...f.scope, extra: true }),
    freeze(Object.assign(Object.create({ user }), missing)), new Proxy(f.scope, {}),
    freeze({ ...missing, get user() { return read(); } }),
    freeze(Object.defineProperty({ ...missing }, 'user', { value: user })),
    ...[{ user: '' }, { task: 'bad task' }, { session: 'x/y' }, { attempt: '1' }, { attempt: 0 },
      { attempt: Number.MAX_SAFE_INTEGER + 1 }, { purpose: 'other' }, { originStoreId: 'A'.repeat(32) },
      { originStoreId: 'a'.repeat(31) }, { source: 'legacy' }, { generation: 2 }, { deviceId: 'other' },
      { serverId: 'other' }, { storeId: 'other' }].map(patch => freeze({ ...f.scope, ...patch })),
  ];
  for (const owner of [
    ...invalid.map(editorScope => freeze({ ...f.legacy, editorScope })),
    { ...f.owner }, new Proxy(f.owner, {}), freeze({ ...f.owner, extra: true }),
    freeze({ ...f.legacy, get editorScope() { reads++; return f.scope; } }),
  ]) {
    rejectDevice(f, owner, true);
    rejectDevice(f, owner);
  }
  rejectDevice(f, f.owner, true, { ...f.options, exchange() { reads++; } });
  assert.equal(reads, 0);
  assert.equal(f.checks, 0);
  f.open(f.owner).close();
  assert.ok(f.checks > 0);
});

for (const legacy of [true, false]) {
  test('same label cannot cross from ' + (legacy ? 'v2 to editor' : 'editor to v2'), t => {
    const f = fixture(t);
    const extended = freeze({ ...f.legacy, editorScope: f.scope });
    const original = legacy ? f.legacy : extended;
    f.open(original).close();
    rejectDevice(f, legacy ? extended : f.legacy);
    assert.equal(restoreManagedLocalDevice(f.options, original), true);
    f.open(original, false).close();
    // A v2-only implementation must not pass by rejecting every extended owner.
    if (legacy) {
      const control = fixture(t);
      control.open(freeze({ ...control.legacy, editorScope: control.scope })).close();
    }
  });
}

for (const populated of [false, true]) {
  test('cold ownership and restore with ' + (populated ? 'signed pending row' : 'empty history'), async t => {
    const f = fixture(t);
    const path = join(f.options.directory, 'state.json');
    const handle = f.open(f.owner);
    const empty = readFileSync(path);
    let editor;
    try {
      if (populated) {
        editor = await editorService(f.origin, grant(f, handle, f.scope, true));
        await editor.resume();
        await applyChange({ ...f.origin, editor }, structuredClone(change));
        assert.deepEqual((await handle.snapshot()).edits, [{ status: 'pending', delivery }]);
      }
    } finally {
      try { await editor?.stop(); } finally { handle.close(); }
    }
    // Reload the device module with empty private registries, keeping the same roots and keys.
    const cold = await import('../modules/sync/local-device.mjs?owner-boundary=' + populated);
    const committed = readFileSync(path);
    const correct = reordered({ ...f.owner, active: () => true, editorScope: reordered(f.scope) });
    const wrong = [freeze({ ...correct, scopeId: 'enrollment-02' }),
      freeze({ ...f.legacy, scopeId: correct.scopeId }),
      ...[split, { user: 'other' }, { session: 'b' }, { task: 'd' }, { attempt: 2 },
        { originStoreId: f.second.storeId }].map(patch =>
        freeze({ ...correct, editorScope: freeze({ ...f.scope, ...patch }) }))];
    // Even a grant matching the substituted owner must never get a new pair.
    for (const owner of wrong) rejectDevice(f, owner, false, f.options, cold);
    if (populated) {
      assert.ok(!committed.equals(empty));
      writeFileSync(path, empty);
      for (const owner of wrong) rejectDevice(f, owner, false, f.options, cold);
    }
    assert.equal(cold.restoreManagedLocalDevice({ ...f.options }, correct), true);
    const fresh = cold.openManagedLocalDevice({ ...f.options }, correct);
    try {
      assert.equal(cold.matchesManagedEditor(fresh.snapshot, f.scope, fresh.enqueue), true);
    } finally { fresh.close(); }
    assert.deepEqual(readFileSync(path), committed);
    const reopened = f.open(correct, false);
    let resumed;
    try {
      const origin = openDataStore(f.origin.root, { existing: true });
      const rows = populated ? [{ status: 'pending', delivery }] : [];
      assert.deepEqual((await reopened.snapshot()).edits, rows);
      await refused(t, f, reopened, freeze({ ...f.scope, user: 'other' }), 'server', true);
      resumed = await editorService(origin, grant(f, reopened, freeze({ ...f.scope }), false));
      await resumed.resume();
      resumed.check();
      assert.deepEqual((await reopened.snapshot()).edits, rows);
      assert.equal(origin.store.editorIntents().length, rows.length);
      assert.deepEqual(readFileSync(path), committed);
    } finally {
      try { await resumed?.stop(); } finally { reopened.close(); }
    }
  });
}

for (const state of ['closed', 'revoked']) {
  test(state + ' attested pair cannot start either editor', async t => {
    const f = fixture(t);
    const handle = f.open(f.owner);
    if (state === 'closed') handle.close();
    else f.active = false;
    try {
      await refused(t, f, handle, f.scope, 'editor', false);
      await refused(t, f, handle, f.scope, 'server', true);
    } finally { if (state !== 'closed') handle.close(); }
  });
}
