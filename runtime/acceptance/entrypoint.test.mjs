// Independent product-path acceptance for B01/B02 — bin/aigentry.js only.
//
// Everything here drives the REAL entrypoint as a child process: absolute
// `process.execPath`, an argv array, `shell:false`, a synthetic HOME, and a
// bounded wait on every spawn. Nothing touches the real HOME, no service is
// probed, and no production store is read.
//
// Two groups:
//   CH  — frozen characterization of version/help/unknown-command. These encode
//         current bytes and exit codes, and must keep passing unchanged.
//   TGT — the opt-in `runtime ready --sha256 <digest>` op, which does not exist
//         yet. These are the intended Red.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const RUNTIME_BIN = process.env.AIGENTRY_RUNTIME_BIN;
assert.ok(
  RUNTIME_BIN && path.isAbsolute(RUNTIME_BIN) && fs.existsSync(RUNTIME_BIN),
  'AIGENTRY_RUNTIME_BIN must be an absolute path to an existing aigentry-runtime binary'
);

// bin/aigentry.js, resolved from this file: <product>/runtime/acceptance -> <product>/bin
const CLI = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', 'bin', 'aigentry.js');
assert.ok(fs.existsSync(CLI), `entrypoint not found: ${CLI}`);

const PKG_VERSION = JSON.parse(
  fs.readFileSync(path.resolve(path.dirname(CLI), '..', 'package.json'), 'utf8')
).version;

const WALL_MS = 15_000;   // generous upper bound; a hang is a failure, not a pass
const EXIT = { OK: 0, FAILED: 1, USAGE: 2, INCONCLUSIVE: 7 };

/** A throwaway HOME/TMPDIR for one spawn. Never the real HOME. */
function synthHome(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `aigentry-ch-${tag}-`));
  return dir;
}

/**
 * Run the real CLI. Scrubbed env, argv array, shell:false, bounded wait.
 * @param {string[]} argv
 * @param {{stdin?:string, env?:object}} [opts]
 * @returns {Promise<{code:number|null, signal:string|null, stdout:string, stderr:string, timedOut:boolean}>}
 */
function runCli(argv, opts = {}) {
  const home = synthHome('home');
  const child = spawn(process.execPath, [CLI, ...argv], {
    shell: false,
    cwd: home,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      PATH: '/usr/bin:/bin',
      HOME: home,
      TMPDIR: home,
      AIGENTRY_RUNTIME_BIN: RUNTIME_BIN,
      ...(opts.env || {})
    }
  });

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });

  if (opts.stdin === undefined) child.stdin.end();
  else child.stdin.end(opts.stdin);

  return new Promise((resolve, reject) => {
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, WALL_MS);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut });
    });
  });
}

/** Assert the spawn neither hung nor died on a signal (never a false Red). */
function settled(r) {
  assert.equal(r.timedOut, false, `CLI did not settle within ${WALL_MS}ms`);
  assert.equal(r.signal, null, `CLI died on signal ${r.signal}`);
  return r;
}

// ── CH: frozen entrypoint characterization ──────────────────────────────────
// These assert the CURRENT bytes. Any new verb must leave them untouched.

test('CH version: all three spellings print the bare version, byte for byte', async () => {
  for (const argv of [['version'], ['-v'], ['--version']]) {
    const r = settled(await runCli(argv));
    assert.equal(r.code, EXIT.OK, `${argv[0]} exit`);
    assert.equal(r.stdout, `${PKG_VERSION}\n`, `${argv[0]} stdout bytes`);
    assert.equal(r.stderr, '', `${argv[0]} must write nothing to stderr`);
  }
});

test('CH help: all three spellings emit identical help on stdout, exit 0', async () => {
  const base = settled(await runCli(['help']));
  assert.equal(base.code, EXIT.OK);
  assert.equal(base.stderr, '');
  assert.match(base.stdout, /aigentry — Sovereign Brain OS for AI Agents/);
  assert.match(base.stdout, /Exit codes: 0 ok · 1 failed\/blocked · 2 usage · 7 inconclusive/);
  for (const argv of [['-h'], ['--help']]) {
    const r = settled(await runCli(argv));
    assert.equal(r.code, EXIT.OK, `${argv[0]} exit`);
    assert.equal(r.stdout, base.stdout, `${argv[0]} must match \`help\` byte for byte`);
  }
});

