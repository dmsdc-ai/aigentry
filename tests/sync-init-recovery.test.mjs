import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDeviceSync } from '../apps/server/device-sync.mjs';
import { openJournal } from '../modules/sync/journal.mjs';
import { openLocalDevice } from '../modules/sync/local-device.mjs';

const cli = fileURLToPath(new URL('../bin/aigentry.js', import.meta.url));
const first = { initialize: true };
const empty = { pending: 0, blocked: false, since: 0, changes: 0 };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const keys = () => generateKeyPairSync('ed25519', {
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

function fixture(t, server) {
  const work = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'sync-init-')));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const root = join(work, 'root');
  fs.mkdirSync(root, { mode: 0o700 });
  const { dev, ino } = fs.statSync(root, { bigint: true });
  const scope = { directoryId: String(dev) + ':' + String(ino),
    serverId: 'desktop', storeId: 'journal', generation: 1 };
  const host = keys(), phone = keys();
  const device = { deviceId: 'phone', source: 'current' };
  const config = server ? { ...scope, privateKey: host.privateKey, devices: [
    { ...device, publicKey: phone.publicKey },
    { deviceId: 'tablet', source: 'current', publicKey: keys().publicKey },
  ] } : { ...scope, ...device, privateKey: phone.privateKey, serverKey: host.publicKey };
  return { work, root, config, server, journal: join(root, 'device-sync') };
}

// Only the synthetic CLI child imports this hook.
function preload(point) {
  return 'data:text/javascript,' + encodeURIComponent(`
    import fs from 'node:fs';
    import { join } from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    const point = ${JSON.stringify(point)};
    const target = join(process.cwd(), 'root', point);
    const { openSync, fsyncSync, renameSync } = fs;
    let marker, fired = false;
    function fail() {
      fired = true;
      fs.writeFileSync(join(process.cwd(), 'hit'), point, { flag: 'wx', mode: 0o600 });
      throw Object.assign(new Error('synthetic interruption'), { code: 'EIO' });
    }
    fs.openSync = (path, ...args) => {
      const fd = openSync(path, ...args);
      if (path === target && point.startsWith('.')) marker = fd;
      return fd;
    };
    fs.fsyncSync = fd => {
      if (!fired && fd === marker) fail();
      return fsyncSync(fd);
    };
    fs.renameSync = (from, to) => {
      if (!fired && to === target) fail();
      return renameSync(from, to);
    };
    syncBuiltinESMExports();
  `);
}

async function peer(f, options = {}, { point, refuse = false, edit } = {}) {
  const runtime = point ? ['--import', preload(point)] : [];
  const op = f.server ? 'serve' : edit ? 'enqueue' : 'status';
  const child = spawn(process.execPath, [...runtime, cli, 'peer', op, '--dir', f.root], {
    cwd: f.work, env: { HOME: f.work, TMPDIR: f.work }, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  let out = '', err = '', failure;
  child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk; });
  for (const stream of [child, ...child.stdio]) stream.on('error', error => { failure = error; });
  const done = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  child.stdio[3].end(JSON.stringify({ ...f.config, ...options }));
  child.stdin.end(edit && JSON.stringify(edit));
  const result = await done;
  assert.ifError(failure);
  if (point) assert.equal(fs.readFileSync(join(f.work, 'hit'), 'utf8'), point);
  assert.deepEqual(result, { code: refuse ? 1 : 0, signal: null }, point || op);
  assert.ok(err === (refuse ? '  aigentry peer: operation refused\n' : ''), 'unexpected diagnostic');
  if (refuse || f.server) assert.ok(out === '', 'unexpected peer output');
  else {
    assert.ok(out.endsWith('\n') && !out.includes('PRIVATE KEY'));
    assert.deepEqual(JSON.parse(out), edit ? { status: 'pending' } : empty);
  }
}

function snapshot(path) {
  const stat = fs.lstatSync(path, { bigint: true });
  assert.ok(stat.isDirectory() || stat.isFile());
  return [stat.dev, stat.ino, stat.mode, stat.isFile() ? hash(fs.readFileSync(path)) :
    fs.readdirSync(path).sort().map(name => [name, snapshot(join(path, name))])];
}

