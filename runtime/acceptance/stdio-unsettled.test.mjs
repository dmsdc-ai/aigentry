// B06.md B1, caller side — a detached settlement must fail closed at
// `requestBatch` before any terminal is parsed, and the CLI must turn that into
// a plain exit 1 with no success output and no internal detail.
//
// node --test, node built-ins only. No network, no services. The only real
// children are local dummies. One leaves a grandchild that ends by itself,
// possibly after the run; nothing waits for that, and nothing signals it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Writable } from 'node:stream';
import { Readable } from 'node:stream';
import { requestBatch } from '../adapter/client.mjs';
import { RuntimeError } from '../adapter/runtime.mjs';
import { runRuntimeVerb } from '../adapter/cli.mjs';

/** A runner stub: `requestBatch` is tested against a settlement, not a process. */
const runner = ({ stdout = '', code = 0, stdioDetached = false }) => async () => ({
  code, signal: null, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0),
  canceled: false, stdioDetached
});

const ONE = [{ id: 'a', op: 'ready', payload: {} }];
const TWO = [{ id: 'a', op: 'ready', payload: {} }, { id: 'b', op: 'ready', payload: {} }];
const term = (id, result) => JSON.stringify({ version: 1, id, result }) + '\n';

const ART = { path: '/unused', platform: process.platform, arch: process.arch, sha256: 'x' };
const batch = (requests, run) => requestBatch({ artifact: ART, cwd: os.tmpdir(), requests, run });

// ── requestBatch fails closed, before parsing ──────────────────────────────

test('B1: a detached settlement with an apparently complete terminal is refused', async () => {
  // The dangerous case: the frame looks perfectly valid and would have been
  // reported `ok`. Detachment means later frames may have been discarded, so
  // the batch is unresolved as a whole.
  await assert.rejects(
    () => batch(ONE, runner({ stdout: term('a', 42), stdioDetached: true })),
    (e) => {
      assert.ok(e instanceof RuntimeError, 'a typed RuntimeError');
      assert.equal(e.code, 'stdio_unsettled');
      return true;
    }
  );
});

test('B1: a detached settlement with an incomplete batch is refused, not reported unknown', async () => {
  // Two requests, one terminal: previously `a` would settle `ok` and `b`
  // `unknown`, laundering a discarded tail into a verdict.
  await assert.rejects(
    () => batch(TWO, runner({ stdout: term('a', 1), stdioDetached: true })),
    (e) => e.code === 'stdio_unsettled'
  );
});

test('B1: the refusal precedes parsing — malformed bytes cannot change the code', async () => {
  // If anything were parsed first, this would surface as `invalid_terminal`.
  // The detached check must win, which is what proves nothing was read.
  await assert.rejects(
    () => batch(ONE, runner({ stdout: 'not json at all\n', stdioDetached: true })),
    (e) => e.code === 'stdio_unsettled'
  );
  // Likewise an extra-frame violation, which is a different code entirely.
  await assert.rejects(
    () => batch(ONE, runner({ stdout: term('a', 1) + term('b', 2), stdioDetached: true })),
    (e) => e.code === 'stdio_unsettled'
  );
});

test('B1: no output at all plus detached is unsettled, never no_result', async () => {
  await assert.rejects(
    () => batch(ONE, runner({ stdout: '', stdioDetached: true })),
    (e) => e.code === 'stdio_unsettled'
  );
});

// ── controls: a clean settlement is untouched ──────────────────────────────

test('B1 control: a clean EOF still settles normally', async () => {
  const { settlements, exit } = await batch(ONE, runner({ stdout: term('a', 42) }));
  assert.equal(settlements.length, 1);
  assert.equal(settlements[0].status, 'ok');
  assert.equal(exit.code, 0);
});

test('B1 control: a missing terminal on a clean EOF is still unknown, not unsettled', async () => {
  // The distinction B1 is about: the engine genuinely answered nothing, and the
  // adapter is entitled to say so. Only detachment removes that entitlement.
  const { settlements } = await batch(TWO, runner({ stdout: term('a', 1) }));
  assert.deepEqual(settlements.map((s) => s.status), ['ok', 'unknown']);
});

