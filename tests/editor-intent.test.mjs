import assert from 'node:assert/strict';
import crypto, { generateKeyPairSync } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { Session } from 'node:inspector';
import { readFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isDeepStrictEqual as equal, promisify } from 'node:util';
import * as service from '../apps/server/main.mjs';
import { openDataStore } from '../apps/server/store-api.mjs';
import { openLocalDevice } from '../modules/sync/local-device.mjs';

const absent = !Object.hasOwn(service, 'EDITOR_INTENT_VERSION');
if (!absent) assert.equal(service.EDITOR_INTENT_VERSION, 1, 'unsupported editor intent version');
const profile = { deviceId: 'phone', source: 'current', serverId: 'linux',
  storeId: 'journal', generation: 1 };
const task = { changeId: 'save-task', source: 'current', kind: 'task', id: 'item-one',
  base: 0, body: { title: 'One', project: 'demo', status: 'todo', priority: 'mid', note: '' } };
const note = { changeId: 'save-note', source: 'current', kind: 'note', id: 'item-two',
  base: 0, body: { title: 'Two', project: 'demo', body: 'Text', tags: '' } };
const delivery = change => ({ device: profile.deviceId, ...change });

// The outer safe() wrapper shares its source with snapshot and changes.
// Count the unique enqueue body, including exits before validation or signing.
const deviceURL = new URL('../modules/sync/local-device.mjs', import.meta.url);
const source = readFileSync(deviceURL, 'utf8');
const prefix = 'const enqueue = safe(';
const anchor = prefix + '(edit, guard) => {';
const start = source.indexOf(anchor) + prefix.length;
const closing = /^    }(?=\);$)/m.exec(source.slice(start));
const end = closing && start + closing.index + closing[0].length;

async function countEntries(device, run) {
  assert.ok(source.includes(anchor) && source.indexOf(anchor) === source.lastIndexOf(anchor));
  assert.ok(end > start, 'missing enqueue closing brace');
  const session = new Session();
  const post = promisify(session.post.bind(session));
  try {
    session.connect();
    await post('Profiler.enable');
    try {
      await post('Profiler.startPreciseCoverage', { callCount: true, detailed: false });
      try {
        const result = await run();
        // After server shutdown, calibrate on the same lease.
        // V8 can omit uncalled functions. One known entry makes a missing
        // range an error even on denial. A null guard fails before client access.
        await assert.rejects(device.enqueue(delivery(task), null), /Local device unavailable/);
        const { result: scripts } = await post('Profiler.takePreciseCoverage');
        const matches = scripts.filter(script => script.url === deviceURL.href);
        assert.equal(matches.length, 1, 'expected one local-device script');
        const entries = matches[0].functions.filter(({ ranges: [range] }) =>
          range.startOffset === start && range.endOffset === end);
        assert.equal(entries.length, 1, 'missing or ambiguous enqueue coverage');
        const { count } = entries[0].ranges[0];
        assert.ok(Number.isSafeInteger(count) && count >= 1, 'missing calibration entry');
        return { ...result, entries: count - 1 };
      } finally { await post('Profiler.stopPreciseCoverage'); }
    } finally { await post('Profiler.disable'); }
  } finally { session.disconnect(); }
}

