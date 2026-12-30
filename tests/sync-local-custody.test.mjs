import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { openLocalDevice } from '../modules/sync/local-device.mjs';
import { createPeerServer } from '../modules/sync/peer-channel.mjs';

const scope = { serverId: 'desktop', storeId: 'journal', generation: 1 };
const marker = 'synthetic-custody-marker-0002';
const okp = { kty: 'OKP', crv: 'Ed25519', x: 'dummyX' };
const rsa = { kty: 'RSA', n: 'dummyN', e: 'AQAB' };
const ec = { kty: 'EC', crv: 'P-256', x: 'dummyX', y: 'dummyY' };
const cases = [
  ['OKP', { ...okp, d: marker }],
  ['RSA', { ...rsa, d: marker }],
  ['EC', { ...ec, d: marker }],
  ['oct', { kty: 'oct', k: marker }],
  ...['pwd', 'PwD', 'password', 'PassWord', 'pass_word', 'pass-word', 'pass word', 'passwd']
    .map(name => [name, { [name]: marker }]),
];

function body(value) {
  return { calendar: { d: 15 }, groups: [{ items: [okp, rsa, ec, { detail: value }] }] };
}

function checkDisk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    assert.ok(!entry.name.includes(marker), 'marker in filename');
    const path = join(dir, entry.name);
    if (entry.isDirectory()) checkDisk(path);
    else {
      assert.ok(entry.isFile());
      assert.ok(!readFileSync(path).includes(marker), 'marker persisted');
    }
  }
}

function fixture(t) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'sync-custody-')));
  const { dev, ino } = statSync(directory, { bigint: true });
  const directoryId = `${dev}:${ino}`;
  let client;
  t.after(() => {
    try { client?.close(); }
    finally { rmSync(directory, { recursive: true, force: true }); }
  });
  // Ephemeral signing keys stay in the protocol endpoints.
  const phone = generateKeyPairSync('ed25519');
  const server = generateKeyPairSync('ed25519');
  function open(exchange, initialize = false) {
    client = openLocalDevice({ ...scope, directory, directoryId, initialize, deviceId: 'phone',
      privateKey: phone.privateKey, serverKey: server.publicKey,
      ...(exchange && { exchange }) });
    return client;
  }
  function reopen() {
    client.close();
    client = undefined;
    assert.ok(readdirSync(directory).length, 'missing durable store');
    checkDisk(directory);
    return open();
  }
  function peer(handle) {
    return createPeerServer({ ...scope, privateKey: server.privateKey, handle,
      devices: new Map([['phone', phone.publicKey]]) });
  }
  async function unchanged(before) {
    for (const phase of ['live', 'reopened']) {
      if (phase === 'reopened') reopen();
      checkDisk(directory);
      assert.deepEqual(await client.snapshot(), before, phase);
      assert.deepEqual(await client.changes(), [], phase);
    }
  }
  return { initialize: exchange => open(exchange, true), reopen, unchanged, peer };
}

for (const [name, value] of cases) {
  test('enqueue rejects nested ' + name + ' and preserves public keys and day across reopen', async t => {
    const f = fixture(t);
    const client = f.initialize();
    const edit = { kind: 'task', id: 1, base: 0, changeId: 'safe', body: body({ d: 'Monday' }) };
    assert.equal(await client.enqueue(edit), 'pending');
    const before = await client.snapshot();
    assert.deepEqual(before.edits[0].delivery.body, edit.body);
    await assert.rejects(async () => client.enqueue({
      ...edit, id: 2, changeId: 'candidate', body: body(value),
    }), error => {
      assert.ok(!inspect(error, { showHidden: true, depth: null }).includes(marker));
      return true;
    });
    await f.unchanged(before);
  });
}

for (const [name, value] of [['public', { d: 'Monday' }], ...cases]) {
  test('signed pull custody for ' + name, async t => {
    const f = fixture(t);
    const side = { seq: 1, source: 'current', key: 'current/task/n:1', kind: 'task',
      id: 1, revision: 1, changeId: 'remote', body: body(value) };
    const peer = f.peer(() => ({ status: 'ok', deviceId: 'phone', cursor: 1, changes: [side] }));
    let received;
    const client = f.initialize(async frame => {
      const reply = await peer(frame);
      if (frame.request?.op === 'pull') received = structuredClone(reply.response.changes);
      return reply;
    });
    const before = await client.snapshot();
    const result = await client.reconnect();
    assert.deepEqual(received, [side], 'signed peer must deliver the candidate');
    if (name === 'public') {
      assert.equal(result, 'ok');
      const reopened = f.reopen();
      assert.equal((await reopened.snapshot()).since, 1);
      assert.deepEqual(await reopened.changes(), [side]);
    } else {
      assert.equal(result, 'retry');
      await f.unchanged(before);
    }
  });
}
