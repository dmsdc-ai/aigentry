/**
 * REC04 over a synthetic second device (`../in/12-recovery.md:22`).
 *
 * "Only the response is lost, immediately after the sync commit: the client's
 * outcome is unknown and the committed write remains. Resolution: compare the
 * receipt of the same logical id; a resend of the same request adds zero
 * writes, a different body conflicts."
 *
 * The channel is the product's own (`modules/sync/peer-channel.mjs`, both
 * halves, with the real handshake and real signatures) and the far side's write
 * is a real journal commit. **A real second machine is not reachable from this
 * sandbox and is not pretended to be one**: the peer is in this process, by the
 * fixture's own statement, and the two-machine legs of E2E08 stay unverified
 * here.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.AIGENTRY_TEST_FIXTURES = '1';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const MODULES = path.join(ROOT, 'modules', 'sync');

const { syntheticPeer } = await import(path.join(HERE, 'fixtures', 'synthetic-peer.mjs'));
const { createPeerClient } = await import(path.join(MODULES, 'peer-channel.mjs'));

const scratch = () =>
  fs.mkdtempSync(path.join(fs.realpathSync.native(process.env.TMPDIR ?? os.tmpdir()), 'rec04-'));

/** One peer pair, and the product's own client transport wired to it. */
async function pair() {
  const peer = await syntheticPeer({ root: scratch(), modules: MODULES });
  const transport = createPeerClient({
    deviceId: peer.deviceId,
    ...peer.scope,
    privateKey: peer.devicePrivateKey,
    serverKey: peer.serverKey,
    exchange: peer.exchange,
  });
  return { peer, transport };
}

const delivery = (over = {}) => ({
  device: 'device-2', source: 'current', changeId: 'c-1', kind: 'task', id: '12',
  base: 0, body: { title: 'from the second device' }, proof: 'x'.repeat(88), ...over,
});

const push = (transport, over) => transport({ op: 'push', delivery: delivery(over) });

test('REC04 the response to a committed push is lost, and the resend adds no write', async () => {
  const { peer, transport } = await pair();

  peer.loseNextResponse();
  await assert.rejects(() => push(transport), 'the client is left not knowing');

  // The far side committed before the reply was lost: the write remains.
  assert.equal(peer.writes(), 1, 'the committed write remains');
  assert.equal(peer.sequence(), 1);
  const held = peer.held().get('current/task/s:12');
  assert.match(held.commit, /^receipt:[1-9]\d*:[a-f0-9]{16}$/,
    'and it holds the journal\'s own receipt for the same logical id');

  // The same request again: answered from what is held, and nothing is written
  // a second time.
  const again = await push(transport);
  assert.equal(again.status, 'unchanged');
  assert.equal(again.ack.commit, held.commit, 'the same receipt comes back');
  assert.equal(again.ack.seq, held.seq);
  assert.equal(peer.writes(), 1, 'zero additional writes');
  assert.equal(peer.sequence(), 1, 'and no sequence was burned');
  assert.equal(peer.log().dropped, 1);
});

test('REC04 a different body under the same logical id conflicts, never overwrites', async () => {
  const { peer, transport } = await pair();

  const first = await push(transport);
  assert.equal(first.status, 'committed');
  const held = peer.held().get('current/task/s:12');

  const other = await push(transport, { changeId: 'c-2', body: { title: 'a different body' } });
  assert.equal(other.status, 'conflict', 'a different body is a conflict, not a write');
  assert.equal(other.retainedChangeId, 'c-2');
  assert.equal(other.ack.commit, held.commit, 'the held receipt is unchanged');
  assert.equal(peer.writes(), 1, 'nothing was overwritten and nothing was added');
  assert.deepEqual(peer.held().get('current/task/s:12').body, held.body);

  // And a pull still reports exactly the one thing the far side holds.
  const pulled = await transport({ op: 'pull', query: { device: peer.deviceId, since: 0, proof: 'x'.repeat(88), pull: true } });
  assert.equal(pulled.status, 'ok');
  assert.equal(pulled.changes.length, 1);
  assert.equal(pulled.changes[0].changeId, 'c-1');
});

test('no product file imports the acceptance fixtures', () => {
  const offenders = [];
  for (const area of ['bin', 'modules', 'apps', 'shared']) {
    const dir = path.join(ROOT, area);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir, { recursive: true }).map(String)) {
      const file = path.join(dir, name);
      if (!/\.(mjs|js)$/.test(name) || !fs.statSync(file).isFile()) continue;
      if (fs.readFileSync(file, 'utf8').includes('acceptance/fixtures')) offenders.push(name);
    }
  }
  assert.deepEqual(offenders, [], 'a fixture must never become a second product code path');
});
