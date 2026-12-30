import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeviceSync } from '../apps/server/device-sync.mjs';
import { createDeviceClient } from '../modules/sync/device-client.mjs';
import { __internals } from '../modules/sync/replica.mjs';
import { openStore } from '../modules/tasks/store.mjs';

const source = 'current';
const edit = (changeId, id, body = { text: changeId }, base = 0) =>
  ({ kind: 'task', changeId, id, body, base });
const delivery = input => ({ device: 'a', source, ...input });
const nested = () => JSON.parse('{"rows":[{"__proto__":17,"title":"keep"}]}');
const cap = 1024 * 1024 - 4096;
const full = edit('full', 1, { text: 'x'.repeat(cap - Buffer.byteLength('{"text":""}')) });
const small = edit('small', 2);
const dependent = edit('next', 1, { text: 'later' }, 1);

function directory(t, close) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sync-body-')));
  t.after(() => {
    try { close?.(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  return root;
}

function fixture(t, saved = []) {
  let active;
  const root = directory(t, () => active?.close?.());
  const file = join(root, 'offline.json');
  const state = {
    read: () => JSON.parse(readFileSync(file, 'utf8')),
    write: doc => writeFileSync(file, JSON.stringify(doc), { mode: 0o600 }),
  };
  state.write({ version: 1, deviceId: 'a', source, blocked: false, since: 0,
    edits: saved.map(input => ({ delivery: delivery(input), status: 'pending' })) });
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const proof = bytes => sign(null, bytes, privateKey).toString('base64');
  const devices = [{ deviceId: 'a', source, publicKey: publicKey.export({ type: 'spki', format: 'pem' }) }];
  function server() {
    active?.close?.();
    active = createDeviceSync(root, { devices });
    return active;
  }
  const pushes = [], consumed = [];
  function client() {
    const send = server();
    return createDeviceClient({ deviceId: 'a', source, state, sign: proof,
      consume: side => { consumed.push(side); },
      async transport(message) {
        if (message.op === 'push') pushes.push(message.delivery.changeId);
        return send(message);
      },
    });
  }
  function signed(input) {
    const item = delivery(input);
    item.proof = proof(Buffer.from(__internals.canonical(__internals.proofPayload(item))));
    return { op: 'push', delivery: item };
  }
  function pull() {
    const signature = proof(Buffer.from(__internals.canonical(__internals.pullPayload('a', 0))));
    return server()({ op: 'pull', query: { device: 'a', since: 0, proof: signature } });
  }
  return { server, signed, pull, client, pushes, consumed, read: state.read };
}

function checkBody(body) {
  assert.ok(Object.hasOwn(body.rows[0], '__proto__'), 'nested own JSON field lost');
  assert.deepEqual(body, nested());
}

test('task store preserves nested own JSON through reopen and duplicate apply', t => {
  const dir = directory(t);
  const change = { source, ...edit('original', 1, nested()) };
  assert.equal(openStore(dir).apply(change).durable, true);
  const reopened = openStore(dir);
  assert.equal(reopened.apply(structuredClone(change)).duplicate, true);
  checkBody(reopened.snapshot().records[0].body);
});

test('offline signed edit survives server restart, receipt replay and fresh pull', async t => {
  const f = fixture(t);
  const input = edit('original', 1, nested());
  assert.equal(await f.client().enqueue(input), 'pending');
  checkBody(f.read().edits[0].delivery.body);
  assert.equal(await f.client().reconnect(), 'ok');
  assert.equal(f.read().edits[0].status, 'committed');
  const replay = await f.server()(f.signed(input));
  assert.equal(replay.replayed, true);
  assert.equal(replay.ack.changeId, input.changeId);
  const result = await f.pull();
  assert.deepEqual(result.changes.map(side => side.changeId), ['original']);
  checkBody(result.changes[0].body);
  checkBody(f.consumed[0].body);
});

test('signed body exactly at cap cannot fit mandatory journal framing', async t => {
  const f = fixture(t);
  const message = f.signed(full);
  assert.equal(Buffer.byteLength(full.body.text), 1_044_469);
  assert.equal(Buffer.byteLength(JSON.stringify(full.body)), cap);
  assert.ok(Buffer.byteLength(JSON.stringify(message)) <= 1024 * 1024);
  const reply = await f.server()(message);
  assert.equal(reply.status, 'rejected');
  assert.equal(reply.reason, 'invalid-body');
  assert.equal(reply.ack, null);
  assert.equal((await f.server()(f.signed(edit('replacement', 1)))).revision, 1);
});

for (const saved of [false, true]) {
  test((saved ? 'saved' : 'new') + ' full edit cannot stall independent edits or pull', async t => {
    const f = fixture(t, saved ? [full, dependent, small] : []);
    assert.equal((await f.server()(f.signed(edit('remote', 3)))).status, 'committed');
    let admitted = saved;
    if (!saved) {
      const client = f.client();
      try {
        const status = await client.enqueue(full);
        assert.ok(['pending', 'rejected'].includes(status));
        admitted = f.read().edits.length > 0;
        if (!admitted) assert.equal(status, 'rejected');
      } catch (error) {
        if (error.code === 'ERR_ASSERTION') throw error;
        assert.match(error.message, /Invalid sync data/);
        assert.deepEqual(f.read().edits, []);
      }
      if (admitted) await client.enqueue(dependent);
      await client.enqueue(small);
    }
    const outcome = await f.client().reconnect();
    assert.notEqual(outcome, 'retry');
    const first = f.read();
    assert.deepEqual(first.edits.map(row => row.status),
      admitted ? ['rejected', 'pending', 'committed'] : ['committed']);
    if (admitted) {
      assert.ok(first.edits[0].delivery.body.text === full.body.text);
      assert.deepEqual(first.edits[1].delivery, delivery(dependent));
    }
    assert.ok(!f.pushes.includes('next'));
    assert.deepEqual(f.consumed.map(side => side.changeId), ['remote', 'small']);
    assert.equal(first.since, f.consumed.at(-1).seq);
    f.pushes.length = 0;
    await f.client().reconnect();
    assert.deepEqual(f.pushes, []);
    assert.deepEqual(f.read(), first);
    assert.equal(f.consumed.length, 2);
  });
}

test('real shared capacity pressure keeps a fitting edit pending until space returns', async t => {
  const f = fixture(t);
  const fill = edit('fill', 3, { text: 'a'.repeat(600_000) });
  const waiting = edit('waiting', 4, { text: 'b'.repeat(500_000) });
  assert.equal((await f.server()(f.signed(fill))).status, 'committed');
  assert.equal(await f.client().enqueue(waiting), 'pending');
  await f.client().reconnect();
  assert.deepEqual(f.pushes, ['waiting']);
  assert.equal(f.read().edits[0].status, 'pending');
  assert.equal((await f.server()(f.signed(edit('free', 3, { text: 'short' }, 1)))).revision, 2);
  assert.equal(await f.client().reconnect(), 'ok');
  assert.deepEqual(f.pushes, ['waiting', 'waiting']);
  assert.equal(f.read().edits[0].status, 'committed');
  assert.ok(f.consumed.find(side => side.changeId === 'waiting')?.body.text === waiting.body.text);
});

test('smaller offline edit commits and pulls both heads once across reopen', async t => {
  const f = fixture(t);
  assert.equal((await f.server()(f.signed(edit('remote', 3)))).status, 'committed');
  assert.equal(await f.client().enqueue(small), 'pending');
  assert.equal(await f.client().reconnect(), 'ok');
  assert.equal(await f.client().reconnect(), 'ok');
  assert.deepEqual(f.pushes, ['small']);
  assert.deepEqual(f.consumed.map(side => side.body), [{ text: 'remote' }, small.body]);
  assert.equal(f.read().since, f.consumed.at(-1).seq);
});
