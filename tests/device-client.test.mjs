import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createCoordinator, __internals } from '../modules/sync/replica.mjs';
import { createDeviceClient } from '../modules/sync/device-client.mjs';

const linux = 'aigentry-linux';
const samsung = 'samsung-offline';
const edit = (changeId, base, title) => ({ changeId, base, kind: 'task', id: 1368, body: { title } });
const mac = (id, bytes) => createHmac('sha256', 'synthetic-only/' + id).update(bytes).digest('hex');

function fixture() {
  let journal = null;
  const receipts = new Map();
  const store = {
    read: () => structuredClone(journal),
    commit(doc) {
      journal = structuredClone(doc);
      const token = 'token-' + journal.seq;
      receipts.set(journal.seq, token);
      return token;
    },
    tokenForSeq: seq => receipts.get(seq) ?? null,
  };
  const identities = [linux, samsung].map(deviceId => ({
    deviceId, source: 'current',
    verify: (payload, proof) => proof === mac(deviceId, __internals.canonical(payload)),
  }));
  const boot = () => createCoordinator({ store, identities });
  let server = boot();
  const calls = [];
  function transport(message) {
    const request = JSON.parse(JSON.stringify(message));
    calls.push(request);
    return request.op === 'push' ? server.apply(request.delivery) : server.pull(request.query);
  }
  function device(deviceId) {
    let saved = null;
    const state = { read: () => JSON.parse(saved), write: doc => { saved = JSON.stringify(doc); } };
    const sides = new Map();
    const consume = side => sides.set(side.seq, side);
    const open = options => createDeviceClient({
      deviceId, source: 'current', state, consume, transport,
      sign: async bytes => mac(deviceId, bytes), ...options,
    });
    return { open, sides, consume, state };
  }
  return {
    device, calls, transport,
    get server() { return server; },
    restart() { server = boot(); },
    loseReceipts() { receipts.clear(); },
  };
}

test('E1–E4 survive offline FIFO replay, restart and divergent revisions', async () => {
  const f = fixture();
  const a = f.device(linux), b = f.device(samsung);
  const desktop = a.open(), phone = b.open();
  await desktop.enqueue(edit('E1', 0, 'canonical'));
  assert.equal(await desktop.reconnect(), 'ok');
  f.server.goOffline();
  await phone.enqueue(edit('E2', 1, 'samsung offline'));
  assert.equal(await phone.reconnect(), 'queued');
  await desktop.enqueue(edit('E3', 1, 'linux second'));
  assert.equal(await desktop.reconnect(), 'queued');
  f.restart();
  assert.deepEqual(f.server.reconnect().flushed.map(r => r.status), ['committed', 'conflict']);
  const resumed = b.open();
  assert.equal(await resumed.reconnect(), 'ok');
  assert.equal(await a.open().reconnect(), 'ok');
  await resumed.enqueue(edit('E4', 1, 'samsung retry'));
  assert.equal(await resumed.reconnect(), 'ok');
  const [entity] = f.server.snapshot().entities;
  assert.deepEqual(entity.history.map(x => x.changeId), ['E1', 'E2']);
  assert.deepEqual(entity.retained.map(x => x.changeId), ['E3', 'E4']);
  assert.deepEqual([...b.sides.values()].map(x => [x.changeId, x.revision, x.body.title]), [
    ['E2', 2, 'samsung offline'], ['E3', null, 'linux second'], ['E4', null, 'samsung retry'],
  ]);
  assert.deepEqual((await resumed.snapshot()).edits.map(x => x.status), ['committed', 'conflict']);
});

test('canonical UTF-8, concurrent calls, lost ack and retry with no second revision', async () => {
  const f = fixture(), d = f.device(samsung);
  const client = d.open({ transport(message) { f.transport(message); throw Error('lost response'); } });
  const input = { ...edit('x', 0, '한글'), body: { z: ['서울', { b: 2, a: true }], a: null } };
  await Promise.all([client.enqueue(input), client.enqueue(input)]);
  await assert.rejects(client.enqueue(edit('x', 0, 'replacement')));
  assert.deepEqual(await Promise.all([client.reconnect(), client.reconnect()]), ['retry', 'retry']);
  assert.equal(f.calls.length, 1);
  assert.equal(f.server.snapshot().entities[0].revision, 1);
  assert.equal((await client.snapshot()).edits[0].status, 'pending');
  f.restart();
  assert.equal(await d.open().reconnect(), 'ok');
  assert.equal(f.server.snapshot().entities[0].history.length, 1);
  assert.deepEqual(Object.keys(f.calls[2].query).sort(), ['device', 'proof', 'since']);
  assert.doesNotMatch(JSON.stringify(d.state.read()), /proof|synthetic-only/);
});

