import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import cli from '../bin/aigentry.js';
import commands from '../lib/commands.js';
import { runStart, startRuntime } from '../modules/installer/index.mjs';

const packageRoot = commands.createRuntime().metaRoot;
const runtimePath = 'apps/server/main.mjs';
const port = 17777;
const signals = ['SIGTERM', 'SIGINT'];

// File-local, serial tests. Replace both builtins, including already imported ESM
// bindings, before invoking the same main() used by the installed wrapper.
function harness(t) {
  const data = fs.mkdtempSync(join(fs.realpathSync(os.tmpdir()), 'cli-foreground-'));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const argv = [join(packageRoot, runtimePath), '--data', data, '--port', String(port)];
  const args = ['serve', ...argv.slice(1), '--json'];

  const bus = new EventEmitter();
  const children = [];
  let notifySpawn;
  const output = [];
  const errors = [];
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  for (const method of ['on', 'once', 'addListener', 'off', 'removeListener']) {
    const original = process[method];
    t.mock.method(process, method, function (event, ...rest) {
      if (!signals.includes(event)) return original.call(this, event, ...rest);
      bus[method](event, ...rest);
      return this;
    });
  }
  const kill = t.mock.method(process, 'kill', () => false);
  const sync = t.mock.method(childProcess, 'spawnSync', () => ({ status: 0, signal: null }));
  t.mock.method(childProcess, 'spawn', (command, actual, options) => {
    const child = Object.assign(new EventEmitter(), {
      command, actual, options, exitCode: null, signalCode: null, killed: false,
      forwarded: [],
      kill(signal) {
        this.forwarded.push(signal);
        this.killed = true;
        return true;
      },
      finish(code, signal = null) {
        this.exitCode = code;
        this.signalCode = signal;
        this.emit('exit', code, signal);
        this.emit('close', code, signal);
      }
    });
    children.push(child);
    notifySpawn?.();
    return child;
  });
  syncBuiltinESMExports();
  const rt = commands.createRuntime({ out: text => output.push(text), err: text => errors.push(text) });
  const main = words => cli.main(words, rt);

  function clean() {
    assert.equal(kill.mock.callCount(), 0, 'must use only the returned child handle');
    assert.equal(sync.mock.callCount(), 0, 'CLI serve must allow signal handling');
    assert.ok(![...output, ...errors].join('').includes(data), 'the data directory was printed');
    for (const signal of signals) assert.equal(bus.listenerCount(signal), 0, signal);
  }

  async function start(spawned = true) {
    const count = children.length;
    output.length = errors.length = 0;
    let settled = false;
    const created = new Promise(resolve => { notifySpawn = resolve; });
    const done = main(args).finally(() => { settled = true; });
    // Wait for the actual dynamic import and spawn, or an early CLI result.
    await Promise.race([created, done]);
    assert.equal(sync.mock.callCount(), 0, 'blocking spawnSync prevents foreground forwarding');
    assert.equal(children.length, count + 1, errors.join('\n'));
    const child = children[count];
    assert.equal(child.command, process.execPath);
    assert.deepEqual(child.actual, argv);
    assert.equal(child.options.cwd, packageRoot);
    assert.equal(child.options.stdio, 'inherit');
    assert.equal(child.options.shell, false);
    assert.ok(!child.options.detached);
    async function pending() {
      await nextTurn();
      assert.equal(settled, false, 'CLI returned before its child ended');
      assert.equal(output.length, 0);
      assert.equal(children.length, count + 1);
    }
    if (spawned) child.emit('spawn');
    await pending();
    return { child, done, pending };
  }
  return { data, args, main, bus, children, output, errors, clean, start };
}

test('synchronous installer callers retain immediate status and dry-run behavior', t => {
  const h = harness(t);
  const { data } = h;
  const spawn = t.mock.fn(() => ({ status: 9, signal: null }));
  const input = { packageRoot, data, port, spawn };
  assert.equal(startRuntime(input).code, 9);
  const outcome = runStart(input);
  assert.equal(outcome.exitCode, 1);
  assert.equal(outcome.result.code, 9);
  assert.equal(runStart({ ...input, dryRun: true }).result.started, false);
  assert.equal(spawn.mock.callCount(), 2);
  assert.equal(h.children.length, 0);
  h.clean();
});

