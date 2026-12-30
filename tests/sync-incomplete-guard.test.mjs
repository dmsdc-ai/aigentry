import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openJournal } from '../modules/sync/journal.mjs';

const cli = fileURLToPath(new URL('../bin/aigentry.js', import.meta.url));
const first = { initialize: true };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const keys = () => generateKeyPairSync('ed25519', {
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

function fixture(t, mixed = false) {
  const work = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'sync-init-')));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const root = join(work, 'root');
  fs.mkdirSync(root, { mode: 0o700 });
  const scope = { directoryId: directoryId(root),
    serverId: 'desktop', storeId: 'journal', generation: 1 };
  const host = keys(), phone = keys();
  const device = { deviceId: 'phone', source: 'current' };
  const config = { ...scope, privateKey: host.privateKey, devices: [
    { ...device, publicKey: phone.publicKey },
    { deviceId: 'tablet', source: 'current', publicKey: keys().publicKey },
  ] };
  if (mixed) config.devices.push({
    deviceId: 'watch', source: 'current', publicKey: keys().publicKey, revoked: true,
  });
  return { work, root, config, journal: join(root, 'device-sync') };
}

// Only the synthetic CLI child imports this hook.
function preload(point) {
  return 'data:text/javascript,' + encodeURIComponent(`
    import fs from 'node:fs';
    import { join } from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    const point = ${JSON.stringify(point)};
    const target = join(process.cwd(), 'root', point);
    const { renameSync } = fs;
    let fired = false;
    function fail() {
      fired = true;
      fs.writeFileSync(join(process.cwd(), 'hit'), point, { flag: 'wx', mode: 0o600 });
      throw Object.assign(new Error('synthetic interruption'), { code: 'EIO' });
    }
    fs.renameSync = (from, to) => {
      if (!fired && to === target) fail();
      return renameSync(from, to);
    };
    syncBuiltinESMExports();
  `);
}

async function peer(f, options = {}, { point, refuse = false } = {}) {
  const runtime = point ? ['--import', preload(point)] : [];
  const op = 'serve';
  const child = spawn(process.execPath, [...runtime, cli, 'peer', op, '--dir', f.root], {
    cwd: f.work, env: { HOME: f.work, TMPDIR: f.work }, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  let out = '', err = '', failure;
  child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk; });
  for (const stream of [child, ...child.stdio]) stream.on('error', error => { failure = error; });
  const done = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  child.stdio[3].end(JSON.stringify({ ...f.config, ...options }));
  child.stdin.end();
  const result = await done;
  assert.ifError(failure);
  if (point) assert.equal(fs.readFileSync(join(f.work, 'hit'), 'utf8'), point);
  assert.deepEqual(result, { code: refuse ? 1 : 0, signal: null }, point || op);
  assert.ok(err === (refuse ? '  aigentry peer: operation refused\n' : ''), 'unexpected diagnostic');
  assert.ok(out === '', 'unexpected peer output');
}

function snapshot(path) {
  const stat = fs.lstatSync(path, { bigint: true });
  assert.ok(stat.isDirectory() || stat.isFile());
  return [stat.dev, stat.ino, stat.mode, stat.isFile() ? hash(fs.readFileSync(path)) :
    fs.readdirSync(path).sort().map(name => [name, snapshot(join(path, name))])];
}

async function refused(f, options) {
  const before = snapshot(f.work);
  await peer(f, options, { refuse: true });
  assert.deepEqual(snapshot(f.work), before, 'refusal changed protected state');
}

const directoryId = path => {
  const { dev, ino } = fs.statSync(path, { bigint: true });
  return dev + ':' + ino;
};

function verifyRegistry(f, count) {
  const journal = openJournal(f.journal, undefined, 'existing');
  const { devices, quarantine } = journal.read();
  const ordered = [...f.config.devices].sort((a, b) => Number(!!b.revoked) - Number(!!a.revoked));
  assert.equal(journal.head(), count);
  assert.equal(Object.keys(devices).length, count);
  for (const { deviceId, source, publicKey, revoked = false } of ordered.slice(0, count)) {
    const row = devices['d:' + deviceId];
    assert.equal(row.deviceId, deviceId);
    assert.equal(row.source, source);
    assert.equal(row.spkiSha256, hash(createPublicKey(publicKey).export({ type: 'spki', format: 'der' })));
    assert.equal(row.status, revoked ? 'revoked' : 'approved');
    assert.equal(row.quarantined, revoked);
    if (revoked) assert.ok(quarantine.some(q => q.deviceId === deviceId && q.reason === 'revoked'));
  }
}

async function interrupt(f) {
  const slot = f.config.devices.length;
  const point = 'device-sync/change-' + slot;
  await peer(f, first, { point, refuse: true });
  assert.equal(fs.existsSync(join(f.root, point)), false);
  verifyRegistry(f, slot - 1);
}

test('guard: mixed interruption refuses existing mode with only the approved prefix', async t => {
  const f = fixture(t, true);
  await interrupt(f);
  // The watch denial committed before the phone. The tablet never committed.
  await refused(f, { devices: f.config.devices.slice(0, 1) });
  verifyRegistry(f, 2);
});

test('guard: approved interruption refuses existing prefix after receipt loss alone', async t => {
  const f = fixture(t);
  await interrupt(f);
  const prefix = { devices: f.config.devices.slice(0, 1) };
  const receipt = join(f.root, '.peer-init');
  assert.equal(fs.lstatSync(receipt).size, 64);
  await refused(f, prefix);
  const journal = snapshot(f.journal);
  fs.unlinkSync(receipt);
  assert.deepEqual(snapshot(f.journal), journal);
  await refused(f, prefix);
  verifyRegistry(f, 1);
});

for (const mixed of [false, true]) {
  test('guard: exact initialized registry reopens, mixed=' + mixed, async t => {
    const f = fixture(t, mixed);
    await peer(f, first);
    verifyRegistry(f, f.config.devices.length);
    const before = snapshot(f.root);
    await peer(f);
    assert.deepEqual(snapshot(f.root), before);
    await refused(f, first);
  });
}

for (const [label, change] of [
  ['order', devices => devices.reverse()],
  ['pending identity', devices => { devices[1].deviceId = 'watch'; }],
  ['committed key', devices => { devices[0].publicKey = keys().publicKey; }],
]) {
  test('guard: interrupted registry rejects changed ' + label, async t => {
    const f = fixture(t);
    await interrupt(f);
    const devices = structuredClone(f.config.devices);
    change(devices);
    await refused(f, { devices });
    await refused(f, { ...first, devices });
    await peer(f, first);
    verifyRegistry(f, 2);
    await peer(f);
  });
}
