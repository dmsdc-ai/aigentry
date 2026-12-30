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
  const scope = { directoryId: directoryId(root),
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

async function peer(f, options = {}, { point, refuse = false, edit, pending = 0 } = {}) {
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
    assert.deepEqual(JSON.parse(out), edit ? { status: 'pending' } : { ...empty, pending });
  }
}

function snapshot(path) {
  const stat = fs.lstatSync(path, { bigint: true });
  assert.ok(stat.isDirectory() || stat.isFile());
  return [stat.dev, stat.ino, stat.mode, stat.isFile() ? hash(fs.readFileSync(path)) :
    fs.readdirSync(path).sort().map(name => [name, snapshot(join(path, name))])];
}

async function fenced(f, override = {}) {
  const before = snapshot(f.work);
  for (const mode of [{}, first]) {
    await peer(f, { ...override, ...mode }, { refuse: true });
    assert.deepEqual(snapshot(f.work), before, 'refusal changed protected state');
  }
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

async function interrupt(f, slot = 2) {
  const point = f.server ? 'device-sync/change-' + slot : 'state.json';
  await peer(f, first, { point, refuse: true });
  assert.equal(fs.existsSync(join(f.root, point)), false);
  if (f.server) verifyRegistry(f, slot - 1);
  else assert.ok(fs.statSync(join(f.root, '.initialized')).size > 0);
}

for (const [label, change] of [
  ['omit suffix', c => c.devices.pop()],
  ['extend list', c => c.devices.push({ deviceId: 'watch', source: 'current', publicKey: keys().publicKey })],
  ['reverse list', c => c.devices.reverse()],
  ['rename pending device', c => { c.devices[1].deviceId = 'watch'; }],
  ['change pending source', c => { c.devices[1].source = 'legacy'; }],
  ['revoke pending device', c => { c.devices[1].revoked = true; }],
  ['replace server signer', c => { c.privateKey = keys().privateKey; }],
]) {
  test('partial registry refuses to ' + label, async t => {
    const f = fixture(t, true);
    await interrupt(f);
    const other = structuredClone(f.config);
    change(other);
    await fenced(f, other);
    verifyRegistry(f, 1);
  });
}

test('retry preserves revoked and approved slots and appends only the missing device', async t => {
  const f = fixture(t, true);
  f.config.devices.push({ deviceId: 'watch', source: 'current', publicKey: keys().publicKey, revoked: true });
  await interrupt(f, 3);
  const slots = [1, 2].map(n => join(f.journal, 'change-' + n));
  const prefix = slots.map(snapshot);
  const devices = structuredClone(f.config.devices);
  devices[2].revoked = false;
  await fenced(f, { devices });
  await peer(f, first);
  verifyRegistry(f, 3);
  assert.deepEqual(slots.map(snapshot), prefix);
  const ready = snapshot(f.root);
  await peer(f);
  await peer(f, first, { refuse: true });
  assert.deepEqual(snapshot(f.root), ready);
});

for (const server of [true, false]) {
  const side = server ? 'server' : 'device';
  const overrides = { serverId: 'other', storeId: 'other', generation: 2 };
  if (!server) Object.assign(overrides, { deviceId: 'tablet', source: 'legacy' });
  for (const [field, value] of Object.entries(overrides)) {
    test(side + ' interrupted initialization rejects replacement ' + field, async t => {
      const f = fixture(t, server);
      await interrupt(f);
      await fenced(f, { [field]: value });
    });
  }

  test(side + ' rejects transplanted contents even with an updated directory pin', async t => {
    const f = fixture(t, server);
    await interrupt(f);
    const old = join(f.work, 'original');
    fs.renameSync(f.root, old);
    fs.mkdirSync(f.root, { mode: 0o700 });
    for (const name of fs.readdirSync(old)) fs.renameSync(join(old, name), join(f.root, name));
    const pin = directoryId(f.root);
    assert.notEqual(pin, f.config.directoryId);
    await fenced(f);
    await fenced(f, { directoryId: pin });
  });

  test(side + ' leaves unexplained root entries intact', async t => {
    const f = fixture(t, server);
    await interrupt(f);
    fs.writeFileSync(join(f.root, 'unexpected'), 'prior data', { flag: 'wx', mode: 0o600 });
    await fenced(f);
  });
}

test('an interrupted device refuses a malformed staged snapshot', async t => {
  const f = fixture(t, false);
  await interrupt(f);
  fs.writeFileSync(join(f.root, '.next'), '{"signature":', { mode: 0o600 });
  await fenced(f);
});

test('an interrupted registry refuses a corrupt committed entry', async t => {
  const f = fixture(t, true);
  await interrupt(f);
  const entry = join(f.journal, 'change-1', 'entry');
  assert.ok(fs.statSync(entry).size > 0);
  fs.appendFileSync(entry, '!');
  await fenced(f);
});

test('an interrupted registry preserves an unexpected noncontiguous slot', async t => {
  const f = fixture(t, true);
  await interrupt(f);
  fs.cpSync(join(f.journal, 'change-1'), join(f.journal, 'change-3'), { recursive: true });
  await fenced(f);
});

for (const loss of ['missing journal', 'empty journal', 'missing state', 'missing marker']) {
  test('established store survives refusal after ' + loss, async t => {
    const f = fixture(t, loss.endsWith('journal'));
    await peer(f, first);
    if (f.server) verifyRegistry(f, 2);
    else {
      await peer(f, {}, { edit: { kind: 'task', id: 77, changeId: 'prior-77',
        base: 0, body: { title: 'Keep this pending edit' } } });
      await peer(f, {}, { pending: 1 });
    }
    const before = snapshot(f.root);
    const path = f.server ? f.journal : join(f.root, loss === 'missing state' ? 'state.json' : '.initialized');
    const saved = join(f.work, 'saved');
    fs.renameSync(path, saved);
    if (loss === 'empty journal') fs.mkdirSync(path, { mode: 0o700 });
    await fenced(f);
    if (loss === 'empty journal') fs.rmdirSync(path);
    fs.renameSync(saved, path);
    assert.deepEqual(snapshot(f.root), before);
    await peer(f, {}, { pending: 1 });
    if (f.server) verifyRegistry(f, 2);
    assert.deepEqual(snapshot(f.root), before);
  });
}

test("partial registry rejects reordering only the unwritten suffix", async t => {
  const f = fixture(t, true);
  f.config.devices.push({ deviceId: "watch", source: "current", publicKey: keys().publicKey });
  await interrupt(f);
  const [phone, tablet, watch] = f.config.devices;
  await fenced(f, { devices: [phone, watch, tablet] });
  verifyRegistry(f, 1);
});

test("partial registry refuses a replayable slot with a different device pin", async t => {
  const f = fixture(t, true);
  const donor = fixture(t, true);
  await interrupt(f);
  await interrupt(donor);
  const slot = join(f.journal, "change-1");
  fs.renameSync(slot, join(f.work, "original"));
  // Move the verified registration intact so umask cannot change its private modes.
  fs.renameSync(join(donor.journal, "change-1"), slot);
  const pin = device => hash(createPublicKey(device.publicKey).export({ type: "spki", format: "der" }));
  assert.notEqual(pin(donor.config.devices[0]), pin(f.config.devices[0]));
  verifyRegistry({ ...f, config: donor.config }, 1);
  await fenced(f);
});