test('CLI validates arguments and resolves a dry run without a child', { timeout: 5000 }, async t => {
  const h = harness(t);
  const { data, args, main } = h;
  // `start` is the service verb: it takes no UI option and stops before it does anything.
  assert.equal(await main(['start', ...args.slice(1)]), 2);
  assert.equal(await main(['serve', '--data', data, '--port', '80']), 2);
  assert.deepEqual(h.output, []);
  assert.equal(await main([...args, '--dry-run']), 0);
  const plan = JSON.parse(h.output[0]);
  assert.equal(plan.started, false);
  assert.deepEqual(plan.argv, [runtimePath, '--data', '<dir>', '--port', String(port)]);
  assert.equal(h.children.length, 0);
  h.clean();
});

test('successive starts forward each stop once and wait for graceful exit', { timeout: 5000 }, async t => {
  const h = harness(t);
  for (const signal of signals) {
    const { child, done, pending } = await h.start();
    assert.deepEqual(child.forwarded, []);
    h.bus.emit(signal);
    h.bus.emit(signal);
    h.bus.emit(signals.find(other => other !== signal));
    await pending();
    assert.deepEqual(child.forwarded, [signal]);
    child.finish(0);
    assert.equal(await done, 0);
    assert.deepEqual(JSON.parse(h.output[0]).exit, { code: 0, signal: null });
    h.clean();
  }
  assert.deepEqual(h.children.map(child => child.forwarded), [['SIGTERM'], ['SIGINT']]);
});

for (const [code, signal] of [[13, null], [null, 'SIGTERM']]) {
  test('CLI reports child failure ' + (code ?? signal), { timeout: 5000 }, async t => {
    const h = harness(t);
    const { child, done } = await h.start();
    child.finish(code, signal);
    assert.equal(await done, 1);
    assert.equal(h.output.length, 1);
    assert.deepEqual(JSON.parse(h.output[0]).exit, { code, signal });
    assert.deepEqual(child.forwarded, []);
    h.clean();
  });
}

test('spawn error followed by close fails once and releases both handlers', { timeout: 5000 }, async t => {
  const h = harness(t);
  const { child, done } = await h.start(false);
  child.emit('error', Object.assign(new Error('spawn failed'), { code: 'ENOENT' }));
  child.emit('close', -2, null);
  assert.equal(await done, 1);
  assert.equal(h.errors.length + h.output.length, 1);
  h.clean();
});

test('interrupt before spawn waits for spawn and forwards only the first signal', async t => {
  const h = harness(t);
  const { child, done, pending } = await h.start(false);
  h.bus.emit('SIGINT');
  h.bus.emit('SIGTERM');
  await pending();
  assert.deepEqual(child.forwarded, []);
  child.emit('spawn');
  await pending();
  assert.deepEqual(child.forwarded, ['SIGINT']);
  child.finish(0);
  assert.equal(await done, 0);
  assert.deepEqual(h.errors, []);
  h.clean();
});

for (const [scenario, code, repeat] of [
  ['returns false', 'unknown', false],
  ['throws', 'EPERM', false],
  ['returns false before repeated signals', 'unknown', true]
]) {
  test('CLI waits for exit and fails once when relay ' + scenario, async t => {
    const h = harness(t);
    const { child, done, pending } = await h.start();
    const relay = t.mock.method(child, 'kill', () => {
      if (code === 'EPERM') throw Object.assign(new Error('relay denied'), { code });
      return false;
    });
    h.bus.emit('SIGTERM');
    await pending();
    const diagnostic = [`  aigentry serve: could not forward SIGTERM (${code}), waiting for runtime exit\n`];
    assert.deepEqual(h.errors, diagnostic);
    if (repeat) {
      h.bus.emit('SIGTERM');
      h.bus.emit('SIGINT');
      await pending();
    }
    assert.deepEqual(relay.mock.calls.map(call => call.arguments), [['SIGTERM']]);
    child.finish(0);
    assert.equal(await done, 1);
    assert.equal(h.output.length, 1);
    assert.deepEqual(JSON.parse(h.output[0]).exit, { code: 0, signal: null });
    assert.deepEqual(h.errors, diagnostic);
    h.clean();
  });
}
