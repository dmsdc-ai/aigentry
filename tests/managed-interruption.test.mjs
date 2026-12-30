import assert from 'node:assert/strict';
import { generateKeyPairSync, createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openManagedLocalDevice as open, restoreManagedLocalDevice as restore }
  from '../modules/sync/local-device.mjs';

const denied = { name: 'Error', message: 'Local device unavailable' };
const uncertain = { ...denied, code: 'LOCAL_PUBLICATION_UNCERTAIN' };
const edit = id => ({ kind: 'task', id, changeId: 'edit-' + id, base: 0,
  body: { title: 'Task ' + id } });
const rows = ids => ids.map(id => ({ status: 'pending',
  delivery: { device: 'phone', source: 'current', ...edit(id) } }));
const read = path => fs.readFileSync(path);
const identity = ({ dev, ino }) => String(dev) + ':' + ino;

function fixture(t, deviceId = 'phone', keys = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'managed-save-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function pin(name) {
    const directory = join(root, name);
    fs.mkdirSync(directory, { mode: 0o700 });
    return { directory, directoryId: identity(fs.statSync(directory, { bigint: true })) };
  }
  const options = { ...pin('device'), deviceId, serverId: 'linux', storeId: 'journal',
    generation: 1, privateKey: keys.privateKey ?? generateKeyPairSync('ed25519').privateKey,
    serverKey: keys.serverKey ?? generateKeyPairSync('ed25519').publicKey };
  let active = true;
  const owner = { ...pin('vault'), scopeId: 'enrollment-01', active: () => active };
  return { options, owner, revoke() { active = false; },
    device: name => join(options.directory, name), vault: name => join(owner.directory, name) };
}

function image(f) {
  return [f.options.directory, f.owner.directory].map(dir =>
    fs.readdirSync(dir).sort().map(name => [name, read(join(dir, name))]));
}

function refuse(f, options = f.options) {
  const before = image(f);
  for (const operation of [open, restore]) {
    assert.throws(() => operation(options, f.owner), denied);
    assert.deepEqual(image(f), before);
  }
}

async function save(f, id) {
  const client = open({ ...f.options, initialize: id === 1 }, f.owner);
  try {
    assert.equal(await client.enqueue(edit(id)), 'pending');
    return read(f.device('state.json'));
  } finally { client.close(); }
}

function entry(f, n) {
  const bytes = read(f.vault('entry-' + n));
  const split = bytes.indexOf(10);
  assert.ok(split > 0);
  return { head: bytes.subarray(0, split + 1), payload: bytes.subarray(split + 1) };
}

// Node's ESM namespace bindings must see both the injected method and its restoration.
async function intercept(method, wrap, run) {
  const original = fs[method];
  try {
    fs[method] = wrap(original);
    syncBuiltinESMExports();
    await run();
  } finally {
    fs[method] = original;
    syncBuiltinESMExports();
  }
}

function ioError() {
  throw Object.assign(new Error('synthetic write failure'), { code: 'EIO' });
}

