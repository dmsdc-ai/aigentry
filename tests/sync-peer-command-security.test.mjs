import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, rmSync, renameSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const root = realpathSync(process.cwd());
const marker = 'synthetic-boundary-canary';
function directoryId(dir) {
  const { dev, ino } = statSync(dir, { bigint: true });
  return String(dev) + ':' + String(ino);
}

function keys(type = 'ed25519') {
  const pair = generateKeyPairSync(type);
  return {
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }),
  };
}
const phone = keys(), host = keys(), wrong = keys('x25519');
const scope = { serverId: 'desktop', storeId: 'journal-1', generation: 1 };
const identity = { deviceId: 'phone', source: 'current' };
const clientKeys = { ...scope, ...identity, privateKey: phone.privateKey, serverKey: host.publicKey };
const device = { ...identity, publicKey: phone.publicKey };
const serverKeys = { ...scope, privateKey: host.privateKey, devices: [device] };
const edit = { kind: 'note', id: 1, base: 0, body: { title: marker }, changeId: 'edit-1' };
const json = JSON.stringify;
const forbidden = ['BEGIN PRIVATE KEY', 'BEGIN PUBLIC KEY', ...[phone, host, wrong].flatMap(pair =>
  Object.values(pair).map(pem => pem.split('\n')[1].slice(-28)))];

// Keep child bytes and credentials out of assertion diagnostics.
function checkFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) checkFiles(path);
    if (entry.isFile()) {
      const bytes = readFileSync(path);
      assert.ok(!forbidden.some(token => bytes.includes(token)), 'key material on disk');
    }
  }
}

function fixture(t) {
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'peer-security-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, 'private');
  mkdirSync(dir, { mode: 0o700 });
  for (const name of ['home', 'temp']) mkdirSync(join(base, name), { mode: 0o700 });
  const pin = directoryId(dir);
  return { base, dir, client: { ...clientKeys, directoryId: pin },
    server: { ...serverKeys, directoryId: pin } };
}

// A peer talks through its pipes only. A connection attempt is refused and shows on stderr.
const offline = 'data:text/javascript,' + encodeURIComponent(`
import net from 'node:net';
net.Socket.prototype.connect = function () {
  process.stderr.write('a connection was attempted');
  this.connecting = true;
  setImmediate(() => this.destroy(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })));
  return this;
};
`);

async function run(dir, op, config, { input = '', open = false, cwd = root, ok = false } = {}) {
  // Nothing is inherited. The engine starts in the temp folder, which is the fixture's own.
  const base = dirname(dir), home = join(base, 'home'), temp = join(base, 'temp');
  const child = spawn(process.execPath,
    ['--import', offline, join(cwd, 'bin/aigentry.js'), 'peer', op, '--dir', dir], {
      cwd, env: { HOME: home, USERPROFILE: home, TMPDIR: temp, TMP: temp, TEMP: temp },
      stdio: ['pipe', 'pipe', 'pipe', config === null ? 'ignore' : 'pipe'],
    });
  let failure, stdout = '', stderr = '';
  const abort = reason => {
    failure ||= reason;
    child.kill('SIGKILL');
  };
  const timer = setTimeout(() => abort('CLI timeout'), 8000);
  const closed = new Promise(resolve => {
    child.on('error', () => { failure = 'spawn failed'; });
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  for (const pipe of child.stdio.filter(Boolean)) {
    pipe.on('error', error => {
      if (!['EPIPE', 'ECONNRESET'].includes(error.code)) abort('pipe failure');
    });
  }
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', chunk => {
      if (stdout.length + stderr.length + chunk.length > 16384) return abort('excess output');
      if (stream === child.stdout) stdout += chunk;
      else stderr += chunk;
    });
  }
  try {
    if (config !== null) child.stdio[3].end(typeof config === 'string' || Buffer.isBuffer(config)
      ? config : json(config));
    if (open) child.stdin.write(input);
    else child.stdin.end(input);
    const { code, signal } = await closed;
    assert.ok(!failure, failure);
    assert.ok(signal === null && Number.isInteger(code), 'abnormal exit');
    assert.ok(![...forbidden, marker, dir, home, temp, cwd, 'MODULE_NOT_FOUND', 'node:internal',
      'SyntaxError:', 'at file://'].some(token => (stdout + stderr).includes(token)), 'unredacted output');
    checkFiles(dirname(dir));
    assert.equal(code, ok ? 0 : 1, 'unexpected exit status');
    assert.ok(stderr === (ok ? '' : '  aigentry peer: operation refused\n'), 'unexpected diagnostics');
    if (!ok || op === 'serve') assert.ok(stdout === '', 'unexpected protocol output');
    return stdout;
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    for (const pipe of child.stdio) pipe?.destroy();
    await closed;
  }
}