function scenario(name, run) {
  test(name, { skip: absent && 'editor intent unavailable on baseline' }, async t => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'editor-intent-'));
    t.after(() => rmSync(root, { recursive: true }));
    const data = join(root, 'data');
    const directory = join(root, 'device');
    mkdirSync(directory, { mode: 0o700 });
    const { dev, ino } = statSync(directory, { bigint: true });
    const config = { ...profile, directory, directoryId: String(dev) + ':' + String(ino),
      privateKey: generateKeyPairSync('ed25519').privateKey,
      serverKey: generateKeyPairSync('ed25519').publicKey };
    openLocalDevice({ ...config, initialize: true }).close();
    const { storeId: originStoreId, store } = openDataStore(data);
    const scope = Object.freeze({ ...profile, originStoreId, user: 'synthetic', task: '1368',
      session: 'fake022', attempt: 1, purpose: 'offline-pending-only' });

    // Use the original lease pair. Observe the proposed snapshot at signing,
    // before temp-file creation, so a refused write leaves this lease usable.
    async function boot(options, exercise) {
      const device = openLocalDevice(config);
      try {
        const result = await countEntries(device, () => serve(device, options, exercise));
        assert.equal(result.entries, result.attempts.length + (options.aborted ?? 0),
          'unexpected enqueue entry before signing');
        return result;
      } finally { device.close(); }
    }

    async function serve(device, { allow = [], patch = {}, decide = () => true, offline = false,
      disabled = false, missing = false, mayRefuse = false }, exercise = async () => {}) {
      const binding = Object.freeze({ ...scope, ...patch });
      const calls = [], attempts = [];
      let active = true;
      const options = { data, port: 0 };
      if (!disabled) options.editorIntent = Object.freeze({
        scope: binding,
        ...(!missing && { authorize(actual, row) {
          if (!active || !equal(actual, binding) || !allow.some(x => equal(delivery(x), row))) return false;
          calls.push(structuredClone(row));
          return decide(calls.length);
        } }),
        device: Object.freeze({ snapshot: device.snapshot, enqueue: device.enqueue }),
      });
      const original = crypto.sign;
      const signing = t.mock.method(crypto, 'sign', function (algorithm, bytes, key, ...rest) {
        if (key === config.privateKey && bytes.toString().startsWith('local-device.v1\0')) {
          const proposed = JSON.parse(bytes.toString().split('\0').at(-1));
          attempts.push(proposed.doc.edits.at(-1).delivery);
          if (!active || offline) throw new Error('handoff unavailable');
        }
        return original.call(this, algorithm, bytes, key, ...rest);
      });
      try {
        syncBuiltinESMExports();
        let server;
        try { server = await service.startServer(options); }
        catch (error) {
          if (!mayRefuse) throw error;
          return { calls, attempts, refusal: error };
        }
        try {
          const { address, port } = server.address();
          assert.equal(address, '127.0.0.1');
          const origin = 'http://127.0.0.1:' + port;
          async function api(change, status = 200) {
            const response = await fetch(origin + (change ? '/api/change' : '/api/state'), {
              redirect: 'error', signal: AbortSignal.timeout(30000),
              ...(change && { method: 'POST', body: JSON.stringify(change),
                headers: { Origin: origin, 'X-Aigentry': '1', 'Content-Type': 'application/json' } }),
            });
            const value = await response.json();
            assert.equal(response.status, status);
            return value;
          }
          assert.equal((await api()).storeId, originStoreId);
          await exercise(api, attempts);
        } finally {
          await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
        }
      } finally {
        active = false;
        signing.mock.restore();
        syncBuiltinESMExports();
      }
      return { calls, attempts };
    }

    async function pending(...changes) {
      const reader = openLocalDevice(config);
      try {
        const doc = await reader.snapshot();
        assert.equal(doc.deviceId, profile.deviceId);
        assert.equal(doc.source, profile.source);
        assert.equal(doc.since, 0);
        assert.equal(doc.blocked, false);
        assert.deepEqual(await reader.changes(), []);
        assert.deepEqual(doc.edits, changes.map(change => ({ status: 'pending', delivery: delivery(change) })));
      } finally { reader.close(); }
    }
    await pending();
    await run({ boot, pending, store, scope });
  });
}