for (const phase of ['prepare', 'before state', 'after state', 'before head', 'final flush']) {
  test('interrupted enqueue at ' + phase, async t => {
    const f = fixture(t);
    const a = await save(f, 1);
    const previous = image(f)[1];
    const state = f.device('state.json');
    const head = f.vault('head');
    const oldHead = read(head);
    const client = open(f.options, f.owner);
    let hits = 0;
    const flush = phase === 'prepare' || phase === 'final flush';
    function wrap(original) {
      if (flush) return fd => {
        const id = identity(fs.fstatSync(fd, { bigint: true }));
        const target = phase === 'prepare'
          ? identity(fs.statSync(f.vault('entry-3'), { bigint: true })) : f.owner.directoryId;
        if (id === target && (phase === 'prepare' || !read(head).equals(oldHead))) {
          hits++;
          ioError();
        }
        return original(fd);
      };
      return (from, to) => {
        if (to !== (phase === 'before head' ? head : state)) return original(from, to);
        hits++;
        if (phase === 'after state') original(from, to);
        ioError();
      };
    }
    try {
      await intercept(flush ? 'fsyncSync' : 'renameSync', wrap, async () => {
        await assert.rejects(client.enqueue(edit(2)), uncertain);
      });
      assert.equal(hits, 1);
      const evidence = image(f);
      await assert.rejects(client.snapshot(), denied);
      await assert.rejects(client.enqueue(edit(3)), denied);
      assert.equal(await client.reconnect(), 'uncertain');
      assert.deepEqual(image(f), evidence);
    } finally { client.close(); }

    const ab = entry(f, 3);
    assert.deepEqual(JSON.parse(ab.payload).data.doc.edits, rows([1, 2]));
    for (const [name, bytes] of previous) {
      if (name !== 'head') assert.deepEqual(read(f.vault(name)), bytes);
    }
    assert.deepEqual(read(state), ['prepare', 'before state'].includes(phase) ? a : ab.payload);
    assert.deepEqual(read(head), phase === 'final flush' ? ab.head : oldHead);
    assert.equal(fs.existsSync(f.device('.next')), phase === 'before state');
    if (phase === 'before state') assert.deepEqual(read(f.device('.next')), ab.payload);
    assert.equal(fs.existsSync(f.vault('.pending')), phase === 'before head');
    if (phase === 'before head') assert.deepEqual(read(f.vault('.pending')), ab.head);
    // A visible new head cannot prove its directory flush completed. The supervisor
    // must carry denial forward when no on-disk mismatch remains.
    if (phase === 'final flush') f.revoke();
    refuse(f);
  });
}

test('loss of authority immediately after state replacement fences the commit', async t => {
  const f = fixture(t);
  await save(f, 1);
  const head = read(f.vault('head'));
  const client = open(f.options, f.owner);
  try {
    await intercept('renameSync', original => (from, to) => {
      original(from, to);
      if (to === f.device('state.json')) f.revoke();
    }, async () => assert.rejects(client.enqueue(edit(2)), uncertain));
    assert.equal(f.owner.active(), false);
    await assert.rejects(client.changes(), denied);
  } finally { client.close(); }
  assert.deepEqual(read(f.vault('head')), head);
  assert.deepEqual(read(f.device('state.json')), entry(f, 3).payload);
  refuse(f);
});

for (const fault of ['missing head', 'signed older head', 'lost prior payload', 'foreign state']) {
  test(fault + ' prevents restart and repair', async t => {
    const f = fixture(t);
    await save(f, 1);
    const head = f.vault('head');
    const old = read(head);
    await save(f, 2);
    if (fault === 'missing head') fs.unlinkSync(head);
    if (fault === 'signed older head') fs.writeFileSync(head, old);
    if (fault === 'lost prior payload') fs.unlinkSync(f.vault('entry-2'));
    if (fault === 'foreign state') {
      const other = fixture(t, 'tablet', f.options);
      const foreign = await save(other, 1);
      assert.equal(restore(other.options, other.owner), true);
      fs.writeFileSync(f.device('state.json'), foreign);
    }
    refuse(f);
  });
}

test('same-generation repair retains signed A and AB and supports another save', async t => {
  const f = fixture(t);
  const a = await save(f, 1);
  const ab = await save(f, 2);
  const committed = image(f);
  assert.equal(restore(f.options, f.owner), true);
  assert.deepEqual(image(f), committed);
  refuse(f, { ...f.options, generation: 2 });
  fs.writeFileSync(f.device('state.json'), a);
  const stale = image(f);
  assert.throws(() => open(f.options, f.owner), denied);
  assert.deepEqual(image(f), stale);
  assert.equal(restore(f.options, f.owner), true);
  assert.deepEqual(read(f.device('state.json')), ab);
  assert.deepEqual(entry(f, 2).payload, a);
  assert.deepEqual(entry(f, 3).payload, ab);
  const repair = entry(f, 4);
  assert.deepEqual(repair.payload, ab);
  assert.deepEqual(read(f.vault('head')), repair.head);
  assert.equal(JSON.parse(repair.head)[0][3], createHash('sha256').update(a).digest('hex'));
  await save(f, 3);
  const client = open(f.options, f.owner);
  try {
    assert.deepEqual((await client.snapshot()).edits, rows([1, 2, 3]));
    assert.deepEqual(await client.changes(), []);
  } finally { client.close(); }
});
