import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
  rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import * as api from '../modules/sync/local-device.mjs';

const edits = ['A', 'B', 'C'].map(text => ({
  kind: 'note', id: 71, base: 0, changeId: 'offline-' + text, body: { text },
}));

function pin(parent, prefix) {
  const directory = mkdtempSync(join(parent, prefix));
  const { dev, ino } = lstatSync(directory, { bigint: true });
  return { directory, directoryId: `${dev}:${ino}` };
}

function session({ device, recovery, signing, verifier }) {
  let sends = 0;
  const options = {
    ...device, deviceId: 'phone', source: 'current', serverId: 'linux',
    storeId: 'journal', generation: 1,
    privateKey: createPrivateKey(signing), serverKey: createPublicKey(verifier),
    exchange() { sends++; throw new Error('offline'); },
  };
  const owner = { ...recovery, active: () => true };
  return { options, owner, offline: () => assert.equal(sends, 0) };
}

async function commit(open, edit) {
  const handle = open();
  try {
    assert.equal(await handle.enqueue(edit), 'pending');
  } finally {
    handle.close();
  }
}

async function verify(open, count) {
  const handle = open();
  try {
    const { since, blocked, edits: rows } = await handle.snapshot();
    assert.equal(since, 0);
    assert.equal(blocked, false);
    assert.deepEqual(rows, edits.slice(0, count).map(edit => ({
      status: 'pending', delivery: { device: 'phone', source: 'current', ...edit },
    })));
    assert.deepEqual(await handle.changes(), []);
  } finally {
    handle.close();
  }
}

// Only the writer process sees the original publication handles. Pass synthetic
// keys over stdin and keep the saved A outside both pinned directories.
async function writeAB() {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const { options, owner, offline } = session(input);
  const open = initialize => input.managed
    ? api.openManagedLocalDevice({ ...options, initialize }, owner)
    : api.openLocalDevice({ ...options, initialize });
  await commit(() => open(true), edits[0]);
  writeFileSync(input.saved, readFileSync(join(options.directory, 'state.json')),
    { flag: 'wx', mode: 0o600 });
  await commit(() => open(false), edits[1]);
  offline();
}

function evidence(directory) {
  return readdirSync(directory).sort().map(name => {
    const path = join(directory, name);
    const stat = lstatSync(path, { bigint: true });
    const { dev, ino, mode, mtimeNs, ctimeNs } = stat;
    assert.ok(stat.isDirectory() || stat.isFile());
    return [name, dev, ino, mode, stat.isDirectory()
      ? evidence(path) : [mtimeNs, ctimeNs, readFileSync(path)]];
  });
}

function refusal(action) {
  assert.throws(action, error =>
    error instanceof Error && error.message === 'Local device unavailable');
}

function fixture(t, managed) {
  if (managed) {
    assert.equal(typeof api.openManagedLocalDevice, 'function', 'missing managed open');
    assert.equal(typeof api.restoreManagedLocalDevice, 'function', 'missing managed restore');
  }
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'managed-recovery-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = {
    managed, saved: join(root, 'saved-A'),
    device: pin(root, 'device-'),
    recovery: { ...pin(root, 'recovery-'), scopeId: 'enrollment-01' },
    signing: generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }),
    verifier: generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }),
  };
  return input;
}

async function exercise(t, managed) {
  const input = fixture(t, managed);
  const root = dirname(input.device.directory);
  const writer = new URL('?writer', import.meta.url);
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval',
    `await import(${JSON.stringify(writer.href)})`], {
    input: JSON.stringify(input), stdio: ['pipe', 'ignore', 'ignore'],
  });
  assert.equal(child.status, 0, 'offline writer failed before restart');

  const { options, owner, offline } = session(input);
  const direct = () => api.openLocalDevice(options);
  const supervised = () => api.openManagedLocalDevice(options, owner);
  const restore = () => api.restoreManagedLocalDevice(options, owner);
  const open = managed ? supervised : direct;
  const state = join(options.directory, 'state.json');
  const a = readFileSync(input.saved);
  const ab = readFileSync(state);
  assert.ok(!a.equals(ab));
  await verify(open, 2);
  assert.ok(readFileSync(state).equals(ab));
  offline();

  if (managed) {
    const before = evidence(root);
    refusal(direct);
    refusal(() => api.openManagedLocalDevice(options, { ...owner, active: () => false }));
    refusal(() => api.restoreManagedLocalDevice(options, { ...owner, scopeId: 'enrollment-02' }));
    assert.ok(isDeepStrictEqual(before, evidence(root)), 'denial changed current evidence');
    assert.equal(restore(), true);
    assert.ok(readFileSync(state).equals(ab));
    await verify(open, 2);
  }

  writeFileSync(state, a);
  assert.ok(readFileSync(state).equals(a));
  const before = evidence(root);
  let handle, failure;
  try {
    handle = open();
  } catch (error) {
    failure = error;
  }
  const admissions = Number(handle !== undefined);
  t.diagnostic(`${managed ? 'managed' : 'ordinary'} stale admissions=${admissions}/1 (lower is better)`);
  handle?.close();
  assert.ok(isDeepStrictEqual(before, evidence(root)), 'stale probe changed evidence');
  offline();

  if (!managed) {
    assert.equal(admissions, 1, 'prior process baseline changed, remeasure');
    assert.equal(failure, undefined);
    await verify(direct, 1);
    offline();
    return;
  }

  assert.equal(admissions, 0);
  assert.ok(failure instanceof Error && failure.message === 'Local device unavailable');
  refusal(direct);
  refusal(() => api.restoreManagedLocalDevice(options, { ...owner, active: () => false }));
  assert.ok(isDeepStrictEqual(before, evidence(root)), 'denial changed stale evidence');
  assert.equal(restore(), true);
  assert.ok(readFileSync(state).equals(ab), 'restore did not publish exact AB');
  offline();
  refusal(direct);
  await verify(supervised, 2);
  await commit(supervised, edits[2]);
  assert.ok(!readFileSync(state).equals(ab));
  await verify(supervised, 3);
  offline();
}