test('CH help lists every verb the 0.1.x surface documents', async () => {
  const { stdout } = settled(await runCli(['help']));
  for (const verb of ['status', 'compat', 'doctor', 'preflight', 'install', 'update',
    'rollback', 'start', 'sync', 'peer', 'devices', 'backup', 'version', 'help']) {
    assert.match(stdout, new RegExp(`aigentry ${verb}\\b`), `help must document \`${verb}\``);
  }
});

test('CH unknown command: exit 1, message on stderr, stdout empty', async () => {
  const r = settled(await runCli(['definitely-not-a-verb']));
  assert.equal(r.code, EXIT.FAILED);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, '  Unknown command: definitely-not-a-verb\n  Run: aigentry help\n');
});

// ── TGT: opt-in `runtime ready --sha256 <digest>` ───────────────────────────
// Not implemented yet — this group is the intended Red. One JSON payload on
// stdin, one JSON object on stdout, exit 0. Opt-in: absent the verb nothing in
// the CH group changes.

import { createHash } from 'node:crypto';
const DIGEST = createHash('sha256').update(fs.readFileSync(RUNTIME_BIN)).digest('hex');

const PAYLOAD = JSON.stringify({
  tasks: [{ id: 'a', completed: true, verified: true }, { id: 'b', deps: ['a'] }]
});

/** The one accepted shape: `runtime ready --sha256 <real digest>`. */
const readyArgv = (digest = DIGEST) => ['runtime', 'ready', '--sha256', digest];

test('TGT ready: satisfied deps are reported ready, exit 0, one JSON object', async () => {
  const r = settled(await runCli(readyArgv(), { stdin: PAYLOAD }));
  assert.equal(r.code, EXIT.OK, `stderr was: ${r.stderr}`);
  const parsed = JSON.parse(r.stdout);
  assert.deepEqual(parsed, { kind: 'ready', ready: ['b'] });
  // exactly one payload out, not a stream of them
  assert.equal(r.stdout.trimEnd().split('\n').filter((l) => l.trim()).length, 1);
});

test('TGT ready rejects a wrong --sha256 digest without running anything', async () => {
  const wrong = '0'.repeat(64);
  const r = settled(await runCli(readyArgv(wrong), { stdin: PAYLOAD }));
  assert.notEqual(r.code, EXIT.OK, 'a bad digest must never exit 0');
  assert.equal(r.stdout, '', 'a rejected digest must emit no result payload');
});

test('TGT ready rejects malformed stdin and a missing/unknown digest option', async () => {
  for (const stdin of ['', 'not json at all', '{"tasks":"nope"}', '{}']) {
    const r = settled(await runCli(readyArgv(), { stdin }));
    assert.notEqual(r.code, EXIT.OK, `malformed stdin accepted: ${JSON.stringify(stdin)}`);
    assert.equal(r.stdout, '', 'malformed input must emit no result payload');
  }
  for (const argv of [['runtime', 'ready'], ['runtime', 'ready', '--sha256'],
    ['runtime', 'ready', '--digest', DIGEST]]) {
    const r = settled(await runCli(argv, { stdin: PAYLOAD }));
    assert.notEqual(r.code, EXIT.OK, `accepted bad argv: ${argv.join(' ')}`);
  }
});

test('TGT runtime rejects an unknown op and never echoes sensitive input', async () => {
  const secret = 'SECRET-TOKEN-dummy-7f3a';
  const r = settled(await runCli(['runtime', 'definitely-not-an-op', '--sha256', DIGEST], {
    stdin: JSON.stringify({ tasks: [{ id: 'a', note: secret }] }),
    env: { AIGENTRY_DUMMY_TOKEN: secret }
  }));
  assert.notEqual(r.code, EXIT.OK, 'an unknown op must not exit 0');
  const all = r.stdout + r.stderr;
  assert.ok(!all.includes(secret), 'the CLI must not echo payload/env secrets');
  assert.ok(!all.includes(RUNTIME_BIN), 'the CLI must not leak the runtime path');
});