test('lost ack without the original receipt keeps replay pending after restart', async () => {
  const f = fixture(), d = f.device(samsung);
  const client = d.open({ transport(message) { f.transport(message); throw Error('lost response'); } });
  await client.enqueue(edit('x', 0, 'one'));
  assert.equal(await client.reconnect(), 'retry');
  assert.equal(f.server.snapshot().entities[0].revision, 1);
  f.loseReceipts();
  f.restart();
  assert.throws(() => f.server.apply(f.calls[0].delivery), /original receipt unavailable/);
  assert.equal(await d.open().reconnect(), 'retry');
  assert.deepEqual(f.calls.map(call => call.op), ['push', 'push']);
  assert.equal((await d.open().snapshot()).edits[0].status, 'pending');
  assert.deepEqual(f.server.snapshot().entities[0].history.map(x => x.changeId), ['x']);
});

test('revocation blocks pull and durably quarantines unsent edits', async () => {
  const f = fixture(), d = f.device(samsung);
  const client = d.open();
  await client.enqueue(edit('first', 0, 'one'));
  await client.enqueue(edit('second', 1, 'two'));
  f.server.revokeDevice(samsung);
  f.restart();
  assert.equal(await client.reconnect(), 'quarantined');
  const resumed = d.open();
  assert.equal(await resumed.reconnect(), 'quarantined');
  assert.equal(f.calls.length, 1);
  assert.deepEqual((await resumed.snapshot()).edits.map(x => [x.status, x.delivery.body.title]),
    [['quarantined', 'one'], ['quarantined', 'two']]);
  assert.equal(await f.device(samsung).open().reconnect(), 'quarantined');
  assert.equal(f.server.snapshot().entities.length, 0);
});

test('refuse scope changes, wrong proof, mismatched ack and corrupt state', async () => {
  const f = fixture(), d = f.device(linux);
  const client = d.open({ transport(message) {
    const reply = f.transport(message);
    reply.ack.changeId = 'wrong';
    return reply;
  } });
  await assert.rejects(client.enqueue({ ...edit('x', 0, 'x'), source: 'legacy' }));
  await client.enqueue(edit('x', 0, 'x'));
  assert.equal(await client.reconnect(), 'retry');
  assert.equal((await client.snapshot()).edits[0].status, 'pending');
  await assert.rejects(d.open({ deviceId: samsung }).snapshot());
  assert.equal(await d.open({ sign: () => 'invalid' }).reconnect(), 'quarantined');
  d.state.write({ version: 99 });
  await assert.rejects(client.enqueue(edit('y', 1, 'y')));
  assert.deepEqual(d.state.read(), { version: 99 });
});

test('failed consumer leaves its side available after restart', async () => {
  const f = fixture(), d = f.device(samsung);
  const writer = f.device(linux).open();
  await writer.enqueue(edit('head', 0, 'head'));
  await writer.enqueue(edit('side', 0, 'side'));
  assert.equal(await writer.reconnect(), 'ok');
  const reader = d.open({ consume: side => side.retained ? false : d.consume(side) });
  assert.equal(await reader.reconnect(), 'retry');
  assert.equal((await reader.snapshot()).since, [...d.sides.keys()][0]);
  assert.equal(await d.open().reconnect(), 'ok');
  assert.deepEqual([...d.sides.values()].map(x => x.changeId), ['head', 'side']);
});

test('start automatically retries an unavailable transport', { timeout: 3000 }, async t => {
  const f = fixture(), d = f.device(samsung);
  let available = false, received;
  const done = new Promise(resolve => { received = resolve; });
  const client = d.open({ intervalMs: 10, transport(message) {
    if (!available) throw Error('offline');
    return f.transport(message);
  }, consume(side) { d.consume(side); received(side.changeId); } });
  t.after(() => client.stop());
  await client.enqueue(edit('auto', 0, 'offline'));
  assert.equal(await client.start(), 'retry');
  available = true;
  assert.equal(await done, 'auto');
});