async function save(api, change, slot) {
  const { receipt, conflict } = await api(change);
  const { changeId, source, kind, id, base } = change;
  assert.equal(conflict, false);
  assert.match(receipt.digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(receipt, { changeId, source, kind, id, base, slot, status: 'applied',
    revision: base + 1, head: base, digest: receipt.digest, durable: true, duplicate: false });
  return receipt;
}

async function local(api, ...changes) {
  const state = await api();
  assert.equal(state.slots, changes.length);
  assert.deepEqual(state.conflicts, []);
  assert.equal(state.records.length, changes.length);
  for (const { source, kind, id, body } of changes) {
    assert.deepEqual(state.records.filter(row => row.id === id), [{ source, kind, id, body, revision: 1 }]);
  }
}

scenario('fresh task and note survive restart and identical browser retries', async ({ boot, pending }) => {
  const allow = [task, note];
  const receipts = [];
  const { calls } = await boot({ allow }, async api => {
    for (const change of allow) receipts.push(await save(api, change, receipts.length + 1));
    await local(api, ...allow);
  });
  for (const change of allow) assert.ok(calls.filter(row => equal(row, delivery(change))).length >= 2);
  await pending(...allow);
  await boot({ allow }, async api => {
    await local(api, ...allow);
    for (const [i, change] of allow.entries()) {
      assert.deepEqual((await api(change)).receipt, { ...receipts[i], duplicate: true });
    }
    await api({ ...task, body: { ...task.body, title: 'Different' } }, 409);
    await local(api, ...allow);
  });
  await pending(...allow);
});

scenario('disabled and denied saves stay local even after later approval', async ({ boot, pending }) => {
  await boot({ disabled: true }, api => save(api, task, 1));
  const denied = await boot({ allow: [note], decide: () => false }, async api => {
    await save(api, note, 2);
    await local(api, task, note);
  });
  assert.deepEqual(denied.attempts, []);
  await pending();
  const retry = await boot({ allow: [task, note] }, async api => {
    for (const change of [task, note]) assert.equal((await api(change)).receipt.duplicate, true);
    await local(api, task, note);
  });
  assert.deepEqual(retry.attempts, []);
  await pending();
});

scenario('web input cannot grant permission or export out-of-scope records', async ({ boot, pending, scope }) => {
  const other = { ...task, source: 'legacy' };
  const privateNote = { ...note, body: { ...note.body, secret: 'synthetic-canary' } };
  const { attempts } = await boot({ allow: [task, note] }, async api => {
    for (const extra of [{ editorIntent: { scope, approved: true } }, { device: 'phone' }, { scope }]) {
      await api({ ...task, ...extra }, 400);
    }
    await local(api);
    await save(api, other, 1);
    await save(api, privateNote, 2);
    await local(api, other, privateNote);
  });
  assert.deepEqual(attempts, []);
  await pending();
});

scenario('a local conflict cannot enroll an otherwise approved base-zero request', async ({ boot, pending }) => {
  const first = { ...task, changeId: 'local-first' };
  await boot({ disabled: true }, api => save(api, first, 1));
  const { attempts } = await boot({ allow: [task] }, async api => {
    const result = await api(task);
    assert.equal(result.conflict, true);
    assert.equal(result.receipt.status, 'conflict');
    assert.equal((await api()).conflicts.length, 1);
  });
  assert.deepEqual(attempts, []);
  await pending();
});

for (const [reason, decide] of [
  ['revoked before enqueue', n => n === 1],
  ['truthy non-boolean', () => 1],
  ['asynchronous answer', () => Promise.resolve(true)],
  ['authorization error', () => { throw new Error('permission unavailable'); }],
]) {
  scenario(reason + ' prevents handoff', async ({ boot, pending }) => {
    const result = await boot({ allow: [task], decide }, api => save(api, task, 1));
    assert.equal(result.entries, 0);
    assert.ok(result.calls.length >= (reason.startsWith('revoked') ? 2 : 1));
    assert.deepEqual(result.attempts, []);
    await pending();
  });
}

scenario('revocation during the serialized read aborts one real enqueue before signing',
  async ({ boot, pending }) => {
    let permitted = true;
    const result = await boot({ allow: [task], aborted: 1, decide(n) {
      // Replay enters enqueue synchronously. Revoke across the awaited read
      // before the append guard checks permission a third time.
      if (n === 2) queueMicrotask(() => queueMicrotask(() => { permitted = false; }));
      return permitted;
    } }, api => save(api, task, 1));
    assert.equal(permitted, false);
    assert.equal(result.calls.length, 3);
    assert.equal(result.entries, 1);
    assert.deepEqual(result.attempts, []);
    await pending();
  });

for (const [name, options] of [
  ['absent authorizer', { missing: true }],
  ['foreign origin', { patch: { originStoreId: '0'.repeat(32) } }],
  ['wrong device', { patch: { deviceId: 'tablet' } }],
  ['wrong source', { patch: { source: 'legacy' } }],
]) {
  scenario(name + ' fails closed at startup or save', async ({ boot, pending }) => {
    const result = await boot({ ...options, mayRefuse: true, allow: [task] }, api => save(api, task, 1));
    assert.deepEqual(result.attempts, []);
    await pending();
  });
}

scenario('failed enqueue survives compaction, denied retry and restart with its original body',
  async ({ boot, pending, store }) => {
    const allow = [task];
    const newer = { ...task, base: 1, changeId: 'local-update', body: { ...task.body, title: 'Later' } };
    let original;
    const failure = await boot({ allow, offline: true }, async api => {
      original = await save(api, task, 1);
      await save(api, newer, 2);
      await save(api, note, 3);
    });
    assert.ok(failure.attempts.length > 0);
    for (const row of failure.attempts) assert.deepEqual(row, delivery(task));
    await pending();
    assert.equal(store.compact().checkpoint, 2);
    const denied = await boot({ allow, decide: () => false }, async api => {
      assert.deepEqual((await api(task)).receipt, { ...original, duplicate: true });
    });
    assert.deepEqual(denied.attempts, []);
    await pending();
    const resumed = await boot({ allow }, async api => {
      const state = await api();
      assert.equal(state.slots, 3);
      assert.equal(state.records.length, 2);
      assert.deepEqual(state.records.find(r => r.id === task.id),
        { source: task.source, kind: task.kind, id: task.id, revision: 2, body: newer.body });
      assert.deepEqual(state.records.find(r => r.id === note.id).body, note.body);
    });
    assert.ok(resumed.calls.length > 0);
    await pending(task);
    await boot({ allow });
    await pending(task);
  });

scenario('unresolved work cannot cross a grant boundary on restart', async ({ boot, pending }) => {
  const allow = [task];
  const failed = await boot({ allow, offline: true }, api => save(api, task, 1));
  assert.ok(failed.attempts.length);
  await pending();
  for (const patch of [{ user: 'different' }, { session: 'other' }, { attempt: 2 },
    { task: '1369' }, { purpose: 'other' }, { generation: 2 }, { serverId: 'other' },
    { storeId: 'other' }]) {
    const result = await boot({ allow, patch, mayRefuse: true }, api => local(api, task));
    assert.deepEqual(result.attempts, [], Object.keys(patch)[0]);
    await pending();
  }
  await boot({ allow }, api => local(api, task));
  await pending(task);
});

const competing = { ...task, changeId: 'second', body: { ...task.body, title: 'Other' } };

async function checkOpenConflict(api, other) {
  const state = await api();
  const expected = other ? [task, other] : [task];
  assert.equal(state.slots, expected.length + 1);
  assert.deepEqual(state.conflicts, [{ ...competing, slot: 2, head: 1 }]);
  assert.equal(state.records.length, expected.length);
  for (const { source, kind, id, body } of expected) {
    assert.deepEqual(state.records.find(row => row.id === id), { source, kind, id, body, revision: 1 });
  }
}

async function openConflict(api) {
  const original = await save(api, task, 1);
  const result = await api(competing);
  assert.equal(result.conflict, true);
  assert.equal(result.receipt.status, 'conflict');
  assert.equal(result.receipt.slot, 2);
  assert.equal(result.receipt.durable, true);
  await checkOpenConflict(api);
  return original;
}

scenario('restart skips an approved creation with a later open conflict', async ({ boot, pending }) => {
  const allow = [task];
  const failed = await boot({ allow, offline: true }, openConflict);
  assert.deepEqual(failed.attempts, [delivery(task)]);
  await pending();
  const resumed = await boot({ allow }, api => checkOpenConflict(api));
  assert.deepEqual(resumed.attempts, []);
  await pending();
});

scenario('duplicate retry during an open conflict makes no second handoff attempt',
  async ({ boot, pending }) => {
    // Keep the lease live across the retry to isolate it from startup replay.
    const failed = await boot({ allow: [task], offline: true }, async (api, attempts) => {
      const original = await openConflict(api);
      assert.deepEqual(attempts, [delivery(task)]);
      assert.deepEqual((await api(task)).receipt, { ...original, duplicate: true });
      await checkOpenConflict(api);
    });
    assert.deepEqual(failed.attempts, [delivery(task)]);
    await pending();
    await boot({ disabled: true }, api => checkOpenConflict(api));
  });

scenario('an open conflict leaves another task eligible for replay on the same lease',
  async ({ boot, pending }) => {
    const other = { ...task, id: 'item-three', changeId: 'save-three',
      body: { ...task.body, title: 'Three' } };
    const allow = [task, other];
    const failed = await boot({ allow, offline: true }, async api => {
      await openConflict(api);
      await save(api, other, 3);
      await checkOpenConflict(api, other);
    });
    assert.deepEqual(failed.attempts, allow.map(delivery));
    await pending();
    const resumed = await boot({ allow }, api => checkOpenConflict(api, other));
    assert.deepEqual(resumed.attempts, [delivery(other)]);
    await pending(other);
  });

for (const patch of [{ serverId: 'alternate' }, { storeId: 'archive' }, { generation: 2 }]) {
  const [field] = Object.keys(patch);
  scenario('fresh approval with mismatched ' + field + ' cannot enqueue', async ({ boot, pending }) => {
    const allow = [task];
    let original;
    const result = await boot({ allow, patch, mayRefuse: true }, async api => {
      await local(api);
      original = await save(api, task, 1);
      assert.deepEqual((await api(task)).receipt, { ...original, duplicate: true });
      await local(api, task);
    });
    assert.deepEqual(result.attempts, []);
    await pending();
    if (!original) {
      // Only an explicit grant or destination refusal can replace the save assertions.
      assert.ok(result.refusal instanceof Error);
      const reason = String(result.refusal.code ?? '') + ' ' + result.refusal.message;
      assert.match(reason, /mismatch|invalid|refus|denied|reject|unverified|does not match|incompatible/i);
      assert.match(reason,
        /editor.?intent|scope|grant|lease|destination|generation|serverId|storeId|binding|pin mismatch/i);
      assert.deepEqual(result.calls, []);
      await boot({ disabled: true }, api => local(api));
      const valid = await boot({ allow }, api => save(api, task, 1));
      assert.deepEqual(valid.attempts, [delivery(task)]);
      await pending(task);
      return;
    }
    const retry = await boot({ allow }, async api => {
      await local(api, task);
      assert.deepEqual((await api(task)).receipt, { ...original, duplicate: true });
      await local(api, task);
    });
    assert.deepEqual(retry.attempts, []);
    await pending();
  });
}

scenario('matching destination and generation deliver a fresh approval exactly once',
  async ({ boot, pending }) => {
    const allow = [task];
    const first = await boot({ allow }, async api => {
      await local(api);
      await save(api, task, 1);
      await local(api, task);
    });
    assert.equal(first.entries, 1);
    assert.deepEqual(first.attempts, [delivery(task)]);
    await pending(task);
    const resumed = await boot({ allow }, api => local(api, task));
    assert.deepEqual(resumed.attempts, []);
    await pending(task);
  });