// Match payloads by filesystem identity even when the reader uses descriptors.
function revokedScan(action, entries) {
  const { readFileSync: read, openSync: open } = fs;
  let first, extraReads = 0, writeOpens = 0, result, failure;
  try {
    fs.openSync = (path, flags, ...args) => {
      const { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC } = fs.constants;
      if (typeof flags === 'string' ? /[wa+]/.test(flags)
        : flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC)) writeOpens++;
      return open(path, flags, ...args);
    };
    fs.readFileSync = (file, ...args) => {
      const { dev, ino } = typeof file === 'number'
        ? fs.fstatSync(file, { bigint: true }) : fs.statSync(file, { bigint: true });
      const name = entries.get(`${dev}:${ino}`);
      const bytes = read(file, ...args);
      if (name) {
        if (first) extraReads++;
        else first = name;
      }
      return bytes;
    };
    syncBuiltinESMExports();
    try {
      result = action(() => first === undefined);
    } catch (error) {
      failure = error;
    }
  } finally {
    fs.readFileSync = read;
    fs.openSync = open;
    syncBuiltinESMExports();
  }
  return { first, extraReads, writeOpens, result, failure };
}

async function scanRecovery(t, mode, action) {
  const { options, owner, offline } = session(fixture(t, true));
  const open = () => api.openManagedLocalDevice(options, owner);
  const state = join(options.directory, 'state.json');
  const writer = api.openManagedLocalDevice({ ...options, initialize: true }, owner);
  let stale;
  try {
    for (const text of 'ABCDEFG') {
      const edit = { ...edits[0], changeId: 'offline-' + text, body: { text } };
      assert.equal(await writer.enqueue(edit), 'pending');
      if (text === 'A') stale = readFileSync(state);
    }
  } finally {
    writer.close();
  }
  const latest = readFileSync(state);
  const entries = new Map();
  for (const name of readdirSync(owner.directory).filter(name => /^entry-\d+$/.test(name))) {
    const { dev, ino } = lstatSync(join(owner.directory, name), { bigint: true });
    entries.set(`${dev}:${ino}`, name);
  }
  const root = dirname(options.directory);
  const before = evidence(root);
  const { first, extraReads, writeOpens, result, failure } =
    revokedScan(active => action(options, { ...owner, active }), entries);
  t.diagnostic(`managed ${mode} entries=${entries.size} revokedAfter=${first ?? 'none'} ` +
    `extraHistoryPayloadReads=${extraReads} writeOpens=${writeOpens} refused=${failure instanceof Error}`);
  result?.close?.();
  assert.equal(entries.size, 8);
  assert.equal(first, 'entry-1');
  assert.equal(result, undefined);
  assert.ok(failure instanceof Error && failure.message === 'Local device unavailable');
  assert.equal(writeOpens, 0);
  assert.ok(isDeepStrictEqual(before, evidence(root)), 'revocation changed files or left a lease');
  const recovered = open();
  try {
    assert.deepEqual((await recovered.snapshot()).edits.map(row => row.delivery.changeId),
      Array.from('ABCDEFG', text => 'offline-' + text));
  } finally {
    recovered.close();
  }
  assert.equal(api.restoreManagedLocalDevice(options, owner), true);
  assert.ok(isDeepStrictEqual(before, evidence(root)), 'current recovery changed evidence');
  assert.ok(!latest.equals(stale));
  writeFileSync(state, stale);
  refusal(open);
  assert.equal(api.restoreManagedLocalDevice(options, owner), true);
  assert.ok(readFileSync(state).equals(latest), 'repair did not restore latest bytes');
  open().close();
  offline();
  assert.equal(extraReads, 0, 'history payload read after revocation');
}

if (new URL(import.meta.url).search === '?writer') {
  await writeAB();
} else {
  test('ordinary same-version control measures the signed A downgrade', t => exercise(t, false));
  test('managed calls cannot adopt an ordinary signed root', async t => {
    const input = fixture(t, true);
    const { options, owner, offline } = session(input);
    await commit(() => api.openLocalDevice({ ...options, initialize: true }), edits[0]);
    const root = dirname(options.directory);
    const before = evidence(root);
    refusal(() => api.openManagedLocalDevice(options, owner));
    refusal(() => api.openManagedLocalDevice({ ...options, initialize: true }, owner));
    refusal(() => api.restoreManagedLocalDevice(options, owner));
    assert.ok(isDeepStrictEqual(before, evidence(root)), 'ordinary evidence changed');
    await verify(() => api.openLocalDevice(options), 1);
    offline();
  });
  test('managed restart rejects A and explicitly restores AB before C', t => exercise(t, true));
  test('managed open stops reading history on revocation', t =>
    scanRecovery(t, 'open', api.openManagedLocalDevice));
  test('managed restore stops reading history on revocation', t =>
    scanRecovery(t, 'restore', api.restoreManagedLocalDevice));
}
