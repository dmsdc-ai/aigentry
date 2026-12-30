import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, sign } from 'node:crypto';
import { startServer, parseArgs } from '../apps/server/main.mjs';
import { createJournaledCoordinator } from '../modules/sync/journal.mjs';
import { __internals } from '../modules/sync/replica.mjs';

const { canonical, proofPayload, pullPayload } = __internals;

function fixture(t) {
  const data = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'device-sync-')));
  let server;
  async function stop() {
    if (!server) return;
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
    server = undefined;
  }
  t.after(async () => {
    await stop();
    fs.rmSync(data, { recursive: true, force: true });
  });
  async function start(sync) {
    await stop();
    server = await startServer({ data, port: 0, sync });
  }
  async function send(body, status = 200, path = '/api/sync', headers = {}) {
    const origin = 'http://127.0.0.1:' + server.address().port;
    const response = await fetch(origin + path, {
      method: body ? 'POST' : 'GET',
      headers: { origin, 'x-aigentry': '1', 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, status);
    if (status !== 200) assert.deepEqual(Object.keys(result), ['error']);
    return result;
  }
  return { data, start, send };
}

function device(deviceId, source = 'current') {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const proof = payload => sign(null, Buffer.from(canonical(payload)), privateKey).toString('base64');
  return {
    check: (payload, signature) => proof(payload) === signature,
    entry: { deviceId, source, publicKey: publicKey.export({ type: 'spki', format: 'pem' }) },
    push(fields = {}) {
      const delivery = { device: deviceId, source, kind: 'note', id: 1, changeId: 'offline-1',
        base: 0, body: { title: 'remote-only' }, ...fields };
      delivery.proof = proof(proofPayload(delivery));
      return { op: 'push', delivery };
    },
    pull(since = 0) {
      return { op: 'pull', query: { device: deviceId, since, proof: proof(pullPayload(deviceId, since)) } };
    },
  };
}

test('signed reconnect, source isolation, replay, durable revocation and local API boundary', async t => {
  const { data, start, send } = fixture(t);
  const a = device('offline'), b = device('canonical'), c = device('other', 'legacy');
  const config = { devices: [a.entry, b.entry, c.entry] };
  const file = join(data, 'devices.json');
  const save = () => fs.writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  save();
  await start();
  await send(a.push(), 404);
  assert.equal(fs.existsSync(join(data, 'device-sync')), false);
  await start(parseArgs(['--sync-config', file]).sync);
  await send(undefined, 405);
  await send(a.push(), 403, '/api/sync', { origin: 'null' });
  await send(a.push(), 403, '/api/sync', { 'x-aigentry': '0' });
  await send(a.push(), 415, '/api/sync', { 'content-type': 'text/plain' });
  await send({ op: 'push', delivery: a.push() }, 400);
  await send(device('offline').push(), 403);
  await send(device('unknown').pull(), 403);
  const tampered = a.pull();
  tampered.query.since++;
  await send(tampered, 403);
  assert.equal((await send(a.push({ source: 'legacy' }))).reason, 'source-mismatch');
  assert.deepEqual((await send(b.pull())).changes, []);
  const edit = a.push();
  const result = await send(edit);
  assert.equal(result.status, 'committed');
  assert.ok(result.ack.commit);
  await start(file);
  assert.equal((await send(edit)).replayed, true);
  const pulled = await send(b.pull());
  assert.deepEqual(pulled.changes.map(x => x.body), [edit.delivery.body]);
  assert.deepEqual((await send(b.pull(pulled.cursor))).changes, []);
  assert.deepEqual((await send(c.pull())).changes, []);
  await send(edit.delivery, 400, '/api/change');
  await send(edit.delivery, 400, '/api/resolve');
  assert.doesNotMatch(JSON.stringify(await send(undefined, 200, '/api/state')), /remote-only|BEGIN PUBLIC KEY/);
  a.entry.revoked = true;
  save();
  await start(file);
  assert.equal((await send(edit)).status, 'quarantined');
  assert.deepEqual((await send(a.pull())).changes, []);
  a.entry.revoked = false;
  save();
  await start(file);
  assert.equal((await send(a.pull())).status, 'quarantined');
  assert.equal((await send(b.pull())).changes.length, 1);
  fs.chmodSync(file, 0o644);
  await assert.rejects(start(file), /initialization refused/);
});

test('trusted offline queue drains on production startup after revocation decisions', async t => {
  const { data, start, send } = fixture(t);
  const a = device('a'), b = device('b');
  const dir = join(data, 'device-sync');
  const { coordinator, journal } = createJournaledCoordinator({ dir, identities: [a, b].map(d => ({
    ...d.entry,
    verify: d.check,
  })) });
  coordinator.goOffline();
  await start({ coordinator });
  assert.equal((await send(a.push())).status, 'queued');
  assert.equal((await send(b.push({ id: 2, changeId: 'offline-2' }))).status, 'queued');
  assert.deepEqual(journal.read().pending.map(x => x.spkiSha256),
    [a, b].map(d => __internals.fingerprint(d.entry)));
  a.entry.revoked = true;
  await start({ devices: [a.entry, b.entry] });
  assert.deepEqual((await send(b.pull())).changes.map(x => x.id), [2]);
  const reopened = createJournaledCoordinator({ dir }).coordinator;
  assert.equal(reopened.snapshot().pendingCount, 0);
  assert.deepEqual(reopened.held().map(x => [x.device, x.changeId]), [['a', 'offline-1']]);
});

test('unpinned legacy queue refuses production startup and preserves the pending edit', async t => {
  const { data, start } = fixture(t);
  const legacy = device('legacy');
  const dir = join(data, 'device-sync');
  const { coordinator, journal } = createJournaledCoordinator({ dir, identities: [{
    deviceId: legacy.entry.deviceId, source: legacy.entry.source, verify: legacy.check,
  }] });
  coordinator.goOffline();
  assert.equal(coordinator.apply(legacy.push().delivery).status, 'queued');
  const before = structuredClone(journal.read());
  assert.deepEqual(before.pending.map(x => x.changeId), ['offline-1']);
  assert.equal(before.pending[0].spkiSha256, undefined);

  // Neither omitting the unknown ID nor supplying a key now proves its original binding.
  for (const entry of [device('other').entry, legacy.entry]) {
    await assert.rejects(start({ devices: [entry] }), /device sync initialization refused/);
    assert.deepEqual(createJournaledCoordinator({ dir }).journal.read(), before);
  }
});

test('a review carried by a peer request never lifts the quarantine of a discarded device', async t => {
  const { data, start, send } = fixture(t);
  const a = device('a'), b = device('b');
  const dir = join(data, 'device-sync');
  const identities = [a, b].map(d => ({ ...d.entry, verify: d.check }));
  const held = () => createJournaledCoordinator({ dir }).journal.read();

  // Revoked and then approved again: only the reviewed recovery is still missing.
  const { coordinator } = createJournaledCoordinator({ dir, identities });
  assert.equal(coordinator.revokeDevice('a').status, 'revoked');
  assert.deepEqual(coordinator.registerDevice(identities[0]),
    { deviceId: 'a', status: 'approved', quarantined: true });
  const before = held();

  // The document that a real recovery would leave, with an audit text to match.
  const recoveries = [{ seq: before.seq + 1, deviceId: 'a', reviewedBy: 'controller',
    note: 'offline review', released: 0 }];
  const audit = JSON.stringify(recoveries);
  const review = { ...structuredClone(before), seq: before.seq + 1, recoveries, audit };
  review.devices['d:a'].quarantined = false;
  const claim = a.push({ changeId: 'review-a', body: review });
  const blocked = { status: 'quarantined', reason: 'device-quarantined', deviceId: 'a' };

  await start({ devices: [a.entry, b.entry] });
  // As a field of the request, whoever signed it, a review is not a sync request.
  const refused = [review];
  for (const request of [claim, a.pull(), b.push(), b.pull()]) {
    const field = request.op === 'push' ? 'delivery' : 'query';
    for (const extra of [{ recoveries }, { audit }]) {
      refused.push({ ...request, ...extra }, { ...request, [field]: { ...request[field], ...extra } });
    }
  }
  for (const request of refused) {
    assert.deepEqual(await send(request, 400), { error: 'invalid sync request' });
  }
  // As signed content, it is one more edit of a quarantined device.
  assert.deepEqual(await send(claim), { ...blocked, ack: null });
  assert.deepEqual(await send(a.pull()), { ...blocked, changes: [] });
  assert.deepEqual(held(), before);

  // An approved device may store the same text. It stays text.
  assert.equal((await send(b.push({ id: 2, changeId: 'review-b', body: review }))).status, 'committed');
  assert.deepEqual((await send(b.pull())).changes.map(x => x.body), [review]);
  const after = held();
  assert.equal(after.seq, before.seq + 1);
  assert.equal(after.devices['d:a'].quarantined, true);
  assert.deepEqual([after.devices, after.quarantine, after.recoveries], [before.devices, before.quarantine, []]);
  assert.deepEqual(await send(claim), { ...blocked, ack: null });

  // Only the local review was missing: after it, the very same request lands.
  const local = createJournaledCoordinator({ dir, identities }).coordinator;
  await start({ coordinator: local });
  assert.deepEqual(await send(claim), { ...blocked, ack: null });
  assert.deepEqual(held(), after);
  assert.equal(local.recoverDevice('a', { reviewedBy: 'controller', note: 'offline review' }).status, 'recovered');
  assert.equal((await send(claim)).status, 'committed');
  const reviewed = held();
  assert.equal(reviewed.devices['d:a'].quarantined, false);
  assert.deepEqual(reviewed.recoveries.map(x => x.deviceId), ['a']);
});
