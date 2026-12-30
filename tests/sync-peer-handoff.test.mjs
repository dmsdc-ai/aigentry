import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/aigentry.js', import.meta.url));
function pin(path) {
  const { dev, ino } = statSync(path, { bigint: true });
  return String(dev) + ':' + String(ino);
}

const marker = '.device-sync.initialized';
function completionSnapshot(root) {
  const path = join(root, marker);
  const stat = lstatSync(path, { bigint: true });
  assert.ok(stat.isFile());
  assert.equal(stat.nlink, 1n);
  assert.equal(stat.mode & 0o7777n, 0o600n);
  const bytes = readFileSync(path);
  assert.equal(bytes.length, 64);
  return { id: pin(path), birthtimeNs: stat.birthtimeNs, bytes };
}

function keys() {
  return generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
}

// Only the synthetic server gets this preload. Evidence stays outside both roots.
function preload(mode) {
  return 'data:text/javascript,' + encodeURIComponent(`
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path';
    const mode = ${JSON.stringify(mode)};
    const root = join(process.cwd(), 'server');
    const journal = join(root, 'device-sync');
    const saved = join(process.cwd(), 'saved');
    const mark = event => fs.appendFileSync('events', event + '\\n', { mode: 0o600 });
    const { openSync, mkdirSync } = fs;
    const native = fs.realpathSync.native;
    let entered = false, moved = false;
    fs.realpathSync.native = (path, ...args) => {
      // First resolution by the lease, before it samples the directory inode.
      if (!entered && path === root && new Error().stack.includes('/journal-lease.mjs:')) {
        entered = true;
        if (mode === 'root') {
          fs.renameSync(root, saved);
          mkdirSync(root, { mode: 0o700 });
          moved = true;
          mark('root');
        } else mark('lease');
      }
      return native(path, ...args);
    };
    fs.openSync = (path, ...args) => {
      const fd = openSync(path, ...args);
      if (entered && !moved && path === join(root, '.device-sync.lease')) {
        if (mode === 'journal') {
          fs.renameSync(journal, saved);
          moved = true;
          mark('journal');
        } else mark('owned');
      }
      return fd;
    };
    fs.mkdirSync = (path, ...args) => {
      const result = mkdirSync(path, ...args);
      if (moved && path === journal) mark('created');
      return result;
    };
    syncBuiltinESMExports();
  `);
}

function fixture(t) {
  const work = realpathSync.native(mkdtempSync(join(tmpdir(), 'peer-handoff-')));
  const live = new Map();
  t.after(async () => {
    for (const child of live.keys()) child.kill('SIGKILL');
    await Promise.allSettled([...live.values()]);
    rmSync(work, { recursive: true, force: true });
  });
  const server = join(work, 'server'), client = join(work, 'client');
  for (const dir of [server, client]) mkdirSync(dir, { mode: 0o700 });
  const host = keys(), phone = keys();
  const scope = { serverId: 'desktop', storeId: 'journal', generation: 1 };
  const device = { deviceId: 'phone', source: 'current' };
  const remote = { ...scope, directoryId: pin(server), privateKey: host.privateKey,
    devices: [{ ...device, publicKey: phone.publicKey }] };
  const local = { ...scope, ...device, directoryId: pin(client),
    privateKey: phone.privateKey, serverKey: host.publicKey };

  function launch(op, dir, config, mode) {
    const runtime = mode ? ['--import', preload(mode)] : [];
    const child = spawn(process.execPath, [...runtime, cli, 'peer', op, '--dir', dir], {
      cwd: work, env: { HOME: work, TMPDIR: work }, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      timeout: 15000, killSignal: 'SIGKILL',
    });
    let out = '', err = '', failed = false;
    child.on('error', () => { failed = true; });
    for (const stream of child.stdio) stream.on('error', error => {
      if (stream !== child.stdin || !['EPIPE', 'ECONNRESET'].includes(error.code)) failed = true;
    });
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk; });
    const done = new Promise(resolve => child.once('close', (code, signal) => {
      live.delete(child);
      resolve({ code, signal, out, err, failed });
    }));
    live.set(child, done);
    child.stdio[3].end(JSON.stringify(config));
    return { child, done };
  }

  async function exchange(mode) {
    const init = mode ? {} : { initialize: true };
    const a = launch('once', client, { ...local, ...init });
    const b = launch('serve', server, { ...remote, ...init }, mode);
    a.child.stdout.pipe(b.child.stdin);
    b.child.stdout.pipe(a.child.stdin);
    return Promise.all([a.done, b.done]);
  }
  return { work, server, remote, exchange };
}

function frames(output) {
  assert.ok(output.endsWith('\n') && !output.includes('PRIVATE KEY'));
  return output.trimEnd().split('\n').map(line => JSON.parse(line));
}

function successful([client, server]) {
  for (const result of [client, server]) {
    assert.ok(!result.failed && !result.signal && result.code === 0 && result.err === '');
  }
  const requests = frames(client.out), replies = frames(server.out);
  assert.deepEqual(requests.map(frame => frame.type), ['hello', 'commit']);
  assert.equal(requests[1].request.op, 'pull');
  assert.deepEqual(replies.map(frame => frame.type), ['challenge', 'result']);
  assert.equal(replies[1].response.status, 'ok');
}

for (const mode of ['root', 'journal']) {
  test('peer serve refuses strict reopen after loss of ' + mode + ' during handoff', async t => {
    const { work, server, remote, exchange } = fixture(t);
    const events = () => readFileSync(join(work, 'events'), 'utf8');
    successful(await exchange());
    const completion = completionSnapshot(server);
    successful(await exchange('control'));
    assert.deepEqual(completionSnapshot(server), completion);
    assert.equal(events(), 'lease\nowned\n');
    const journalId = pin(join(server, 'device-sync'));
    const [client, service] = await exchange(mode);

    // Prove the intended move happened before interpreting any refusal.
    const expected = 'lease\nowned\n' + (mode === 'root' ? 'root\n' : 'lease\njournal\n');
    assert.ok(events().startsWith(expected), 'handoff hook missed');
    const saved = join(work, 'saved');
    if (mode === 'root') {
      assert.equal(pin(saved), remote.directoryId);
      assert.notEqual(pin(server), remote.directoryId);
    } else assert.equal(pin(server), remote.directoryId);
    const original = mode === 'root' ? join(saved, 'device-sync') : saved;
    assert.equal(pin(original), journalId);
    assert.ok(readdirSync(original).length > 0);
    assert.equal(events(), expected, 'server recreated the journal');
    if (mode === 'root') {
      assert.deepEqual(readdirSync(server), []);
      assert.deepEqual(readdirSync(saved).sort(), [marker, 'device-sync']);
    } else {
      assert.deepEqual(readdirSync(server), [marker]);
    }
    assert.deepEqual(completionSnapshot(mode === 'root' ? saved : server), completion);
    assert.ok(service.out === '', 'server emitted a frame after state loss');
    assert.deepEqual(frames(client.out).map(frame => frame.type), ['hello']);
    for (const result of [client, service]) {
      assert.ok(!result.failed && !result.signal);
      assert.equal(result.code, 1);
      assert.ok(result.err === '  aigentry peer: operation refused\n');
    }
  });
}
