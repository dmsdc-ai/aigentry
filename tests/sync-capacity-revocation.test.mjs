import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeviceSync } from '../apps/server/device-sync.mjs';
import { createDeviceClient } from '../modules/sync/device-client.mjs';
import { openJournal } from '../modules/sync/journal.mjs';

function device(deviceId) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const entry = { deviceId, source: 'current', publicKey: publicKey.export({ type: 'spki', format: 'pem' }) };
  async function pull(send) {
    let saved = null, reply, failure;
    const client = createDeviceClient({
      deviceId, source: entry.source,
      sign: bytes => sign(null, bytes, privateKey).toString('base64'),
      state: { read: () => saved, write: value => { saved = value; } },
      consume() {},
      async transport(message) {
        try { return reply = await send(message); }
        catch (error) { failure = error; throw error; }
      },
    });
    const status = await client.reconnect();
    if (failure) throw failure;
    assert.equal(status, reply.status);
    return reply;
  }
  return { entry, pull };
}

function exhaustHistory(dir, t) {
  const journal = openJournal(dir);
  const doc = journal.read();
  const limit = 64 * 1024 * 1024;
  const used = () => journal.store.snapshot().bytes;
  // Replace a synthetic extension so deltas occupy history while the
  // final live document stays well below the per-body limit.
  function append(length) {
    doc.seq++;
    doc.padding = (doc.seq % 2 ? 'a' : 'b').repeat(length);
    journal.commit(doc);
  }
  for (let i = 0; i < 64; i++) append(1_040_000);
  const before = used();
  // Consecutive slots have equal-width sequence numbers and framing.
  append(10_000);
  const after = used();
  const remaining = limit - after - (after - before - 10_000);
  assert.ok(remaining > 0 && remaining < 600_000);
  append(remaining);
  assert.equal(used(), limit);
  assert.throws(() => append(1), /Task store exceeds its total byte limit/);
  t.diagnostic('64 MiB committed, one-character replacement refused');
}

for (const full of [false, true]) {
  test('revocation survives older approval on ' + (full ? 'exhausted history' : 'new empty journal'), async t => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'capacity-revoke-')));
    const a = device('a'), b = device('b');
    let active;
    function close() {
      active?.close();
      active = undefined;
    }
    function open(first = a.entry) {
      close();
      active = createDeviceSync(root, { devices: [first, b.entry] });
      return active;
    }
    t.after(() => {
      try { close(); }
      finally { rmSync(root, { recursive: true, force: true }); }
    });
    open();
    if (full) {
      close();
      exhaustHistory(join(root, 'device-sync'), t);
      open();
    }
    const initial = await a.pull(active);
    assert.equal(initial.status, 'ok');
    assert.deepEqual(initial.changes, []);
    assert.equal((await b.pull(active)).status, 'ok');

    // Refusal at revoking startup alone proves nothing about the next boot.
    try { open({ ...a.entry, revoked: true }); }
    catch (error) {
      if (!full) throw error;
      assert.equal(error.message, 'device sync initialization refused');
      t.diagnostic('revoking startup refused');
    }
    try { open(); }
    catch (error) {
      if (!full) throw error;
      assert.equal(error.message, 'device sync initialization refused');
      t.diagnostic('older configuration failed closed for both devices');
      return;
    }
    assert.equal((await b.pull(active)).status, 'ok');
    const result = await a.pull(active);
    const resurrected = Number(result.status === 'ok');
    t.diagnostic('resurrected authorized sessions: ' + resurrected + '/1');
    assert.equal(resurrected, 0, 'older approval restored signed pull access after revocation');
    assert.equal(result.status, 'quarantined');
    assert.deepEqual(result.changes, []);
  });
}
