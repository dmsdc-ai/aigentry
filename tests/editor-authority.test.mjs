import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { startServer } from '../apps/server/main.mjs';
import { applyChange, openDataStore } from '../apps/server/store-api.mjs';
import { matchesOfflineLease, openLocalDevice } from '../modules/sync/local-device.mjs';

const profile = { deviceId: 'phone', source: 'current', serverId: 'linux',
  storeId: 'journal', generation: 1 };
const task = { changeId: 'save-one', source: 'current', kind: 'task', id: 'item-one',
  base: 0, body: { title: 'One', project: 'demo', status: 'todo', priority: 'mid', note: '' } };
const competing = { ...task, changeId: 'other', body: { ...task.body, title: 'Other' } };

function initialize(directory, pins) {
  mkdirSync(directory, { mode: 0o700 });
  const { dev, ino } = statSync(directory, { bigint: true });
  const config = { ...pins, directory, directoryId: String(dev) + ':' + String(ino),
    privateKey: generateKeyPairSync('ed25519').privateKey,
    serverKey: generateKeyPairSync('ed25519').publicKey };
  openLocalDevice({ ...config, initialize: true }).close();
  return config;
}

async function persisted(config) {
  const device = openLocalDevice(config);
  try {
    const doc = await device.snapshot();
    assert.equal(doc.deviceId, profile.deviceId);
    assert.equal(doc.source, profile.source);
    assert.equal(doc.since, 0);
    assert.equal(doc.blocked, false);
    assert.deepEqual(await device.changes(), []);
    return doc.edits;
  } finally { device.close(); }
}

function scenario(name, mode) {
  test(name, async t => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'editor-authority-'));
    t.after(() => rmSync(root, { recursive: true }));
    const data = join(root, 'data');
    const origin = openDataStore(data);
    const scope = Object.freeze({ ...profile, originStoreId: origin.storeId,
      user: 'synthetic', task: '1368', session: 'fake015', attempt: 1,
      purpose: 'offline-pending-only' });
    const change = mode === 'slug' ? { ...task, id: 'task-one' } : task;
    const delivery = { device: profile.deviceId, ...change };
    const primary = initialize(join(root, 'primary'), profile);
    const foreign = initialize(join(root, 'foreign'), { ...profile, storeId: 'archive' });
    assert.notEqual(primary.directoryId, foreign.directoryId);
    assert.deepEqual(await persisted(primary), []);
    assert.deepEqual(await persisted(foreign), []);

    const reader = openLocalDevice(primary);
    const other = openLocalDevice(foreign);
    const writer = mode === 'split' ? other : reader;
    const stateFile = join(primary.directory, 'state.json');
    const initial = readFileSync(stateFile);
    let active = true, approvals = 0, intervention;
    const races = ['revoke', 'conflict'].includes(mode);
    const editorIntent = Object.freeze({
      scope,
      device: Object.freeze({ snapshot: reader.snapshot, enqueue: writer.enqueue }),
      authorize(actual, row) {
        if (!active || !isDeepStrictEqual(actual, scope) || !isDeepStrictEqual(row, delivery)) return false;
        if (++approvals === 2 && races) {
          // Replay calls enqueue in this turn. Its storage tail runs after this microtask.
          // Capture errors here because replay intentionally swallows handoff failures.
          intervention = Promise.resolve().then(() => {
            if (mode === 'revoke') active = false;
            else {
              // A second public store handle bypasses the single server's serial tail.
              const result = applyChange(origin, competing);
              assert.equal(result.conflict, true);
              assert.equal(result.receipt.durable, true);
              assert.equal(result.receipt.slot, 2);
            }
            assert.deepEqual(readFileSync(stateFile), initial, 'intervention missed publication window');
          }).catch(error => error);
        }
        return true;
      },
    });

    let server;
    try {
      assert.equal(matchesOfflineLease(reader.snapshot, scope), true);
      assert.equal(matchesOfflineLease(other.snapshot, scope), false);
      assert.equal(matchesOfflineLease(other.snapshot, { ...scope, storeId: 'archive' }), true);
      server = await startServer({ data, port: 0, editorIntent });
      const { address, port } = server.address();
      assert.equal(address, '127.0.0.1');
      const url = 'http://127.0.0.1:' + port;
      async function api(input) {
        const response = await fetch(url + (input ? '/api/change' : '/api/state'), {
          redirect: 'error', signal: AbortSignal.timeout(30000),
          ...(input && { method: 'POST', body: JSON.stringify(input),
            headers: { Origin: url, 'X-Aigentry': '1', 'Content-Type': 'application/json' } }),
        });
        assert.equal(response.status, 200);
        return response.json();
      }
      assert.equal((await api()).storeId, origin.storeId);
      const { receipt, conflict } = await api(change);
      assert.equal(conflict, false);
      assert.match(receipt.digest, /^[a-f0-9]{64}$/);
      const { changeId, source, kind, id, base, body } = change;
      assert.deepEqual(receipt, { changeId, source, kind, id, base, slot: 1, status: 'applied',
        revision: 1, head: 0, digest: receipt.digest, durable: true, duplicate: false });
      if (races) {
        assert.ok(intervention, 'second approval missing, race unmeasured');
        const error = await intervention;
        if (error) throw error;
        assert.equal(active, mode !== 'revoke');
      }
      if (mode === 'duplicate') {
        assert.deepEqual((await api(change)).receipt, { ...receipt, duplicate: true });
      }
      const state = await api();
      assert.equal(state.slots, mode === 'conflict' ? 2 : 1);
      assert.deepEqual(state.records, [{ source, kind, id, body, revision: 1 }]);
      assert.deepEqual(state.conflicts, mode === 'conflict' ? [{ ...competing, slot: 2, head: 1 }] : []);
    } finally {
      try {
        if (server) await new Promise((resolve, reject) =>
          server.close(error => error ? reject(error) : resolve()));
      } finally {
        other.close();
        reader.close();
      }
    }
    const queues = { primary: await persisted(primary), foreign: await persisted(foreign) };
    t.diagnostic(`approvals=${approvals} primary=${queues.primary.length} foreign=${queues.foreign.length}`);
    const allowed = ['save', 'duplicate', 'slug'].includes(mode);
    assert.deepEqual(queues, { primary: allowed ? [{ status: 'pending', delivery }] : [], foreign: [] },
      name + ' — unexpected durable queue contents after reopen');
    if (allowed) assert.ok(approvals >= 2);
  });
}

scenario('eligible reader cannot authorize another directory and store writer', 'split');
scenario('revocation before asynchronous publication leaves both queues empty', 'revoke');
scenario('second store writer opens a durable conflict before publication', 'conflict');
scenario('approved local save reaches the matching lease once', 'save');
scenario('identical browser retry preserves one pending delivery', 'duplicate');
scenario('approved task-one slug reaches the matching lease', 'slug');
