import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openLocalDevice, openManagedLocalDevice as open,
  restoreManagedLocalDevice as restore } from '../modules/sync/local-device.mjs';

// The second argument of openLocalDevice is a fence, not an owner. A legacy device has neither.
const openLegacy = options => openLocalDevice(options);
const denied = { name: 'Error', message: 'Local device unavailable' };
const edit = text => ({
  kind: 'note', id: 71, base: 0, changeId: 'offline-' + text, body: { text },
});

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'managed-denial-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function pin(name) {
    const directory = join(root, name);
    mkdirSync(directory, { mode: 0o700 });
    const { dev, ino } = lstatSync(directory, { bigint: true });
    return { directory, directoryId: `${dev}:${ino}` };
  }
  let sends = 0;
  t.after(() => assert.equal(sends, 0));
  const options = {
    ...pin('device'), deviceId: 'phone', source: 'current', serverId: 'linux',
    storeId: 'journal', generation: 1,
    privateKey: generateKeyPairSync('ed25519').privateKey,
    serverKey: generateKeyPairSync('ed25519').publicKey,
    exchange() { sends++; throw new Error('offline'); },
  };
  const owner = { ...pin('recovery'), scopeId: 'enrollment-01', active: () => true };
  return { root, options, owner, state: join(options.directory, 'state.json') };
}

// Compare persistent evidence, excluding directory timestamps changed by transient leases.
function evidence(directory) {
  return readdirSync(directory).sort().map(name => {
    const path = join(directory, name);
    const info = lstatSync(path, { bigint: true });
    const { dev, ino, mode, mtimeNs, ctimeNs } = info;
    if (info.isDirectory()) return { path, dev, ino, mode, children: evidence(path) };
    assert.ok(info.isFile());
    return { path, dev, ino, mode, mtimeNs, ctimeNs, bytes: readFileSync(path) };
  });
}

function refuse(f, action) {
  const before = evidence(f.root);
  assert.throws(action, denied);
  assert.deepEqual(evidence(f.root), before);
}

function refuseBoth(f, options = f.options, owner = f.owner) {
  refuse(f, () => open(options, owner));
  refuse(f, () => restore(options, owner));
}

async function verify(f, opener = open) {
  const device = opener(f.options, f.owner);
  try {
    const { edits, since, blocked } = await device.snapshot();
    assert.equal(since, 0);
    assert.equal(blocked, false);
    assert.deepEqual(edits, ['A', 'B'].map(text => ({
      status: 'pending', delivery: { device: 'phone', source: 'current', ...edit(text) },
    })));
    assert.deepEqual(await device.changes(), []);
  } finally { device.close(); }
}

async function seed(t, opener = open) {
  const f = fixture(t);
  for (const text of ['A', 'B']) {
    const device = opener({ ...f.options, initialize: text === 'A' }, f.owner);
    try { assert.equal(await device.enqueue(edit(text)), 'pending'); }
    finally { device.close(); }
    f[text === 'A' ? 'a' : 'ab'] = readFileSync(f.state);
  }
  assert.notDeepEqual(f.a, f.ab);
  await verify(f, opener);
  return f;
}

test('only supervised restore can replace signed A with committed AB', async t => {
  const f = await seed(t);
  assert.equal(restore(f.options, f.owner), true);
  writeFileSync(f.state, f.a);
  refuse(f, () => open(f.options, f.owner));
  refuse(f, () => openLocalDevice(f.options));
  refuse(f, () => restore(f.options, { ...f.owner, active: () => false }));
  assert.equal(restore(f.options, f.owner), true);
  assert.deepEqual(readFileSync(f.state), f.ab);
  await verify(f);
});

test('legacy and managed devices cannot cross enrollment domains', async t => {
  const legacy = await seed(t, openLegacy);
  refuseBoth(legacy);
  refuse(legacy, () => open({ ...legacy.options, initialize: true }, legacy.owner));
  await verify(legacy, openLegacy);
  const f = await seed(t);
  refuse(f, () => openLocalDevice(f.options));
  refuseBoth(f, { ...f.options, initialize: true });
  await verify(f);
});

for (const [label, active] of [
  ['revoked', () => false], ['truthy', () => 1], ['asynchronous', async () => true],
  ['throwing', () => { throw new Error('private owner detail'); }],
]) {
  test(label + ' authority cannot enroll, reopen or restore', async t => {
    const empty = fixture(t);
    refuse(empty, () => open({ ...empty.options, initialize: true }, { ...empty.owner, active }));
    const f = await seed(t);
    refuseBoth(f, f.options, { ...f.owner, active });
  });
}

