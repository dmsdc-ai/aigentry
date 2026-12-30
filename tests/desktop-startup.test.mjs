// Offline CLI contract for the desktop launcher, including the four
// "bundled startup" cases.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { types } from 'node:util';
import { Script } from 'node:vm';
import { parseArgs as parseServer } from '../apps/server/main.mjs';
import { runtimeArgv } from '../modules/installer/runtime.mjs';

const launcher = new URL('../apps/desktop/launcher.mjs', import.meta.url);
const entry = fileURLToPath(launcher);
const server = fileURLToPath(new URL('../server/main.mjs', launcher));
const data = path.resolve(path.parse(entry).root, 'synthetic', 'Desktop Data');
const custom = path.join(path.dirname(entry), 'custom entry.mjs');
const state = {
  schemaVersion: 1, slots: 0, records: [], conflicts: [], sessions: [],
  hosts: [], devices: [], capabilities: { sessions: false }, storeId: 'fixture',
};

// Node 18 without experimental VM modules. Adapt only ESM bindings and metadata.
// Keep the direct invocation guard, top-level await, argument parser and main intact.
const source = readFileSync(launcher, 'utf8')
  .replace(/^import\s+(\{[^}]*\}|\w+)\s+from\s+['"](node:[^'"]+)['"];?/gm,
    (_, binding, name) => 'const ' + binding + ' = mocks[' + JSON.stringify(name) + '];')
  .replace(/^export (?=(?:async )?(?:const|function) )/gm, '')
  .replaceAll('import.meta.url', JSON.stringify(launcher.href));
const cli = new Script('(async () => {\n' + source + '\n})()', { filename: entry });

async function launch(args, { env = {}, ready = true, exit = 0 } = {}) {
  const calls = [], probes = [], logs = [], signals = [];
  const proc = Object.assign(new EventEmitter(), {
    execPath: process.execPath, argv: [process.execPath, entry, ...args], env, platform: 'linux',
  });
  let now = 0;
  let child;
  let accepted = false;
  function spawn(command, argv, options) {
    calls.push({ command, argv: Array.from(argv), options, accepted });
    const result = new EventEmitter();
    if (command === proc.execPath) {
      child = result;
      child.kill = signal => {
        signals.push(signal);
        queueMicrotask(() => result.emit('exit', null, signal));
      };
    }
    return result;
  }
  function request({ method, host, port, path }, respond) {
    const req = new EventEmitter();
    req.end = () => {
      probes.push({ method, host, port, path, children: calls.length });
      const response = Object.assign(new EventEmitter(), { statusCode: 200 });
      respond(response);
      // A 200 with invalid state must never authorize opening a browser.
      accepted = ready && probes.length > 1;
      response.emit('data', Buffer.from(JSON.stringify(accepted ? state : {})));
      response.emit('end');
      if (accepted && child) queueMicrotask(() => child.emit('exit', exit, null));
    };
    return req;
  }
  const log = (...parts) => logs.push(parts.join(' '));
  const files = new Set([entry, server, custom, data]);
  await cli.runInNewContext({
    process: proc, Buffer, URL, console: { log, error: log, warn: log },
    Date: class extends Date { static now() { return now; } },
    setTimeout(done, ms) { now += ms; queueMicrotask(done); },
    mocks: {
      'node:child_process': { spawn }, 'node:http': { request },
      'node:path': path, 'node:url': { fileURLToPath },
      'node:util': { types },
      'node:fs': {
        existsSync: name => files.has(name),
        realpathSync(name) {
          if (!files.has(name)) throw new Error('Unknown fixture');
          return name;
        },
        statSync: name => ({ isDirectory: () => name === data, isFile: () => name === server || name === custom }),
      },
    },
  }, { timeout: 1000 });
  return { code: proc.exitCode, calls, probes, signals, output: logs.join('\n') };
}

function checkChild(call, port) {
  assert.equal(call.command, process.execPath);
  const [target, ...args] = call.argv;
  assert.equal(target, server);
  const parsed = parseServer(args);
  assert.equal(parsed.data, data);
  assert.equal(parsed.port, port);
  assert.equal(parsed.help, false);
  assert.equal(args.length, runtimeArgv(server, { data, port }).length - 1);
  assert.equal(call.options.stdio, 'inherit');
  assert.ok(!call.options.shell && !call.options.detached);
}