async function fenced(f, override = {}) {
  const before = snapshot(f.root);
  for (const mode of [{}, first]) {
    await peer(f, { ...override, ...mode }, { refuse: true });
    assert.deepEqual(snapshot(f.root), before, 'refusal changed protected state');
  }
}

function registry(f, count) {
  const journal = openJournal(f.journal, undefined, 'existing');
  const rows = journal.read().devices;
  assert.equal(journal.head(), count);
  assert.equal(Object.keys(rows).length, count);
  for (const { deviceId, source, publicKey } of f.config.devices.slice(0, count)) {
    const row = rows['d:' + deviceId];
    assert.equal(row.deviceId, deviceId);
    assert.equal(row.source, source);
    assert.equal(row.spkiSha256, hash(createPublicKey(publicKey).export({ type: 'spki', format: 'der' })));
    assert.equal(row.status, 'approved');
    assert.equal(row.quarantined, false);
  }
}

async function interrupt(f, point) {
  await peer(f, first, { point, refuse: true });
  if (point === 'device-sync/change-2') registry(f, 1);
  if (point === 'device-sync/change-1') {
    assert.ok(fs.statSync(f.journal).isDirectory());
    assert.equal(fs.existsSync(join(f.journal, 'change-1')), false);
  }
  if (!f.server) assert.equal(fs.existsSync(join(f.root, 'state.json')), false);
}

for (const [server, point] of [
  [false, '.initialized'], [false, 'state.json'], [true, '.device-sync.lease'],
  [true, 'device-sync/change-1'], [true, 'device-sync/change-2'],
]) {
  test('first use resumes after EIO at ' + point, async t => {
    const f = fixture(t, server);
    await interrupt(f, point);
    const slot = join(f.journal, 'change-1');
    const prefix = point.endsWith('change-2') && snapshot(slot);
    await peer(f, first);
    if (prefix) assert.deepEqual(snapshot(slot), prefix);
    if (server) registry(f, 2);
    const recovered = snapshot(f.root);
    await peer(f);
    assert.deepEqual(snapshot(f.root), recovered);
    await peer(f, first, { refuse: true });
    assert.deepEqual(snapshot(f.root), recovered);
  });
}

test('interrupted device refuses replacement signing and server keys', async t => {
  const f = fixture(t, false);
  await interrupt(f, 'state.json');
  await fenced(f, { privateKey: keys().privateKey });
  await fenced(f, { serverKey: keys().publicKey });
});

for (const index of [0, 1]) {
  test('partial registry refuses replacement key at index ' + index, async t => {
    const f = fixture(t, true);
    await interrupt(f, 'device-sync/change-2');
    const devices = structuredClone(f.config.devices);
    devices[index].publicKey = keys().publicKey;
    await fenced(f, { devices });
    registry(f, 1);
  });
}

for (const server of [false, true]) {
  const side = server ? 'server' : 'device';
  test(side + ' refuses to recreate lost established state', async t => {
    const f = fixture(t, server);
    await peer(f, first);
    await peer(f);
    if (server) {
      registry(f, 2);
      fs.renameSync(join(f.journal, 'change-2'), join(f.work, 'saved'));
      registry(f, 1);
    } else {
      await peer(f, {}, { edit: { kind: 'task', id: 77, changeId: 'stable-77',
        base: 0, body: { title: 'Synthetic pending edit' } } });
      fs.renameSync(join(f.root, 'state.json'), join(f.work, 'saved'));
    }
    await fenced(f);
  });

  test(side + ' refuses contenders while a real owner holds the lease', async t => {
    const f = fixture(t, server);
    await peer(f, first);
    const { directoryId, devices, privateKey, serverKey } = f.config;
    const owner = server
      ? createDeviceSync(f.root, { devices }, { directoryId, initialize: false })
      : openLocalDevice({ ...f.config, directory: f.root,
        privateKey: createPrivateKey(privateKey), serverKey: createPublicKey(serverKey) });
    try {
      assert.ok(fs.readdirSync(f.root).some(name => server ? name === '.device-sync.lease'
        : name.startsWith('.writer-' + process.pid + '-')));
      await fenced(f);
      if (!server) assert.deepEqual((await owner.snapshot()).edits, []);
    } finally { owner.close(); }
    await peer(f);
    if (server) registry(f, 2);
  });
}
