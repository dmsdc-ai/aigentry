import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { openLocalDevice } from '../modules/sync/local-device.mjs';
import { createPeerServer } from '../modules/sync/peer-channel.mjs';

const scope = { serverId: 'desktop', storeId: 'journal', generation: 1 };
const edit = { kind: 'task', id: 1, base: 0, changeId: 'local-1', body: { title: 'offline' } };
const secret = 'synthetic-redaction-marker-39841';
const keys = () => generateKeyPairSync('ed25519');

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'local-security-')));
  const directory = join(root, 'state');
  mkdirSync(directory, { mode: 0o700 });
  const { dev, ino } = statSync(directory, { bigint: true });
  const directoryId = `${dev}:${ino}`;
  const phone = keys(), server = keys();
  const options = { ...scope, directory, directoryId, deviceId: 'phone',
    privateKey: phone.privateKey, serverKey: server.publicKey };
  const clients = new Set();
  t.after(() => {
    try { for (const client of clients) client.close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  function open(overrides = {}) {
    const client = openLocalDevice({ ...options, ...overrides });
    clients.add(client);
    return client;
  }
  function close(client) {
    client.close();
    clients.delete(client);
  }
  function peer(handle, privateKey = server.privateKey) {
    return createPeerServer({ ...scope, privateKey, handle,
      devices: new Map([['phone', phone.publicKey]]) });
  }
  return { initialize: overrides => open({ ...overrides, initialize: true }), open, close, peer, root, directory, phone };
}

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return files(path);
    assert.ok(entry.isFile(), 'unexpected link or special file');
    return [path];
  });
}

function redacted(error) {
  assert.ok(!inspect(error, { showHidden: true, depth: null }).includes(secret),
    'error disclosed synthetic credential');
  return true;
}

test('duplicate open fails without displacing the owner or losing its queue', async t => {
  const f = fixture(t);
  const owner = f.initialize();
  assert.throws(() => f.open());
  assert.equal(await owner.enqueue(edit), 'pending');
  assert.throws(() => f.open({ generation: 2 }));
  const saved = await owner.snapshot();
  f.close(owner);
  assert.deepEqual(await f.open({ generation: 2 }).snapshot(), saved);
});

for (const [field, replacement] of [
  ['deviceId', () => 'tablet'], ['source', () => 'legacy'],
  ['storeId', () => 'other'], ['serverId', () => 'other'],
  ['serverKey', () => keys().publicKey], ['privateKey', () => keys().privateKey],
]) {
  test('reopen refuses changed ' + field + ' across generations', async t => {
    const f = fixture(t);
    const owner = f.initialize();
    await owner.enqueue(edit);
    const saved = await owner.snapshot();
    f.close(owner);
    assert.throws(() => f.open({ generation: 2, [field]: replacement() }), redacted);
    assert.deepEqual(await f.open({ generation: 2, source: 'current' }).snapshot(), saved);
  });
}

test('an unpinned challenge receives no edit and cannot acknowledge it', async t => {
  const f = fixture(t);
  const frames = [];
  const wrong = f.peer(() => ({}), keys().privateKey);
  const client = f.initialize({ exchange: async frame => {
    frames.push(frame.type);
    return wrong(frame);
  } });
  await client.enqueue(edit);
  const saved = await client.snapshot();
  assert.equal(await client.reconnect(), 'retry');
  assert.deepEqual(frames, ['hello']);
  assert.deepEqual(await client.snapshot(), saved);
  assert.deepEqual(await client.changes(), []);
});

test('invalid edits and credential fields leave no durable residue or error detail', async t => {
  const f = fixture(t);
  const client = f.initialize({ exchange: async () => { throw Error(secret); } });
  await client.enqueue(edit);
  const saved = await client.snapshot();
  const seed = Buffer.from(f.phone.privateKey.export({ format: 'jwk' }).d, 'base64url');
  const der = f.phone.privateKey.export({ type: 'pkcs8', format: 'der' });
  function checkDisk() {
    const paths = files(f.directory);
    assert.ok(paths.length > 0);
    for (const path of paths) {
      const bytes = readFileSync(path);
      assert.ok(!path.includes(secret));
      for (const value of [secret, 'PRIVATE KEY', seed, der]) {
        const raw = Buffer.from(value);
        for (const pattern of [raw, raw.toString('hex'), raw.toString('base64'), raw.toString('base64url')]) {
          assert.ok(!bytes.includes(pattern), 'sensitive bytes on disk');
        }
      }
    }
  }
  for (const patch of [
    { device: 'tablet' }, { source: 'legacy' }, { base: -1 }, { id: null },
    { kind: 'unknown' }, { body: [] }, { body: { value: Infinity } },
    { changeId: edit.changeId, body: { title: secret } },
    { password: secret }, { body: { private_key: secret } },
    { body: { nested: [{ 'Access-Token': secret }] } },
  ]) {
    await assert.rejects(async () => client.enqueue({ ...edit, changeId: 'other', ...patch }), redacted);
    checkDisk();
  }
  assert.equal(await client.reconnect(), 'retry');
  assert.deepEqual(await client.snapshot(), saved);
  f.close(client);
  checkDisk();
  assert.deepEqual(await f.open().snapshot(), saved);
});

