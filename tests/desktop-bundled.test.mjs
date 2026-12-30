// Run in an isolated loopback runner. The desktop CLI requires a nonzero port.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const launcher = fileURLToPath(new URL('../apps/desktop/launcher.mjs', import.meta.url));
const server = fileURLToPath(new URL('../apps/server/main.mjs', import.meta.url));
const host = '127.0.0.1';

// Binding again after close checks release without probing a possibly reused port.
async function bindAndRelease(port) {
  const socket = net.createServer(peer => peer.destroy());
  socket.listen({ host, port, exclusive: true });
  await once(socket, 'listening');
  const assigned = socket.address().port;
  await new Promise((resolve, reject) => socket.close(err => err ? reject(err) : resolve()));
  assert.ok(assigned >= 1024 && assigned <= 65535);
  return assigned;
}

async function within(promise, ms, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

// Keep the verified state read and write on one socket. Never reconnect or redirect.
class SingleConnection extends http.Agent {
  createConnection(options, callback) {
    if (this.used) {
      process.nextTick(callback, new Error('Lost desktop connection'));
      return;
    }
    this.used = true;
    return super.createConnection(options, callback);
  }
}

async function runDesktop(root, args, expected, exercise) {
  const port = await bindAndRelease(0);
  const origin = 'http://' + host + ':' + port;
  const child = spawn(process.execPath, [
    launcher, '--no-open', '--port', String(port), '--timeout', '10000', ...args,
  ], {
    cwd: root, env: { HOME: root, TMPDIR: root, PATH: root },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '', err = '', closed = false;
  child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk; });
  const completion = once(child, 'close').then(result => {
    closed = true;
    return result;
  });
  const agent = new SingleConnection({ keepAlive: true, maxSockets: 1 });
  const alive = () => !closed && child.exitCode === null && child.signalCode === null;
  function request(path, change) {
    assert.ok(alive() && !err.includes('server.stopping'), 'Desktop stopped');
    return new Promise((resolve, reject) => {
      const req = http.request({
        host, port, agent, path, method: change ? 'POST' : 'GET',
        signal: AbortSignal.timeout(5000),
        headers: change ? {
          Origin: origin, 'X-Aigentry': '1', 'Content-Type': 'application/json',
        } : {},
      }, res => {
        let text = '';
        res.setEncoding('utf8').on('data', chunk => { text += chunk; });
        res.on('error', reject);
        res.on('end', () => {
          try {
            assert.equal(res.statusCode, 200, path);
            assert.match(res.headers['content-type'], path === '/' ? /^text\/html/ : /^application\/json/);
            resolve(path === '/' ? text : JSON.parse(text));
          } catch (error) { reject(error); }
        });
      });
      req.on('error', reject);
      req.end(change && JSON.stringify(change));
    });
  }

  try {
    if (!exercise) {
      assert.deepEqual(await within(completion, 5000, 'Directory refusal timed out'), [2, null]);
      assert.match(err, expected);
      assert.equal(out, '', 'Invalid input must fail before server startup');
      return;
    }

    const { storeId, count } = expected;
    const ready = 'aigentry: ready — ' + count + ' records, 0 conflicts, store ' + storeId;
    const deadline = Date.now() + 15000;
    while (true) {
      // The two pipes deliver independently. Only parse complete JSON lines.
      const lines = out.split(/\r?\n/).slice(0, -1);
      const listening = err.split(/\r?\n/).slice(0, -1)
        .map(line => JSON.parse(line))
        .find(event => event.event === 'server.listening');
      if (listening && lines.includes(origin + '/') &&
          lines.includes('aigentry: serving in the foreground. Press Ctrl-C to stop.')) {
        assert.ok(lines.includes('aigentry: starting ' + server));
        assert.ok(lines.includes(origin + '/'));
        assert.ok(lines.includes(ready));
        assert.ok(lines.includes('aigentry: --no-open — open ' + origin + '/ yourself'));
        assert.equal(listening.event, 'server.listening');
        assert.equal(listening.url, origin + '/');
        assert.equal(listening.store, storeId);
        assert.equal(listening.web, true);
        // Provider loaded, even though the unbound API below has no session capability.
        assert.equal(listening.sessions, true);
        break;
      }
      assert.ok(alive() && Date.now() < deadline, 'Bundled desktop readiness failed');
      await Promise.race([completion, sleep(25)]);
    }
    await exercise(request);
    assert.ok(alive(), 'Unexpected launcher exit');
  } finally {
    agent.destroy();
    if (child.pid && alive()) assert.ok(child.kill('SIGTERM'));
    const result = await within(completion, 8000, 'Launcher did not close after SIGTERM');
    await bindAndRelease(port);
    if (exercise) {
      assert.deepEqual(result, [0, null]);
      assert.ok(err.split(/\r?\n/).some(line => {
        if (!line) return false;
        const event = JSON.parse(line);
        return event.event === 'server.stopping' && event.signal === 'SIGTERM';
      }), 'Server did not acknowledge shutdown');
    }
  }
}

test('bundled desktop refuses invalid roots and persists one task across restart', {
  skip: typeof process.getuid !== 'function' ? 'Requires POSIX owner checks and graceful signals' : false,
}, async () => {
  const root = fs.mkdtempSync(join(fs.realpathSync.native(tmpdir()), 'desktop QA '));
  try {
    assert.equal(fs.statSync(root).mode & 0o777, 0o700);
    const data = join(root, 'Private Data');
    const invalid = /^error: --data must be an existing accessible private directory/;
    await runDesktop(root, [], /^error: --data DIR is required/);
    await runDesktop(root, ['--data', data], invalid);
    assert.equal(fs.existsSync(data), false);
    const file = join(root, 'regular file');
    fs.writeFileSync(file, 'fixture', { mode: 0o600 });
    await runDesktop(root, ['--data', file], invalid);

    fs.mkdirSync(data, { mode: 0o700 });
    assert.equal(fs.realpathSync.native(data), data);
    assert.equal(fs.statSync(data).mode & 0o777, 0o700);
    // Independent check against originStoreId in apps/server/store-api.mjs.
    const storeId = createHash('sha256').update('aigentry.web-api.v1\n' + join(data, 'store'))
      .digest('hex').slice(0, 32);
    const record = {
      source: 'current', kind: 'task', id: '1366',
      body: { title: 'Desktop fixture', project: 'aigentry', status: 'todo', priority: 'high', note: randomUUID() },
    };
    async function checkState(request, count) {
      const state = await request('/api/state');
      assert.equal(state.schemaVersion, 1);
      assert.equal(state.storeId, storeId);
      assert.equal(state.slots, count);
      assert.equal(state.capabilities.sessions, false);
      for (const key of ['sessions', 'hosts', 'devices', 'conflicts']) assert.deepEqual(state[key], []);
      assert.deepEqual(state.records, count ? [{ ...record, revision: 1 }] : []);
    }

    await runDesktop(root, ['--data', data], { storeId, count: 0 }, async request => {
      await checkState(request, 0);
      const html = await request('/');
      assert.match(html, /<!doctype html>/i);
      assert.match(html, /<title>Aigentry\b/i);
      const { receipt, conflict } = await request('/api/change', {
        ...record, changeId: randomUUID(), base: 0,
      });
      assert.equal(conflict, false);
      assert.equal(receipt.status, 'applied');
      assert.equal(receipt.durable, true);
      assert.equal(receipt.duplicate, false);
      assert.equal(receipt.revision, 1);
      await checkState(request, 1);
    });
    assert.deepEqual(fs.readdirSync(data), ['store']);
    await runDesktop(root, ['--data', data], { storeId, count: 1 }, request => checkState(request, 1));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