test('scope, pinned directories and signing identities are independently bound', async t => {
  const f = await seed(t);
  const other = fixture(t);
  for (const field of ['directoryId', 'privateKey', 'serverKey']) {
    refuseBoth(f, { ...f.options, [field]: other.options[field] });
  }
  refuseBoth(f, { ...f.options, deviceId: 'tablet' });
  refuseBoth(f, { ...f.options, generation: 2 });
  refuseBoth(f, f.options, { ...f.owner, scopeId: 'enrollment-02' });
  refuseBoth(f, f.options, { ...f.owner, directoryId: other.owner.directoryId });
  refuseBoth(f, f.options, { ...f.owner, directory: f.options.directory,
    directoryId: f.options.directoryId });
  const alias = join(other.root, 'alias');
  symlinkSync(f.owner.directory, alias);
  refuseBoth(f, f.options, { ...f.owner, directory: alias });
  await verify(f);
});

test('a second writer and restore cannot displace a live lease', async t => {
  const f = await seed(t);
  const device = open(f.options, f.owner);
  try {
    refuseBoth(f);
    assert.equal((await device.snapshot()).edits.length, 2);
  } finally { device.close(); }
  await verify(f);
});

for (const operation of ['open', 'restore', 'snapshot', 'changes', 'enqueue']) {
  test('authority expires during ' + operation, async t => {
    const f = await seed(t);
    let armed = false, checks = 0;
    const owner = { ...f.owner, active: () => !armed || ++checks === 1 };
    if (operation === 'open' || operation === 'restore') {
      if (operation === 'restore') writeFileSync(f.state, f.a);
      armed = true;
      refuse(f, () => (operation === 'open' ? open : restore)(f.options, owner));
    } else {
      const device = open(f.options, owner);
      try {
        armed = true;
        await assert.rejects(async () => operation === 'enqueue'
          ? device.enqueue(edit('C')) : device[operation](), denied);
        assert.ok(checks >= 2);
        assert.deepEqual(readFileSync(f.state), f.ab);
        await assert.rejects(async () => device.snapshot(), denied);
        await assert.rejects(async () => device.enqueue(edit('D')), denied);
        assert.deepEqual(readFileSync(f.state), f.ab);
      } finally { device.close(); }
    }
    assert.ok(checks >= 2);
  });
}

for (const target of ['device', 'recovery']) {
  test(target + ' interruption evidence blocks restart and restore', async t => {
    const f = await seed(t);
    const path = target === 'device' ? join(f.options.directory, '.next')
      : join(f.owner.directory, 'interrupted.tmp');
    writeFileSync(path, f.a, { flag: 'wx', mode: 0o600 });
    refuseBoth(f);
  });

  test(target + ' corruption cannot be silently repaired', async t => {
    const f = await seed(t);
    if (target === 'device') {
      const damaged = Buffer.from(f.ab);
      damaged[Math.floor(damaged.length / 2)] ^= 1;
      writeFileSync(f.state, damaged);
    } else {
      // Damage the backup without assuming a recovery naming or encoding scheme.
      let changed = 0;
      function corrupt(entries) {
        for (const entry of entries) {
          if (entry.children) corrupt(entry.children);
          else if (entry.bytes.length) {
            entry.bytes[0] ^= 1;
            writeFileSync(entry.path, entry.bytes);
            changed++;
          }
        }
      }
      corrupt(evidence(f.owner.directory));
      assert.ok(changed > 0);
      assert.deepEqual(readFileSync(f.state), f.ab);
    }
    refuseBoth(f);
  });
}

test('revocation after the append guard reads AB prevents publication', async t => {
  const f = await seed(t);
  let active = true;
  const owner = { ...f.owner, active: () => active };
  const device = open(f.options, owner);
  try {
    const { edits } = await device.snapshot();
    const before = evidence(f.root);
    await assert.rejects(async () => device.enqueue(edit('C'), {
      rows: edits,
      authorize() { active = false; return true; },
    }), denied);
    assert.equal(active, false);
    assert.deepEqual(evidence(f.root), before);
  } finally { device.close(); }
  refuseBoth(f, f.options, owner);
});