test('refuse directory aliases, nonprivate permissions and missing paths', t => {
  const f = fixture(t);
  const alias = join(f.root, 'alias');
  symlinkSync(f.directory, alias, 'dir');
  assert.throws(() => f.initialize({ directory: alias }));
  assert.throws(() => f.initialize({ directory: join(f.root, secret) }), redacted);
  chmodSync(f.directory, 0o755);
  assert.throws(() => f.initialize());
  assert.deepEqual(readdirSync(f.directory), []);
  chmodSync(f.directory, 0o700);
  f.close(f.initialize());
});

for (const damage of ['corruption', 'symlink', 'hardlink']) {
  test('refuse state file ' + damage + ' without overwriting evidence', async t => {
    const f = fixture(t);
    const client = f.initialize();
    await client.enqueue(edit);
    f.close(client);
    const control = f.open();
    assert.equal((await control.snapshot()).edits[0].delivery.changeId, edit.changeId);
    f.close(control);
    // Locate the serialized edit without depending on a particular filename.
    const path = files(f.directory).find(file => readFileSync(file).includes(edit.changeId));
    assert.ok(path, 'fixture requires a state file containing the change ID');
    const target = join(f.root, 'preserved');
    if (damage === 'corruption') writeFileSync(path, '{"broken":"' + secret);
    if (damage === 'hardlink') linkSync(path, target);
    if (damage === 'symlink') {
      renameSync(path, target);
      symlinkSync(target, path);
    }
    const evidence = damage === 'corruption' ? path : target;
    const before = readFileSync(evidence);
    assert.throws(() => f.open(), redacted);
    assert.ok(readFileSync(evidence).equals(before));
  });
}

test('signed pull with credentials cannot advance the cursor or persist a side', async t => {
  const f = fixture(t);
  const side = { ...edit, seq: 1, source: 'current', key: 'current/task/n:1', revision: 1,
    body: { fields: [{ refresh_token: secret }] } };
  let received;
  const peer = f.peer(() => ({ status: 'ok', deviceId: 'phone', cursor: 1, changes: [side] }));
  const exchange = async frame => {
    const reply = await peer(frame);
    if (frame.request?.op === 'pull') received = structuredClone(reply.response.changes);
    return reply;
  };
  const client = f.initialize({ exchange });
  assert.equal(await client.reconnect(), 'retry');
  assert.deepEqual(received, [side]);
  f.close(client);
  const reopened = f.open();
  assert.equal((await reopened.snapshot()).since, 0);
  assert.deepEqual(await reopened.changes(), []);
  for (const path of files(f.directory)) assert.ok(!readFileSync(path).includes(secret));
});

for (const phase of ['hello', 'commit']) {
  test('close during ' + phase + ' fences late signed responses from the successor', async t => {
    const f = fixture(t);
    const peer = f.peer(() => ({ status: 'committed', revision: 1, key: 'current/task/n:1',
      ack: { changeId: edit.changeId, seq: 1, commit: 'receipt' } }));
    let reached, release;
    const waiting = new Promise(resolve => { reached = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const frames = [];
    const client = f.initialize({ exchange: async frame => {
      frames.push(frame.type);
      const reply = await peer(frame);
      if (frame.type === phase) {
        reached(true);
        await gate;
      }
      return reply;
    } });
    await client.enqueue(edit);
    const flight = client.reconnect();
    let successor, saved;
    try {
      assert.equal(await Promise.race([waiting, flight]), true);
      f.close(client);
      successor = f.open({ generation: 2 });
      await successor.enqueue({ ...edit, kind: 'note', changeId: 'local-2' });
      saved = await successor.snapshot();
      assert.deepEqual(saved.edits.map(row => row.status), ['pending', 'pending']);
    } finally {
      release();
    }
    assert.equal(await flight, 'stopped');
    assert.deepEqual(frames, phase === 'hello' ? ['hello'] : ['hello', 'commit']);
    assert.deepEqual(await successor.snapshot(), saved);
    f.close(successor);
    assert.deepEqual(await f.open({ generation: 3 }).snapshot(), saved);
  });
}

test('valid signed push and pull persist one accepted side across reopen', async t => {
  const f = fixture(t);
  const key = 'current/task/n:1';
  const side = { ...edit, key, source: 'current', seq: 1, revision: 1 };
  const exchange = f.peer(request => request.op === 'push'
    ? { status: 'committed', key, revision: 1, ack: { changeId: edit.changeId, seq: 1, commit: 'receipt' } }
    : { status: 'ok', deviceId: 'phone', cursor: 1, changes: request.query.since ? [] : [side] });
  const client = f.initialize({ exchange });
  await client.enqueue(edit);
  assert.equal(await client.reconnect(), 'ok');
  f.close(client);
  const reopened = f.open({ exchange });
  const saved = await reopened.snapshot();
  assert.equal(saved.since, 1);
  assert.equal(saved.edits[0].status, 'committed');
  assert.deepEqual(await reopened.changes(), [side]);
  assert.equal(await reopened.reconnect(), 'ok');
  assert.deepEqual(await reopened.changes(), [side]);
});
