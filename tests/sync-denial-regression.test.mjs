import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeviceSync } from '../apps/server/device-sync.mjs';
import { createJournaledCoordinator } from '../modules/sync/journal.mjs';

test('full legacy frame retains queued edits, receipts and both denials across compaction', t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sync-denial-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const devices = ['z', 'a', 'peer'].map(deviceId => ({
    deviceId, source: 'current',
    publicKey: generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }),
  }));
  const dir = join(root, 'device-sync');
  function seed(path, size) {
    const identities = devices.map(device => ({ ...device, verify: () => true }));
    const { coordinator, journal } = createJournaledCoordinator({ dir: path, identities });
    const send = (device, id, text) => coordinator.apply({
      device, id, source: 'current', kind: 'task', base: 0, changeId: 'edit-' + id, body: { text }, proof: 'offline',
    });
    const { ack } = send('peer', 1, 'keep');
    coordinator.goOffline();
    assert.equal(send('z', 2, 'x'.repeat(size)).status, 'queued');
    assert.equal(send('a', 3, 'keep too').status, 'queued');
    const frame = journal.store.snapshot().records[0].body;
    assert.equal(frame.layout, 1);
    return { bytes: Buffer.byteLength(JSON.stringify(frame)), before: frame.doc, ack, receipt: journal.receipt(ack.commit) };
  }

  const cap = 1_044_480;
  const probe = seed(join(root, 'probe'), 0);
  const { bytes, before, ack, receipt } = seed(dir, cap - probe.bytes);
  assert.equal(bytes, cap);
  createDeviceSync(root, { devices: devices.map(d => ({ ...d, revoked: d.deviceId !== 'peer' })) }).close();
  createJournaledCoordinator({ dir }).journal.store.compact();
  createDeviceSync(root, { devices }).close();
  const { journal } = createJournaledCoordinator({ dir });
  const after = journal.read();
  assert.deepEqual(after.entities, before.entities);
  assert.deepEqual(after.changes, before.changes);
  assert.deepEqual(after.pending, []);
  assert.deepEqual(after.held.map(({ heldAtSeq, reason, ...entry }) => entry), before.pending);
  assert.deepEqual(after.quarantine.map(e => e.deviceId).sort(), ['a', 'z']);
  for (const id of ['a', 'z']) {
    const row = after.devices['d:' + id];
    assert.equal(row.status, 'revoked');
    assert.equal(row.quarantined, true);
    assert.equal(row.spkiSha256, before.devices['d:' + id].spkiSha256);
    assert.ok(row.revokedAt > row.revokeRequestedAt);
  }
  assert.deepEqual(after.devices['d:peer'], before.devices['d:peer']);
  assert.equal(journal.tokenForSeq(ack.seq), ack.commit);
  assert.deepEqual(journal.receipt(ack.commit), receipt);

  // Even a store-valid slot must not turn a broken denial reference into approval.
  const { body, source, kind, id, revision } = journal.store.snapshot().records[0];
  assert.equal(body.layout, 2);
  body.doc.quarantine[0] = 99999;
  journal.store.apply({ source, kind, id, base: revision, body, changeId: 'damaged-denial' });
  assert.throws(() => createDeviceSync(root, { devices }), /initialization refused/);
});