function matchesLine(output, expected) {
  assert.ok(/^[^\r\n]+\n$/.test(output), 'expected one line');
  let value;
  try { value = JSON.parse(output); } catch { assert.fail('invalid JSON response'); }
  assert.ok(value && Object.keys(value).length === Object.keys(expected).length &&
    Object.entries(expected).every(([key, item]) => value[key] === item), 'unexpected response fields');
}

test('peer accepts pipe credentials, limits status and separates directory roles', async t => {
  const { dir, client, server } = fixture(t);
  matchesLine(await run(dir, 'enqueue', { ...client, initialize: true }, { input: json(edit), ok: true }), { status: 'pending' });
  matchesLine(await run(dir, 'status', client, { ok: true }),
    { pending: 1, blocked: false, since: 0, changes: 0 });
  await run(dir, 'serve', server);
  await run(dir, 'status', { ...client, storeId: 'other' });
  const other = fixture(t);
  await run(other.dir, 'serve', { ...other.server, initialize: true }, { ok: true });
  await run(other.dir, 'status', other.client);
});

function malformedUtf8(client) {
  const bytes = Buffer.from(json(client));
  bytes[bytes.indexOf('desktop')] = 255;
  return bytes;
}

for (const [name, corrupt] of [
  ['no descriptor', () => null], ['empty descriptor', () => ''], ['truncated', () => '{"' + marker],
  ['two values', client => json(client) + '\n{}'], ['unknown option', client => ({ ...client, command: marker })],
  ['invalid UTF-8', malformedUtf8], ['oversized config', client => json(client) + ' '.repeat(8 * 1024 * 1024)],
  ['empty store', client => ({ ...client, storeId: ' ' })], ['array source', client => ({ ...client, source: ['current'] })],
  ['object server', client => ({ ...client, serverId: {} })], ['boolean device', client => ({ ...client, deviceId: true })],
  ['fractional generation', client => ({ ...client, generation: 1.5 })],
  ['negative generation', client => ({ ...client, generation: -1 })],
  ['wrong algorithm', client => ({ ...client, privateKey: wrong.privateKey })],
  ['private peer key', client => ({ ...client, serverKey: host.privateKey })],
  ['extra PEM', client => ({ ...client, privateKey: phone.privateKey + host.privateKey })],
  ['PEM suffix', client => ({ ...client, serverKey: host.publicKey + marker })],
  ['server credentials', (_, server) => server],
]) {
  test('peer rejects fd 3 with ' + name + ' before stdin EOF', async t => {
    const { dir, client, server } = fixture(t);
    const config = corrupt({ ...client, initialize: true }, { ...server, initialize: true });
    await run(dir, 'enqueue', config, { input: json(edit), open: true });
    assert.equal(readdirSync(dir).length, 0);
  });
}

for (const [name, patch] of [
  ['unknown property', { extra: marker }], ['string revocation', { revoked: 'false' }],
  ['invalid source', { source: null }], ['wrong public key type', { publicKey: wrong.publicKey }],
]) {
  test('serve rejects enrollment with ' + name, async t => {
    const { dir, server } = fixture(t);
    await run(dir, 'serve', { ...server, initialize: true, devices: [{ ...device, ...patch }] });
  });
}

test('enqueue rejects malformed edits without queuing any', async t => {
  const { dir, client } = fixture(t);
  await run(dir, 'status', { ...client, initialize: true }, { ok: true });
  for (const input of ['{"' + marker, json(edit) + json(edit), json({ ...edit, extra: marker })]) {
    await run(dir, 'enqueue', client, { input });
  }
  matchesLine(await run(dir, 'status', client, { ok: true }),
    { pending: 0, blocked: false, since: 0, changes: 0 });
});

test('serve rejects malformed, unauthenticated and incomplete frames without a reply', async t => {
  for (const input of ['{"' + marker + '\n', json({ op: 'pull', query: marker }) + '\n', '{"partial"']) {
    const { dir, server } = fixture(t);
    await run(dir, 'serve', { ...server, initialize: true }, { ok: true });
    await run(dir, 'serve', server, { input });
    await run(dir, 'serve', server, { ok: true });
  }
});

test('serve bounds an unterminated frame before EOF', async t => {
  const { dir, server } = fixture(t);
  await run(dir, 'serve', { ...server, initialize: true }, { ok: true });
  await run(dir, 'serve', server,
    { input: '{"value":"' + marker + 'x'.repeat(16 * 1024 * 1024), open: true });
});

