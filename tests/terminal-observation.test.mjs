import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';

// Run from the package root, including when testing a separate read-only snapshot.
const root = process.cwd();
const { startServer } = await import(pathToFileURL(join(root, 'apps/server/main.mjs')));
const paseo = { PASEO_SESSION_ID: 'private-session', PASEO_WORKSPACE: 'private-space' };
const iterm = { ITERM_SESSION_ID: 'private-iterm', TERM_PROGRAM: 'iTerm.app' };
const cases = [
  ['Paseo', paseo, true, 'paseo', 'unconfirmed'],
  ['iTerm2', iterm, true, 'iterm2', 'documented'],
  ['unmarked', {}, true, 'unknown', 'absent'],
  ['unattended Paseo', { ...paseo, AIGENTRY_SESSION_ATTENDED: '0' }, true, 'paseo', 'unconfirmed', false],
  ['headless iTerm2', iterm, false, 'iterm2', 'documented'],
];

function environment(markers) {
  return {
    PATH: '', TERM: 'xterm', AIGENTRY_SESSION_ATTENDED: '1',
    AIGENTRY_WORKSPACE: 'private-path', AIGENTRY_TASK_ID: 'private-task',
    AIGENTRY_WORKER_SESSION_ID: 'private-sid', AIGENTRY_WORKER_ATTEMPT: 'private-attempt',
    ...markers,
  };
}

// Loaded before the CLI. It sets the terminal, and it keeps the child to itself: a
// connection is refused, as on a host without a daemon, and no program can start.
const preload = (input, output) => 'data:text/javascript,' + encodeURIComponent(`
import childProcess from 'node:child_process';
import net from 'node:net';
process.stdin.isTTY = ${input};
process.stdout.isTTY = ${output};
net.Socket.prototype.connect = function () {
  this.connecting = true;
  setImmediate(() => this.destroy(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })));
  return this;
};
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  childProcess[name] = () => {
    process.stderr.write('a program start was attempted');
    throw new Error('no program may start here');
  };
}
`);

// Everything a child may know about its user: one empty folder. The last entry is
// the product's own switch against looking for a system service file.
const profile = home => ({
  HOME: home, USERPROFILE: home, TMPDIR: home, TMP: home, TEMP: home, TELEPTY_NO_SUPERVISOR_DEFER: '1',
});

function status(markers, tty, ...args) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'terminal-status-'));
  try {
    const run = spawnSync(process.execPath, [
      '--import', preload(tty, tty), join(root, 'bin/aigentry.js'), 'status', ...args,
    ], { cwd: home, env: { ...environment(markers), ...profile(home) }, encoding: 'utf8', timeout: 10000 });
    if (run.error) throw run.error;
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, '');
    assertPrivate(run.stdout);
    assert.ok(!run.stdout.includes(home));
    assert.deepEqual(readdirSync(home), []);
    return run.stdout;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function assertPrivate(text) {
  assert.doesNotMatch(text, /private-|PASEO_SESSION|ITERM_SESSION|AIGENTRY_|TERM_PROGRAM|iTerm\.app/i);
  assert.ok(!text.includes(root));
}

async function localApi(t, markers, tty) {
  const data = mkdtempSync(join(tmpdir(), 'terminal-observation-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const original = process.env;
  t.after(() => { process.env = original; });
  process.env = environment(markers);
  for (const stream of [process.stdin, process.stdout]) {
    const descriptor = Object.getOwnPropertyDescriptor(stream, 'isTTY');
    t.after(() => {
      if (descriptor) Object.defineProperty(stream, 'isTTY', descriptor);
      else delete stream.isTTY;
    });
    Object.defineProperty(stream, 'isTTY', { configurable: true, value: tty });
  }

  // Keep production routing, origin checks, store and unbound session bridge.
  t.mock.method(Server.prototype, 'listen', function ({ port }, ready) {
    this.address = () => ({ port });
    ready();
    return this;
  });
  const server = await startServer({ data, port: 4567 });
  t.after(() => server.emit('close'));
  const [handle] = server.listeners('request');
  return async (url, body, host = '127.0.0.1:4567') => {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    Object.assign(req, {
      url, method: body ? 'POST' : 'GET', socket: { remoteAddress: '127.0.0.1' },
      headers: { host, origin: 'http://' + host, 'x-aigentry': '1', 'content-type': 'application/json' },
    });
    const res = {
      req,
      writeHead(code, headers) { this.code = code; this.headers = headers; },
      end(payload) { this.text = String(payload); },
    };
    await handle(req, res);
    assertPrivate(JSON.stringify(res.headers) + res.text);
    return { code: res.code, json: JSON.parse(res.text) };
  };
}

for (const [label, markers, tty, family, confidence, foreground = tty] of cases) {
  const expected = { family, confidence, foreground };
  test(label + ' CLI observation', () => {
    const text = status(markers, tty, '--terminal', '--json');
    assert.deepEqual(JSON.parse(text), { ...expected, origin: 'cli' });
  });

  test(label + ' server observation', async t => {
    const request = await localApi(t, markers, tty);
    const result = await request('/api/terminal');
    assert.equal(result.code, 200);
    assert.deepEqual(result.json, { ...expected, origin: 'server' });
  });

  test(label + ' human terminal status', () => {
    const text = status(markers, tty, '--terminal');
    for (const token of [family, confidence, 'cli']) {
      assert.match(text, new RegExp('\\b' + token + '\\b', 'i'));
    }
    assert.match(text, foreground ? /foreground[\s:=]+(true|yes)\b/i : /foreground[\s:=]+(false|no)\b/i);
    assert.doesNotMatch(text, /aigentry\.status|modules installed|^\s*\{/i);
  });
}

test('status v1 stays independent of terminal markers', () => {
  const plain = JSON.parse(status({}, true, '--json'));
  assert.equal(plain.schema, 'aigentry.status/v1');
  assert.deepEqual(Object.keys(plain).sort(),
    ['arch', 'checks', 'compat', 'components', 'platform', 'port', 'schema', 'version']);
  assert.ok(plain.components.length > 0);
  // Nothing outside the child was asked: no daemon can be running for it.
  assert.equal(plain.checks.find(({ id }) => id === 'telepty.daemon').state, 'stopped');
  assert.deepEqual(JSON.parse(status(paseo, true, '--json')), plain);
});

test('terminal endpoint is read-only and checks local authority', async t => {
  const request = await localApi(t, paseo, true);
  assert.equal((await request('/api/terminal', undefined, 'invalid.example')).code, 421);
  assert.equal((await request('/api/terminal', {})).code, 405);
});

for (const [label, markers] of cases.slice(0, 2)) {
  test(label + ' observation grants no session access', async t => {
    const request = await localApi(t, markers, true);
    await request('/api/terminal');
    const closed = { sessions: [], hosts: [], capabilities: { sessions: false } };
    assert.deepEqual(await request('/api/session-state'), { code: 200, json: closed });
    const { code, json } = await request('/api/state');
    assert.equal(code, 200);
    assert.deepEqual(Object.keys(json).sort(), [
      'capabilities', 'conflicts', 'devices', 'hosts', 'records', 'schemaVersion', 'sessions', 'slots', 'storeId',
    ]);
    for (const [key, value] of Object.entries({ ...closed, devices: [] })) assert.deepEqual(json[key], value);
    for (const body of [
      { action: 'create', taskId: '1370', role: 'tester', cli: 'none' },
      { action: 'pause', sessionId: 'absent-session' },
    ]) {
      const result = await request('/api/session', body);
      assert.equal(result.code, 503);
      assert.equal(typeof result.json.error, 'string');
    }
  });
}
