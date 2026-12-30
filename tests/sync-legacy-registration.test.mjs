import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openJournal } from '../modules/sync/journal.mjs';

import { createDeviceSync } from '../apps/server/device-sync.mjs';

const cli = fileURLToPath(new URL('../bin/aigentry.js', import.meta.url));
const first = { initialize: true };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const keys = () => generateKeyPairSync('ed25519', {
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

function fixture(t) {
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
  assert.equal(journal.head(), count);
  assert.equal(Object.keys(devices).length, count);
  for (const { deviceId, source, publicKey } of f.config.devices.slice(0, count)) {
    const row = devices['d:' + deviceId];
    assert.equal(row.deviceId, deviceId);
    assert.equal(row.source, source);
    assert.equal(row.spkiSha256, hash(createPublicKey(publicKey).export({ type: 'spki', format: 'der' })));
    assert.equal(row.status, 'approved');
    assert.equal(row.quarantined, false);
  }
  assert.deepEqual(quarantine, []);
}

async function interrupt(f) {
  const slot = f.config.devices.length;
  const point = 'device-sync/change-' + slot;
  await peer(f, first, { point, refuse: true });
  assert.equal(fs.existsSync(join(f.root, point)), false);
  verifyRegistry(f, slot - 1);
}

test('legacy journal accepts a pinned subset and refuses repinning or new enrollment', async t => {
  const f = fixture(t);
  const [phone, tablet] = f.config.devices;
  // Original server API writes through createJournaledCoordinator without a scoped marker.
  createDeviceSync(f.root, { devices: f.config.devices }).close();
  assert.deepEqual(fs.readdirSync(f.root), ['device-sync']);
  verifyRegistry(f, 2);
  const before = snapshot(f.root);
  await peer(f, { devices: [phone] });
  assert.deepEqual(snapshot(f.root), before);

  await refused(f, { devices: [{ ...phone, publicKey: keys().publicKey }] });
  await refused(f, { devices: [{ ...phone, publicKey: tablet.publicKey }] });
  const watch = { ...phone, deviceId: 'watch', publicKey: keys().publicKey };
  await refused(f, { devices: [phone, watch] });
  await refused(f, { ...first, devices: [phone, watch] });
  await peer(f, { devices: [tablet] });
  assert.deepEqual(snapshot(f.root), before);
  verifyRegistry(f, 2);
});

const proofs = ['.device-sync.enrolling', '.peer-init'];
for (const lost of proofs) {
  test('interrupted enrollment cannot reopen a legacy subset or resume after losing only ' + lost, async t => {
    const f = fixture(t);
    await interrupt(f);
    assert.deepEqual(fs.readdirSync(f.root).sort(), [...proofs, 'device-sync']);
    for (const name of proofs) assert.equal(fs.lstatSync(join(f.root, name)).size, 64);
    const prefix = { devices: [f.config.devices[0]] };
    await refused(f, prefix);
    const retained = join(f.root, proofs.find(name => name !== lost));
    const proof = snapshot(retained);
    const journal = snapshot(f.journal);
    fs.unlinkSync(join(f.root, lost));
    assert.deepEqual(snapshot(retained), proof);
    assert.deepEqual(snapshot(f.journal), journal);

    await refused(f, prefix);
    await refused(f, { ...first, ...prefix });
    await refused(f, first);
    verifyRegistry(f, 1);
  });
}