test('peer refuses missing, aliased and group-accessible roots', async t => {
  const { base, dir, client: credentials } = fixture(t);
  const client = { ...credentials, initialize: true };
  const alias = join(base, 'alias');
  symlinkSync(dir, alias);
  await run(alias, 'status', client);
  await run(dir + '/../private', 'status', client);
  await run(join(base, 'missing'), 'status', client);
  chmodSync(dir, 0o750);
  await run(dir, 'once', client);
  await run(dir, 'status', client);
  assert.equal(readdirSync(dir).length, 0);
});

test('CLI fails closed when the peer module is absent from a partial installation', async t => {
  const { base, dir, client: credentials } = fixture(t);
  const client = { ...credentials, initialize: true };
  // The command itself is complete. Only the module behind it is missing.
  const lib = readdirSync(join(root, 'lib')).map(name => 'lib/' + name);
  for (const file of ['bin/aigentry.js', 'package.json', 'shared/contracts/compat.cjs',
    'shared/contracts/components.json', ...lib]) {
    mkdirSync(dirname(join(base, file)), { recursive: true });
    copyFileSync(join(root, file), join(base, file));
  }
  assert.ok(existsSync(join(root, 'modules/sync/device-cli.mjs')));
  assert.ok(!existsSync(join(base, 'modules')));
  await run(dir, 'status', client, { cwd: base });
  assert.equal(readdirSync(dir).length, 0);
});

for (const op of ['enqueue', 'status', 'once', 'serve']) {
  test(op + ' requires the trusted root pin before any output or mutation', async t => {
    const { dir, client, server } = fixture(t);
    const config = op === 'serve' ? server : client;
    const { directoryId: pin, ...missing } = config;
    const other = fixture(t).client.directoryId;
    assert.notEqual(pin, other);
    const input = op === 'enqueue' ? json(edit) : '';
    for (const invalid of [missing, { ...config, directoryId: other }]) {
      await run(dir, op, { ...invalid, initialize: true }, { input });
      assert.deepEqual(readdirSync(dir), []);
    }
    const control = op === 'serve' ? 'serve' : 'status';
    await run(dir, control, { ...config, initialize: true }, { ok: true });
    await run(dir, op, missing, { input });
    await run(dir, op, { ...config, directoryId: other }, { input });
    const output = await run(dir, control, config, { ok: true });
    if (control === 'status') matchesLine(output, { pending: 0, blocked: false, since: 0, changes: 0 });
  });
}

for (const op of ['status', 'serve']) {
  test(op + ' requires explicit first use and refuses reinitialization or replacement', async t => {
    const { base, dir, client, server } = fixture(t);
    const config = op === 'serve' ? server : client;
    const first = { ...config, initialize: true };
    for (const invalid of [config, { ...first, extra: marker }, ...[false, 'true', 1, null].map(
      initialize => ({ ...config, initialize }))]) {
      await run(dir, op, invalid);
      assert.deepEqual(readdirSync(dir), []);
    }
    if (op === 'serve') await run(dir, op, first, { ok: true });
    else await run(dir, 'enqueue', first, { input: json(edit), ok: true });
    const reopen = async () => {
      const value = await run(dir, op, { ...config, initialize: false }, { ok: true });
      if (op === 'status') matchesLine(value, { pending: 1, blocked: false, since: 0, changes: 0 });
    };
    await reopen();
    await run(dir, op, first);
    await run(dir, op, { ...config, initialize: 0 });
    await reopen();

    // Keep the old inode allocated. Even the original state must fail under a different root.
    const saved = join(base, 'saved');
    renameSync(dir, saved);
    mkdirSync(dir, { mode: 0o700 });
    await run(dir, op, config);
    await run(dir, op, first);
    assert.deepEqual(readdirSync(dir), []);
    const entries = readdirSync(saved);
    assert.ok(entries.length > 0);
    for (const entry of entries) renameSync(join(saved, entry), join(dir, entry));
    await run(dir, op, config);
    for (const entry of entries) renameSync(join(dir, entry), join(saved, entry));
    rmSync(dir, { recursive: true });
    renameSync(saved, dir);
    await reopen();

    // Same pinned inode, lost state. Reopen must leave it empty.
    for (const entry of readdirSync(dir)) rmSync(join(dir, entry), { recursive: true });
    await run(dir, op, config);
    assert.deepEqual(readdirSync(dir), []);
  });
}

test('serve never repairs an empty existing journal on reopen', async t => {
  const { dir, server } = fixture(t);
  await run(dir, 'serve', { ...server, initialize: true }, { ok: true });
  await run(dir, 'serve', server, { ok: true });
  const journal = join(dir, 'device-sync');
  const entries = readdirSync(journal);
  assert.ok(entries.length > 0);
  for (const entry of entries) rmSync(join(journal, entry), { recursive: true });
  await run(dir, 'serve', server);
  await run(dir, 'serve', { ...server, initialize: true });
  assert.deepEqual(readdirSync(journal), []);
});
