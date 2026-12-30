import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeviceSync } from '../apps/server/device-sync.mjs';
import { createDeviceClient } from '../modules/sync/device-client.mjs';
import { createJournaledCoordinator, openJournal } from '../modules/sync/journal.mjs';
import { __internals } from '../modules/sync/replica.mjs';

const { canonical, proofPayload } = __internals;
const edit = { kind: 'note', id: 1, base: 0, changeId: 'first', body: { title: 'one' } };

function temporary(t, close) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'sync-guard-'));
  t.after(() => {
    try { close?.(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  return root;
}

function device(deviceId = 'alpha') {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const entry = { deviceId, source: 'current', publicKey: publicKey.export({ type: 'spki', format: 'pem' }) };
  const signature = bytes => sign(null, bytes, privateKey).toString('base64');
  function push(fields = {}) {
    const delivery = { device: deviceId, source: entry.source, ...edit, ...fields };
    delivery.proof = signature(Buffer.from(canonical(proofPayload(delivery))));
    return { op: 'push', delivery };
  }
  return { entry, signature, push };
}

function position(dir) {
  const journal = openJournal(dir);
  journal.read();
  return { slots: journal.store.snapshot().slots, head: journal.head(), seq: journal.seq() };
}

for (const restart of [false, true]) {
  test('identical push preserves receipt and writes no slot ' + (restart ? 'after restart' : 'in session'), async t => {
    let active;
    const root = temporary(t, () => active?.close?.());
    const dir = join(root, 'device-sync');
    const a = device();
    const config = { devices: [a.entry] };
    const send = createDeviceSync(root, config);
    active = send;
    const original = await send(a.push());
    assert.equal(original.status, 'committed');
    const receipt = openJournal(dir).receipt(original.ack.commit);
    assert.equal(receipt?.durable, true);
    const later = await send(a.push({ base: 1, changeId: 'later', body: { title: 'two' } }));
    assert.equal(later.revision, 2);
    if (restart) {
      send.close?.();
      active = createDeviceSync(root, config);
    }
    const retry = active;
    const before = position(dir);
    const replay = await retry(a.push());
    assert.equal(replay.status, original.status);
    assert.equal(replay.revision, original.revision);
    assert.deepEqual(openJournal(dir).receipt(original.ack.commit), receipt);
    assert.deepEqual({ ...position(dir), ack: replay.ack }, { ...before, ack: original.ack });
  });
}

test('duplicate pending push after offline restart consumes no slot', t => {
  const dir = temporary(t);
  const a = device();
  const identities = [{ ...a.entry, verify: (payload, proof) =>
    a.signature(Buffer.from(canonical(payload))) === proof }];
  const boot = () => createJournaledCoordinator({ dir, identities }).coordinator;
  const first = boot();
  first.goOffline();
  assert.equal(first.push(a.push().delivery).status, 'queued');
  const next = boot();
  assert.equal(next.isOnline(), false);
  const before = position(dir);
  const duplicate = next.push(a.push().delivery);
  assert.equal(duplicate.status, 'queued');
  assert.equal(duplicate.ack, null);
  assert.deepEqual(position(dir), before);
  assert.equal(next.reconnect().flushed.length, 1);
});

test('first durable admission of an initially revoked device remains denied', t => {
  const root = temporary(t);
  const a = device();
  createDeviceSync(root, { devices: [{ ...a.entry, revoked: true }] }).close?.();
  const dir = join(root, 'device-sync');
  const status = path => Object.values(openJournal(path).read().devices)
    .find(row => row.deviceId === a.entry.deviceId)?.status;
  assert.equal(status(dir), 'revoked');
  // Reopen only the first durable slot, simulating interruption during startup.
  const interrupted = temporary(t);
  mkdirSync(join(interrupted, 'change-1'), { mode: 0o700 });
  const bytes = readFileSync(join(dir, 'change-1', 'entry'));
  writeFileSync(join(interrupted, 'change-1', 'entry'), bytes, { mode: 0o600 });
  assert.match(status(interrupted), /^(revoked|revoking)$/);
});

test('a rejected edit allows independent pull and durable cursor progress', async t => {
  let send;
  const root = temporary(t, () => send?.close?.());
  const a = device(), b = device('beta');
  send = createDeviceSync(root, { devices: [a.entry, b.entry] });
  const remote = await send(b.push({ changeId: 'remote' }));
  assert.equal(remote.status, 'committed');
  const payload = __internals.pullPayload(a.entry.deviceId, 0);
  const proof = a.signature(Buffer.from(canonical(payload)));
  const available = await send({ op: 'pull', query: { device: a.entry.deviceId, since: 0, proof } });
  assert.deepEqual(available.changes.map(side => side.changeId), ['remote']);
  let saved = null;
  const consumed = [];
  const client = createDeviceClient({
    deviceId: a.entry.deviceId, source: a.entry.source, sign: a.signature,
    state: { read: () => saved, write: doc => { saved = structuredClone(doc); } },
    transport: request => request.op === 'push'
      ? { status: 'rejected', reason: 'invalid-body', ack: null } : send(request),
    consume: side => { consumed.push(side.changeId); },
  });
  assert.equal(await client.enqueue({ ...edit, id: 2 }), 'pending');
  await client.reconnect();
  await client.reconnect();
  assert.deepEqual(saved.edits[0].delivery.body, edit.body);
  assert.ok(!['committed', 'unchanged', 'conflict'].includes(saved.edits[0].status));
  assert.deepEqual(consumed, ['remote']);
  assert.equal(saved.since, remote.ack.seq);
});

test('configuration refuses a shared key across distinct device IDs', t => {
  const root = temporary(t);
  const { entry } = device();
  assert.throws(() => createDeviceSync(root, { devices: [entry, { ...entry, deviceId: 'beta' }] }),
    /device sync initialization refused/);
});

test('restart refuses implicit key replacement for an approved ID', t => {
  const root = temporary(t);
  const { entry } = device();
  createDeviceSync(root, { devices: [entry] }).close?.();
  let reopened;
  assert.doesNotThrow(() => { reopened = createDeviceSync(root, { devices: [entry] }); });
  reopened.close?.();
  const replacement = device(entry.deviceId).entry;
  assert.notEqual(replacement.publicKey, entry.publicKey);
  assert.throws(() => createDeviceSync(root, { devices: [replacement] }),
    /device sync initialization refused/);
});