// ── the CLI turns it into a plain exit 1, no success, no detail ─────────────

/** Collect what a stream was written, as one string. */
function sink() {
  const chunks = [];
  const s = new Writable({ write(c, _e, cb) { chunks.push(Buffer.from(c)); cb(); } });
  s.text = () => Buffer.concat(chunks).toString();
  return s;
}

// Only the folders this file made, by the exact paths mkdtemp returned. This runs
// when the file ends, also after a failure. It waits for no descendant: one that
// is still alive does not need its folder any more.
const ownDirs = [];
process.on('exit', () => {
  for (const dir of ownDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * A package root holding a dummy engine at the fixed path the CLI resolves:
 * `<metaRoot>/runtime/target/release/aigentry-runtime`. Real directories, a real
 * file,
 * no symlink on the subpath — the CLI refuses anything else.
 */
async function metaRootWithEngine(body) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'b06-cli-'));
  ownDirs.push(root);
  const dir = path.join(root, 'runtime', 'target', 'release');
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'aigentry-runtime');
  await fsp.writeFile(file, `#!${process.execPath}\n${body}`, { mode: 0o755 });
  const sha256 = createHash('sha256').update(await fsp.readFile(file)).digest('hex');
  return { root, sha256 };
}

test('B1: the CLI reports stdio_unsettled as exit 1, with no result and no detail', async () => {
  // A dummy engine that answers in full and then leaves a grandchild holding
  // stdout: the terminal is valid, so only the detached mark stops it.
  const { root, sha256 } = await metaRootWithEngine(`
    const { spawn } = require('node:child_process');
    const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1200)'], {
      stdio: ['ignore', 'inherit', 'ignore'], detached: false
    });
    g.unref();
    process.stdout.write(JSON.stringify({ version: 1, id: '1', result: { ok: true } }) + '\\n');
    process.exit(0);
  `);

  const stdout = sink();
  const stderr = sink();
  const code = await runRuntimeVerb({
    args: ['ready', '--sha256', sha256],
    metaRoot: root,
    stdin: Readable.from([Buffer.from(JSON.stringify({ task: 'T' }))]),
    stdout,
    stderr
  });

  assert.equal(code, 1, 'an unresolved batch is a failure exit, never 0');
  assert.equal(stdout.text(), '', 'no result is printed — nothing may look like success');

  const err = stderr.text();
  assert.match(err, /stdio_unsettled/, 'the stable category is reported');
  // No internals: not the message, not a path, not the payload, not the bytes
  // the engine wrote.
  assert.doesNotMatch(err, /pipes were still open|no terminal can be trusted/, 'no message text');
  assert.doesNotMatch(err, /aigentry-runtime|\/var\/folders|\/tmp/, 'no filesystem path');
  assert.doesNotMatch(err, /"ok"|result|task|T/, 'no payload or engine output');
  assert.ok(err.length < 120, `terse, got ${JSON.stringify(err)}`);
});

test('B1 control: the same dummy engine without a held pipe succeeds, exit 0', async () => {
  // Proves the test above fails for the detachment and not for the fixture.
  const { root, sha256 } = await metaRootWithEngine(`
    process.stdout.write(JSON.stringify({ version: 1, id: '1', result: { ok: true } }) + '\\n');
    process.exit(0);
  `);

  const stdout = sink();
  const stderr = sink();
  const code = await runRuntimeVerb({
    args: ['ready', '--sha256', sha256],
    metaRoot: root,
    stdin: Readable.from([Buffer.from(JSON.stringify({ task: 'T' }))]),
    stdout,
    stderr
  });

  assert.equal(code, 0, `expected success, stderr was ${JSON.stringify(stderr.text())}`);
  assert.equal(stdout.text(), JSON.stringify({ ok: true }) + '\n');
});