for (const port of [1024, 7777, 8787, 65535]) {
  test('bundled startup on port ' + port, async () => {
    const result = await launch(['--data', data, '--port', String(port)]);
    const [child, browser] = result.calls;
    assert.ok(child, result.output);
    checkChild(child, port);
    assert.equal(result.code, 0, result.output);
    assert.equal(result.calls.length, 2);
    assert.ok(result.probes.length >= 2);
    for (const probe of result.probes) {
      assert.deepEqual(probe, { method: 'GET', host: '127.0.0.1', port, path: '/api/state', children: 1 });
    }
    assert.ok(browser.accepted);
    assert.equal(browser.command, 'xdg-open');
    assert.deepEqual(browser.argv, ['http://127.0.0.1:' + port + '/']);
  });
}

test('old port-only invocation must refuse bundled startup without choosing data', async () => {
  const result = await launch(['--port', '7777'], { ready: false });
  // Surface the shipped child parser error even when --data itself is still unknown.
  if (result.calls.length) checkChild(result.calls[0], 7777);
  assert.equal(result.calls.length, 0);
  assert.equal(result.code, 2);
  assert.match(result.output, /--data/);
});

test('incomplete or relative data never starts a child', async () => {
  for (const args of [['--data'], ['--data', ''], ['--data', 'relative path']]) {
    const result = await launch(args, { ready: false });
    assert.equal(result.code, 2, args.join(' '));
    assert.equal(result.calls.length, 0);
  }
});

test('invalid state times out, terminates foreground child and never opens', async () => {
  const result = await launch(['--data', data, '--timeout', '1000'], { ready: false });
  assert.equal(result.code, 1, result.output);
  assert.equal(result.calls.length, 1);
  checkChild(result.calls[0], 7777);
  assert.ok(result.probes.length > 1);
  assert.deepEqual(result.signals, ['SIGTERM']);
});

test('custom server flag and environment retain host, port, no-open and exit code', async () => {
  for (const args of [[], ['--server', custom]]) {
    const result = await launch([...args, '--host', '::1', '--port', '8123', '--no-open'], {
      env: { AIGENTRY_SERVER: args.length ? server : custom, AIGENTRY_PORT: '9001' }, exit: 13,
    });
    assert.equal(result.code, 13, result.output);
    assert.equal(result.calls.length, 1);
    const [child] = result.calls;
    assert.equal(child.command, process.execPath);
    assert.deepEqual(child.argv, [custom, '--host', '::1', '--port', '8123']);
    assert.equal(child.options.env.AIGENTRY_HOST, '::1');
    assert.equal(child.options.env.AIGENTRY_PORT, '8123');
    assert.equal(child.options.env.PORT, '8123');
    assert.ok(!child.options.shell && !child.options.detached);
    assert.ok(result.probes.length >= 2);
  }
});

test('explicit bundled entry still uses the server contract and honors --no-open', async () => {
  const result = await launch(['--server', server, '--data', data, '--no-open'], {
    env: { AIGENTRY_PORT: '9001' },
  });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.calls.length, 1);
  checkChild(result.calls[0], 9001);
  assert.ok(result.probes.length >= 2);
});

test('help stays side-effect free and any advertised --attach probes without a child', async () => {
  const help = await launch(['--help']);
  assert.equal(help.code, 0);
  assert.equal(help.calls.length + help.probes.length, 0);
  if (!help.output.includes('--attach')) {
    const rejected = await launch(['--attach', '--port', '8123']);
    assert.equal(rejected.code, 2, rejected.output);
    assert.equal(rejected.output.split('\n')[0], 'error: Unknown argument: --attach');
    assert.deepEqual(rejected.probes, []);
    assert.deepEqual(rejected.calls, []);
    return;
  }
  const result = await launch(['--attach', '--port', '8123']);
  assert.equal(result.code, 0, result.output);
  assert.ok(result.probes.length >= 2);
  assert.equal(result.calls.length, 1);
  assert.ok(result.calls[0].accepted);
  assert.equal(result.calls[0].command, 'xdg-open');
  assert.deepEqual(result.calls[0].argv, ['http://127.0.0.1:8123/']);
});
