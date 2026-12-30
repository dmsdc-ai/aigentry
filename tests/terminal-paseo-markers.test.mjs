import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';

// Run from the package root so the tests can also target a read-only snapshot.
const root = process.cwd();
const load = file => import(pathToFileURL(join(root, file)).href);
const { collectEvidence } = await load('modules/terminals/evidence.mjs');
const { detectHost, hostRecord, terminalObservation } = await load('modules/terminals/hosts.mjs');
const { startServer } = await load('apps/server/main.mjs');
const pair = { PASEO_WORKSPACE_ID: 'probe-space', PASEO_TERMINAL_ID: 'probe-terminal' };
const attended = { ...pair, AIGENTRY_SESSION_ATTENDED: '1' };
const environment = markers => ({ PATH: '', TERM: 'xterm', ...markers });

function privateOutput(text) {
  assert.doesNotMatch(text, /probe-|PASEO_|ITERM_SESSION_ID|iTerm\.app|AIGENTRY_/i);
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

function status(markers, input, output, ...flags) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'terminal-status-'));
  try {
    const run = spawnSync(process.execPath, [
      '--import', preload(input, output), join(root, 'bin/aigentry.js'), 'status', ...flags,
    ], { cwd: home, env: { ...environment(markers), ...profile(home) }, encoding: 'utf8', timeout: 10000 });
    if (run.error) throw run.error;
    privateOutput(run.stdout + run.stderr);
    assert.equal(run.status, 0);
    assert.equal(run.stderr, '');
    assert.ok(!run.stdout.includes(home));
    assert.deepEqual(readdirSync(home), []);
    return run.stdout;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function simulate(t, markers, input, output) {
  const original = process.env;
  t.after(() => { process.env = original; });
  process.env = environment(markers);
  for (const [stream, value] of [[process.stdin, input], [process.stdout, output]]) {
    const descriptor = Object.getOwnPropertyDescriptor(stream, 'isTTY');
    t.after(() => {
      if (descriptor) Object.defineProperty(stream, 'isTTY', descriptor);
      else delete stream.isTTY;
    });
    Object.defineProperty(stream, 'isTTY', { configurable: true, value });
  }
}

const cases = [
  ['fresh pair without attended markers', pair],
  ['attended pair', attended, true, true, true],
  ['explicitly unattended', { ...pair, AIGENTRY_SESSION_ATTENDED: '0' }],
  ['stdin pipe', attended, false, true],
  ['stdout pipe', attended, true, false],
  ['dumb terminal', { ...attended, TERM: 'dumb' }],
  ['iTerm2 wins', { ...pair, TERM_PROGRAM: 'iTerm.app', ITERM_SESSION_ID: 'probe-iterm' },
    true, true, false, 'iterm2', 'documented'],
  ['neither marker', {}, true, true, false, 'unknown', 'absent'],
];
for (const key of Object.keys(pair)) {
  for (const [label, value] of [
    ['missing', undefined], ['empty', ''], ['blank', '   '],
    ['embedded control', 'probe-\ninvalid'], ['overlength', 'probe-' + 'x'.repeat(251)],
  ]) {
    const markers = { ...pair };
    if (value === undefined) delete markers[key];
    else markers[key] = value;
    cases.push([key + ' ' + label, markers, true, true, false, 'unknown', 'absent']);
  }
}

for (const [label, markers, input = true, output = true, foreground = false,
  family = 'paseo', confidence = 'unconfirmed'] of cases) {
  const expected = { family, confidence, foreground };
  test(label + ' CLI', () => {
    const text = status(markers, input, output, '--terminal', '--json');
    assert.deepEqual(JSON.parse(text), { ...expected, origin: 'cli' });
  });
  test(label + ' server projection', t => {
    simulate(t, markers, input, output);
    const view = terminalObservation('server');
    privateOutput(JSON.stringify(view));
    assert.deepEqual(view, { ...expected, origin: 'server' });
  });
}

test('human CLI shows only the fresh diagnostic fields', () => {
  assert.equal(status(pair, true, true, '--terminal').trim().replace(/\s+/g, ' '),
    'family: paseo confidence: unconfirmed origin: cli foreground: false');
});

test('ordinary status stays identical', () => {
  const plain = JSON.parse(status({}, true, true, '--json'));
  assert.equal(plain.schema, 'aigentry.status/v1');
  // Nothing outside the child was asked: no daemon can be running for it.
  assert.equal(plain.checks.find(({ id }) => id === 'telepty.daemon').state, 'stopped');
  assert.deepEqual(JSON.parse(status(pair, true, true, '--json')), plain);
});

test('even attended markers cannot bind placement or change host capabilities', t => {
  simulate(t, attended, true, true);
  const baseline = collectEvidence({ env: environment({ AIGENTRY_SESSION_ATTENDED: '1' }) });
  const view = terminalObservation('server');
  const evidence = collectEvidence();
  assert.equal(evidence.foreground.visible, true);

  // Both markers are seen. They add their own two entries and change nothing else.
  const names = Object.keys(pair).sort();
  const { markers, values, ...facts } = evidence;
  const { markers: plainMarkers, values: plainValues, ...plainFacts } = baseline;
  assert.deepEqual(markers.filter(name => !plainMarkers.includes(name)).sort(), names);
  assert.deepEqual(markers.filter(name => !names.includes(name)), [...plainMarkers]);
  assert.deepEqual(values, { ...plainValues, ...pair });
  assert.deepEqual(facts, plainFacts);

  // The host stays the same one. Only its detail text counts the markers.
  const host = detectHost(evidence);
  assert.equal(host.id, 'unknown');
  assert.equal(host.state, 'absent');
  const { detail, ...identity } = host;
  const { detail: plainDetail, ...plainIdentity } = detectHost(baseline);
  assert.deepEqual(identity, plainIdentity);
  assert.deepEqual(hostRecord(host), hostRecord(detectHost(baseline)));

  // What may leave this process names neither identifier.
  for (const shown of [view, hostRecord(host), detail]) privateOutput(JSON.stringify(shown));
  for (const id of Object.values(pair)) assert.ok(!JSON.stringify(markers).includes(id));
});

test('diagnostic request leaves session state closed and actions unavailable', async t => {
  const data = mkdtempSync(join(tmpdir(), 'paseo-pair-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  simulate(t, pair, true, true);
  // Exercise the real handler without opening a socket.
  t.mock.method(Server.prototype, 'listen', function ({ port }, ready) {
    this.address = () => ({ port });
    ready();
    return this;
  });
  const server = await startServer({ data, port: 4567 });
  t.after(() => server.emit('close'));
  const [handle] = server.listeners('request');
  async function request(url, body, code = 200) {
    const host = '127.0.0.1:4567';
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    Object.assign(req, {
      url, method: body ? 'POST' : 'GET', socket: { remoteAddress: '127.0.0.1' },
      headers: { host, origin: 'http://' + host, 'x-aigentry': '1', 'content-type': 'application/json' },
    });
    const res = {
      req,
      writeHead(status, headers) { this.code = status; this.headers = headers; },
      end(payload) { this.text = String(payload); },
    };
    await handle(req, res);
    privateOutput(JSON.stringify(res.headers) + res.text);
    assert.equal(res.code, code);
    return JSON.parse(res.text);
  }

  const closed = { sessions: [], hosts: [], capabilities: { sessions: false } };
  assert.deepEqual(await request('/api/session-state'), closed);
  const view = await request('/api/terminal');
  assert.deepEqual(await request('/api/session-state'), closed);
  const state = await request('/api/state');
  for (const [key, value] of Object.entries(closed)) assert.deepEqual(state[key], value);
  await request('/api/session', { action: 'create', taskId: '1370', role: 'tester', cli: 'none' }, 503);
  await request('/api/session', { action: 'pause', sessionId: 'absent-session' }, 503);
  assert.deepEqual(await request('/api/session-state'), closed);
  assert.deepEqual(view, { family: 'paseo', confidence: 'unconfirmed', origin: 'server', foreground: false });
});
