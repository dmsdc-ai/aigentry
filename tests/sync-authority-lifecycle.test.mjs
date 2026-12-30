import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeviceSync } from '../apps/server/device-sync.mjs';
import { __internals } from '../modules/sync/replica.mjs';

function device(deviceId) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const entry = { deviceId, source: 'current', publicKey: publicKey.export({ type: 'spki', format: 'pem' }) };
  const proof = payload => sign(null, Buffer.from(__internals.canonical(payload)), privateKey).toString('base64');
  return {
    entry,
    push(changeId, base = 0) {
      const delivery = { device: deviceId, source: entry.source, kind: 'note', id: 1, base, changeId,
        body: { title: changeId } };
      delivery.proof = proof(__internals.proofPayload(delivery));
      return { op: 'push', delivery };
    },
    pull() {
      const query = { device: deviceId, since: 0, proof: proof(__internals.pullPayload(deviceId, 0)) };
      return { op: 'pull', query };
    },
  };
}

// Compare paths and bytes without opening another journal or creating missing state.
function tree(root) {
  return readdirSync(root, { withFileTypes: true }).map(item => {
    const path = join(root, item.name);
    assert.ok(item.isDirectory() || item.isFile());
    return [item.name, item.isDirectory() ? tree(path) : readFileSync(path)];
  }).sort(([a], [b]) => a.localeCompare(b));
}

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sync-authority-')));
  const active = new Set();
  t.after(async () => {
    try {
      for (const send of active) await send.close?.();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  async function open(...devices) {
    const send = await createDeviceSync(root, { devices });
    active.add(send);
    return send;
  }
  async function close(send) {
    assert.equal(typeof send.close, 'function');
    await send.close();
    active.delete(send);
  }
  return { root, open, close };
}

test('same canonical root rejects a second owner and preserves the live writer', async t => {
  const { open, close } = fixture(t);
  const a = device('alpha');
  const owner = await open(a.entry);
  assert.equal((await owner(a.push('first'))).status, 'committed');
  await assert.rejects(open(a.entry));
  await assert.rejects(open({ ...a.entry, revoked: true }));
  assert.equal((await owner(a.push('second', 1))).revision, 2);
  assert.deepEqual((await owner(a.pull())).changes.map(row => row.changeId), ['second']);
  await close(owner);
});

test('close permits restart and fences retained callbacks and late close', async t => {
  const { open, close } = fixture(t);
  const a = device('alpha');
  const first = await open(a.entry);
  assert.equal((await first(a.push('original'))).status, 'committed');
  await close(first);
  const next = await open(a.entry);
  await assert.rejects(async () => first(a.pull()));
  await assert.rejects(async () => first(a.push('stale', 1)));
  await first.close();
  await assert.rejects(open(a.entry));
  assert.deepEqual((await next(a.pull())).changes.map(row => row.changeId), ['original']);
  assert.equal((await next(a.push('successor', 1))).revision, 2);
  await close(next);
  const restarted = await open(a.entry);
  assert.deepEqual((await restarted(a.pull())).changes.map(row => row.changeId), ['successor']);
  await close(restarted);
});

test('shared credentials fail before creating any journal state', async t => {
  const { root, open, close } = fixture(t);
  const a = device('alpha');
  await assert.rejects(open(a.entry, { ...a.entry, deviceId: 'beta' }));
  assert.deepEqual(tree(root), []);
  await close(await open(a.entry));
});

test('invalid later binding cannot durably revoke an earlier device', async t => {
  const { root, open, close } = fixture(t);
  const a = device('alpha'), b = device('beta');
  const seed = await open(a.entry, b.entry);
  assert.equal((await seed(a.push('saved'))).status, 'committed');
  // Let the baseline without close reach the binding check. Restart requires close above.
  if (seed.close) await close(seed);
  const before = tree(root);
  await assert.rejects(open({ ...a.entry, revoked: true }, device('beta').entry));
  assert.deepEqual(tree(root), before);
  const recovered = await open(a.entry, b.entry);
  assert.equal((await recovered(a.push('still-approved', 1))).revision, 2);
  assert.deepEqual((await recovered(b.pull())).changes.map(row => row.changeId), ['still-approved']);
  await close(recovered);
});
