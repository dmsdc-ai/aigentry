// Acceptance test for the opt-in local CLI route (B01/B02/B06 P1-P2, task 1384):
//
//     node bin/aigentry.js runtime <op> --sha256 <hex>   < one-JSON-payload
//
// Everything here drives the *real* CLI as a child process. No adapter function
// is imported and no runner is injected: what is asserted is the argv, stdin,
// stdout, stderr and exit code an operator actually sees.
//
// The engine is a scratch copy only. `AIGENTRY_RUNTIME_BIN` names a locally
// built `aigentry-runtime` for this test to copy into the scratch package; it is
// never read by the CLI itself — the CLI has one fixed package-local path and no
// caller override, which is the point of several assertions below.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.resolve(HERE, '..', '..');            // the product package root

// lay1 section 3: the roots this fixture copies come from one source — the
// installer's own `REQUIRED_PACKAGE_ROOTS` — instead of a literal list restated
// in every suite. Under the re-homed entry (`bin/aigentry.js` + `lib/*.js`) a
// copy without `lib/` cannot load at all, and a list restated here is a list
// that has to be remembered. Only roots present in PKG are copied.
const { REQUIRED_PACKAGE_ROOTS } =
  await import(path.join(PKG, 'modules', 'installer', 'artifacts.mjs'));
const SHIPPED_PARTS = [
  ...REQUIRED_PACKAGE_ROOTS.filter((part) => fs.existsSync(path.join(PKG, part))),
  'package.json',
];
// The name the CLI looks for is fixed by the route; where the test *sources* a
// build from is not. Keeping the two apart lets AIGENTRY_RUNTIME_BIN point at a
// file with any name (a specific build under test, say) and still have it staged
// where the CLI will actually look.
const ENGINE_NAME = process.platform === 'win32' ? 'aigentry-runtime.exe' : 'aigentry-runtime';
const REAL_BIN = process.env.AIGENTRY_RUNTIME_BIN
  || path.join(PKG, 'runtime', 'target', 'release', ENGINE_NAME);
const POSIX = process.platform !== 'win32';            // no Windows contract is claimed
const WALL_MS = 20_000;

/** A scratch package: enough of the real tree for `bin/aigentry.js` to run. */
async function scratchPackage(t, { engine = 'real' } = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'aigentry-cli-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  for (const part of SHIPPED_PARTS) {
    await fsp.cp(path.join(PKG, part), path.join(dir, part), { recursive: true });
  }
  await fsp.cp(path.join(PKG, 'runtime', 'adapter'),
    path.join(dir, 'runtime', 'adapter'), { recursive: true });
  const release = path.join(dir, 'runtime', 'target', 'release');
  await fsp.mkdir(release, { recursive: true });
  const target = path.join(release, ENGINE_NAME);
  if (engine === 'real') {
    await fsp.copyFile(REAL_BIN, target);
    await fsp.chmod(target, 0o755);
  } else if (engine === 'corrupt') {
    await fsp.writeFile(target, 'not the engine\n');
    await fsp.chmod(target, 0o755);
  }                                                    // engine === 'none': nothing placed
  return { dir, target };
}

const sha256 = async (file) => {
  const { createHash } = await import('node:crypto');
  return createHash('sha256').update(await fsp.readFile(file)).digest('hex');
};

/** Run the scratch CLI once. `stdin: null` leaves the pipe open and unwritten. */
function cli(dir, args, { stdin = '', closeStdin = true, env = {}, onSpawn } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(dir, 'bin', 'aigentry.js'), ...args], {
      cwd: dir, stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH || '', ...env }
    });
    onSpawn?.(child);
    const out = [];
    const err = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('the CLI did not exit within the test wall clock (hang)'));
    }, WALL_MS);
    timer.unref?.();
    child.once('error', reject);
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        code, signal,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8')
      });
    });
    child.stdin.on('error', () => {});
    if (closeStdin) child.stdin.end(stdin);
    else child.stdin.write(stdin);
  });
}

const READY_PAYLOAD = JSON.stringify({ tasks: [{ id: 't1', status: 'pending', deps: [] }] });

// ── the existing surface is untouched ───────────────────────────────────────

test('old verbs keep their output and exit codes', async (t) => {
  const { dir } = await scratchPackage(t, { engine: 'none' });
  const version = await cli(dir, ['version']);
  assert.equal(version.code, 0);
  assert.match(version.stdout, /^\d+\.\d+\.\d+/);

  const help = await cli(dir, ['help']);
  assert.equal(help.code, 0);
  // "the local UI runtime" is pre-existing help text; what must stay absent is
  // the new *verb* — this route is opt-in and undocumented in the public help.
  assert.doesNotMatch(help.stdout, /runtime <op>|runtime ready|--sha256/,
    'the new route stays out of the public help');

  const unknown = await cli(dir, ['nope']);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /Unknown command: nope/);
});

// ── help, usage and argv ────────────────────────────────────────────────────

test('runtime --help needs no engine at all', async (t) => {
  const { dir } = await scratchPackage(t, { engine: 'none' });
  const r = await cli(dir, ['runtime', '--help']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /runtime <op> --sha256/);
  for (const op of ['ready', 'handoff-next', 'diagnose', 'context', 'audit', 'precheck',
    'events-query']) {
    assert.match(r.stdout, new RegExp(op), `${op} is documented`);
  }
});

test('unknown args are usage 2 and never wait on stdin', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  const cases = [
    [[]],                                             // no op
    [['echo', '--sha256', hex]],                      // op outside the allowlist
    [['snapshot', '--sha256', hex]],                  // served by the engine, not allowlisted
    [['ready']],                                      // digest is mandatory
    [['ready', '--sha256']],                          // value missing
    [['ready', '--sha256', 'XYZ']],                   // not lowercase hex
    [['ready', '--sha256', hex.slice(0, 63)]],        // wrong length
    [['ready', '--sha256', hex, '--bin', '/tmp/x']],  // no caller override exists
    [['ready', '--sha256', hex, 'extra']]             // stray operand
  ];
  for (const [args] of cases) {
    // stdin is left open and empty: a route that reads before validating hangs.
    const r = await cli(dir, ['runtime', ...args], { closeStdin: false });
    assert.equal(r.code, 2, `usage exit for: ${JSON.stringify(args)}`);
    assert.equal(r.stdout, '', 'a usage error writes nothing to stdout');
  }
});

// ── the happy path, against the real engine ─────────────────────────────────

test('a real ready call answers one raw result line and exits 0', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const r = await cli(dir, ['runtime', 'ready', '--sha256', await sha256(target)],
    { stdin: READY_PAYLOAD });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, '', 'nothing is written to stderr on success');
  assert.equal(r.stdout.at(-1), '\n', 'exactly one newline terminates the result');
  assert.equal(r.stdout.split('\n').filter(Boolean).length, 1, 'one line only');
  const result = JSON.parse(r.stdout);
  // The *result* is printed, not the envelope: no version/id wrapper leaks out.
  assert.deepEqual(result, { kind: 'ready', ready: ['t1'] });
});

test('handoff-next goes through the same route', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const r = await cli(dir, ['runtime', 'handoff-next', '--sha256', await sha256(target)],
    { stdin: JSON.stringify({ status: 'pending' }) });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { next: ['claimed'] });
});

test('an engine error is exit 1 with a stable code and no payload echo', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const secret = 'g1a2v3e4a5w6a7y8';
  const r = await cli(dir, ['runtime', 'ready', '--sha256', await sha256(target)],
    { stdin: JSON.stringify({ tasks: secret }) });
  assert.equal(r.code, 1);
  assert.equal(r.stdout, '', 'a failed call prints no result');
  assert.match(r.stderr, /tasks_must_be_array/, 'the engine error category is reported');
  assert.doesNotMatch(r.stderr, new RegExp(secret), 'the payload is never echoed');
  assert.doesNotMatch(r.stderr, /[/\\]/, 'no filesystem path appears in the message');
});

// ── integrity, path and input refusals ──────────────────────────────────────

test('a wrong digest refuses to run the engine', async (t) => {
  const { dir } = await scratchPackage(t);
  const wrong = 'a'.repeat(64);
  const r = await cli(dir, ['runtime', 'ready', '--sha256', wrong], { stdin: READY_PAYLOAD });
  assert.equal(r.code, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /digest/i);
  assert.doesNotMatch(r.stderr, /[/\\]/, 'the artifact path is not disclosed');
});

test('a corrupt engine fails closed on the digest, not on its output', async (t) => {
  const { dir, target } = await scratchPackage(t, { engine: 'corrupt' });
  const r = await cli(dir, ['runtime', 'ready', '--sha256', await sha256(target)],
    { stdin: READY_PAYLOAD });
  assert.equal(r.code, 1);                 // digest matches, so this is a wire failure
  assert.equal(r.stdout, '');
});

test('a missing engine is a runtime failure, not a crash', async (t) => {
  const { dir } = await scratchPackage(t, { engine: 'none' });
  const r = await cli(dir, ['runtime', 'ready', '--sha256', 'b'.repeat(64)],
    { stdin: READY_PAYLOAD });
  assert.equal(r.code, 1);
  assert.equal(r.stdout, '');
  assert.doesNotMatch(r.stderr, /[/\\]/);
});

test('a symlink along the package subpath is refused', { skip: !POSIX }, async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  const elsewhere = path.join(dir, 'elsewhere');
  await fsp.mkdir(elsewhere, { recursive: true });
  await fsp.rename(path.join(dir, 'runtime', 'target', 'release'),
    path.join(elsewhere, 'release'));
  fs.symlinkSync(path.join(elsewhere, 'release'),
    path.join(dir, 'runtime', 'target', 'release'));
  const r = await cli(dir, ['runtime', 'ready', '--sha256', hex], { stdin: READY_PAYLOAD });
  assert.equal(r.code, 1, 'the digest still matches, so only the symlink can refuse this');
  assert.equal(r.stdout, '');
});

// ── stdin: one payload, not an envelope ─────────────────────────────────────

test('malformed stdin is refused before the engine runs', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  const bad = [
    '',                                         // no payload at all
    '   ',
    '{"tasks":[]',                              // truncated
    '{"tasks":[]} {"tasks":[]}',                // two values, not one
    '{"tasks":[]}\n{"tasks":[]}\n',             // a JSON-lines stream, not a payload
    '{"version":1,"id":"a","op":"ready","payload":{"tasks":[]}}'  // an envelope
  ];
  for (const stdin of bad.slice(0, 5)) {
    const r = await cli(dir, ['runtime', 'ready', '--sha256', hex], { stdin });
    assert.equal(r.code, 2, `malformed stdin is a usage error: ${JSON.stringify(stdin)}`);
    assert.equal(r.stdout, '');
  }
  // An envelope is well-formed JSON, so it is *sent as the payload* and the
  // engine judges it: the CLI never unwraps or re-wraps a caller envelope.
  const env = await cli(dir, ['runtime', 'ready', '--sha256', hex], { stdin: bad[5] });
  assert.equal(env.code, 1);
  assert.match(env.stderr, /tasks_must_be_array/);
});

test('an unrepresentable number is rejected, never silently rounded', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  // The request frame is encoded by the unchanged `encodeFrame`, which goes
  // through JSON.stringify: a literal JavaScript cannot hold exactly would be
  // sent to the engine rounded. Such a payload is refused instead (exit 2).
  for (const lit of ['123456789012345678901234567890', '9007199254740993', '1e400']) {
    const r = await cli(dir, ['runtime', 'ready', '--sha256', hex],
      { stdin: `{"tasks":[],"cursor":${lit}}` });
    assert.equal(r.code, 2, `refused: ${lit}`);
    assert.equal(r.stdout, '', 'nothing is sent and nothing is printed');
  }
  // A number that round-trips exactly is still accepted, unchanged.
  const ok = await cli(dir, ['runtime', 'ready', '--sha256', hex],
    { stdin: '{"tasks":[],"cursor":9007199254740991}' });
  assert.equal(ok.code, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout), { kind: 'ready', ready: [] });
});

test('no environment variable can redirect the engine', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  const r = await cli(dir, ['runtime', 'ready', '--sha256', hex], {
    stdin: READY_PAYLOAD,
    env: { AIGENTRY_RUNTIME_BIN: '/nonexistent/engine', PATH: process.env.PATH || '' }
  });
  assert.equal(r.code, 0, 'the fixed package-local path is used regardless of the env');
  assert.deepEqual(JSON.parse(r.stdout), { kind: 'ready', ready: ['t1'] });
});

// ── cancellation ────────────────────────────────────────────────────────────

test('Ctrl-C ends the call and leaves no engine behind', { skip: !POSIX }, async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  let pid = null;
  // stdin stays open, so the engine is started and then waits: the only thing
  // that can end this run is the interrupt.
  const r = await cli(dir, ['runtime', 'ready', '--sha256', hex], {
    closeStdin: false,
    onSpawn: (child) => {
      pid = child.pid;
      setTimeout(() => { try { child.kill('SIGINT'); } catch { /* gone */ } }, 1500).unref?.();
    }
  });
  assert.notEqual(r.code, 0, 'an interrupted call never reports success');
  assert.equal(r.stdout, '', 'no result is printed for an interrupted call');
  // The CLI process itself is reaped; nothing of ours is left running.
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

// ── MUST-1: an interrupt AFTER the engine was spawned ───────────────────────
//
// The cancellation case above interrupts while stdin is still being read, so it
// never exercises the spawned-child path. The unchanged runner does not throw on
// cancellation — it sets `canceled` and returns normally, and `requestBatch`
// drops that flag — so a SIGINT landing after the spawn used to be read as an
// ordinary settlement: `unknown` → exit 1, or a terminal written just before the
// signal → exit 0, a "clean result" of a run the operator interrupted.
//
// The engine here is a deterministic local stand-in staged into the scratch
// package at the one fixed path, so timing is controlled rather than raced
// against the real engine's speed. It is an executable the CLI validates and
// spawns exactly like any other; nothing about the route is stubbed out.

/** Stage `script` as the scratch package's engine. Returns its real digest. */
async function stageDummyEngine(dir, script) {
  const target = path.join(dir, 'runtime', 'target', 'release', ENGINE_NAME);
  await fsp.writeFile(target, `#!${process.execPath}\n${script}`);
  await fsp.chmod(target, 0o755);
  return sha256(target);
}

// The child's cwd is the package root, so it announces itself with a marker
// file there: the test waits for that marker and only then signals, which is
// what makes "after the spawn" a fact rather than a hopeful sleep.
const MARKER = 'engine-started';
const PID_FILE = 'engine-pid';

/** Writes nothing and stays alive: a SIGINT lands with no terminal yet. */
const SILENT_ENGINE = `
const fs = require('fs');
process.on('SIGTERM', () => {});            // ignored, so the reap must escalate
fs.writeFileSync('${PID_FILE}', String(process.pid));
fs.writeFileSync('${MARKER}', 'y');
process.stdin.resume();
setTimeout(() => process.exit(0), 20000);   // independent fallback, never reached
`;

/** Writes one valid terminal, then stays alive: the signal lands after it. */
const EARLY_TERMINAL_ENGINE = `
const fs = require('fs');
process.stdout.write(JSON.stringify({version:1,id:'1',result:{kind:'ready',ready:[]}}) + '\\n');
process.on('SIGTERM', () => {});
fs.writeFileSync('${PID_FILE}', String(process.pid));
fs.writeFileSync('${MARKER}', 'y');
process.stdin.resume();
setTimeout(() => process.exit(0), 20000);
`;

/** Bounded sleep whose timer is always cleared on settle. */
function sleep(ms) {
  let t;
  return new Promise((resolve) => { t = setTimeout(resolve, ms); })
    .finally(() => clearTimeout(t));
}

const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };

/** Resolve once `name` appears under `dir`, or reject at `limitMs`. */
async function waitForFile(dir, name, limitMs = 10_000) {
  const until = Date.now() + limitMs;
  for (;;) {
    const full = path.join(dir, name);
    if (fs.existsSync(full)) return read(full);
    if (Date.now() > until) throw new Error(`"${name}" never appeared (${limitMs}ms)`);
    await sleep(25);
  }
}

/** Run the route against a staged dummy engine and interrupt it after spawn. */
async function interruptAfterSpawn(t, script) {
  const { dir } = await scratchPackage(t, { engine: 'none' });
  const hex = await stageDummyEngine(dir, script);
  let cliPid = null;
  const run = cli(dir, ['runtime', 'ready', '--sha256', hex], {
    stdin: READY_PAYLOAD,                    // read and closed: the spawn happens
    onSpawn: (child) => { cliPid = child.pid; }
  });
  await waitForFile(dir, MARKER);            // the engine is provably running
  const enginePid = Number(read(path.join(dir, PID_FILE)));
  process.kill(cliPid, 'SIGINT');
  return { r: await run, enginePid, cliPid };
}

test('MUST-1: SIGINT after the spawn, before any terminal, exits 130', async (t) => {
  const { r, enginePid } = await interruptAfterSpawn(t, SILENT_ENGINE);
  assert.equal(r.code, 130, 'an interrupt is reported as an interrupt, not as a failure');
  assert.equal(r.stdout, '', 'no result is printed');
  assert.doesNotMatch(r.stderr, /no_result|unknown/,
    'a cancellation is never reported as a failed or unknown settlement');
  // Reaped, and reaped despite the engine ignoring SIGTERM: no orphan is left.
  await sleep(300);
  assert.throws(() => process.kill(enginePid, 0), { code: 'ESRCH' },
    'the spawned engine is dead, not orphaned');
});

test('MUST-1: SIGINT after a valid terminal is not a late success', async (t) => {
  const { r, enginePid } = await interruptAfterSpawn(t, EARLY_TERMINAL_ENGINE);
  assert.equal(r.code, 130, 'an interrupted run never exits 0');
  assert.equal(r.stdout, '', 'a terminal written before the signal is not printed');
  await sleep(300);
  assert.throws(() => process.kill(enginePid, 0), { code: 'ESRCH' });
});

// ── a stdin that never closes must not wait forever ─────────────────────────
//
// With no deadline the route waits for a payload that is not coming: no engine
// has been started and no signal is on its way, so the process simply sits
// there. The shipped bound must therefore be finite — and it must stay out of
// the caller's hands, so the fast bound used here is an in-process parameter of
// `runRuntimeVerb`, reachable only by a test that imports the adapter. The
// published CLI never passes it and no flag or environment variable sets it.

const ADAPTER = path.join(PKG, 'runtime', 'adapter', 'cli.mjs');

/** A stdin that stays open and never delivers a byte. */
function silentStdin() {
  return new Readable({ read() { /* never pushes, never ends */ } });
}

/** Collect what the verb writes, so nothing reaches the real stdio. */
const sink = () => {
  const parts = [];
  return { write: (s) => parts.push(s), text: () => parts.join('') };
};

// The silent stream holds no handle, and the verb's own deadline timer is unref'd
// on purpose: with an empty event loop the runner cancels this case, and every
// case after it, before the deadline acts. This referenced timer stands in for
// the pipe a real caller would hold open. It allows the last whole millisecond
// the case accepts, and it only rejects, outside the verb: a failure, never a
// result.
const GUARD_MS = 9_999;

/** Race `call` against the guard, whose timer is cleared on every outcome. */
const withGuard = (call) => {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`guard: the verb did not settle within ${GUARD_MS}ms`)),
      GUARD_MS
    );
  });
  return Promise.race([call, guard]).finally(() => clearTimeout(timer));
};

test('an open, silent stdin is bounded by a finite deadline', async () => {
  const { runRuntimeVerb, STDIN_DEADLINE_MS } = await import(ADAPTER);
  assert.ok(Number.isInteger(STDIN_DEADLINE_MS) && STDIN_DEADLINE_MS > 0
    && Number.isFinite(STDIN_DEADLINE_MS), 'the shipped deadline is finite');

  const stdout = sink();
  const stderr = sink();
  const started = Date.now();
  const code = await withGuard(runRuntimeVerb({
    args: ['ready', '--sha256', 'c'.repeat(64)],
    metaRoot: PKG, stdin: silentStdin(), stdout, stderr,
    bounds: { stdinMs: 700 }                 // test-only seam, never from argv
  }));
  assert.equal(code, 2, 'an unanswered stdin is an input problem, not a failure');
  assert.match(stderr.text(), /payload_deadline/, 'the reason says what expired');
  assert.equal(stdout.text(), '', 'nothing is printed');
  assert.ok(Date.now() - started < 10_000, 'it ended on its own, bounded');
});

test('the stdin deadline has no public override', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  // A timeout is not an option on this route: it is an unknown option like any
  // other, and an unknown option is settled before stdin is touched.
  for (const extra of [['--timeout', '1'], ['--stdin-timeout=1'], ['--deadline', '1']]) {
    const r = await cli(dir, ['runtime', 'ready', '--sha256', hex, ...extra],
      { closeStdin: false });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /unknown option/);
  }
  // Nor does an environment variable reach it: the fast bound above is an
  // in-process parameter, and the published entry point passes none.
  const r = await cli(dir, ['runtime', 'ready', '--sha256', hex], {
    stdin: READY_PAYLOAD,
    env: { PATH: process.env.PATH || '', AIGENTRY_RUNTIME_STDIN_MS: '1' }
  });
  assert.equal(r.code, 0, 'the env var is simply not read');
});

// ── C10: the events-query consumer ──────────────────────────────────────────

const EVENTS_NDJSON = [
  '{"kind":"task","role":"coder","payload":{"id":"t1"}}',
  '',                                        // blank: not an event, not scanned
  '   ',                                     // whitespace-only: likewise
  'not json at all',                         // malformed non-blank: scanned, skipped
  '{"kind":"task","role":"coder","payload":{"id":"t2"}}'
].join('\n');

const eventsPayload = (extra = {}) => JSON.stringify({
  files: [{ emitter: 'alpha', date: '2026-01-01', content: EVENTS_NDJSON }],
  ...extra
});

test('C10: events-query is on the allowlist and projects with jqFilter', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const r = await cli(dir, ['runtime', 'events-query', '--sha256', await sha256(target)],
    { stdin: eventsPayload({ jqFilter: '.payload.id' }) });
  assert.equal(r.code, 0, r.stderr);
  // One synthetic valid pair, one corrupt line, two blank lines: the corrupt
  // line is scanned and skipped, the blank ones are not events at all.
  assert.deepEqual(JSON.parse(r.stdout), { rows: ['t1', 't2'], matched: 2, scanned: 3 });
});

test('C10: no projection returns whole events, order as given', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const r = await cli(dir, ['runtime', 'events-query', '--sha256', await sha256(target)],
    { stdin: eventsPayload() });
  assert.equal(r.code, 0, r.stderr);
  const answer = JSON.parse(r.stdout);
  assert.equal(answer.scanned, 3);
  assert.equal(answer.matched, 2);
  assert.deepEqual(answer.rows.map((e) => e.payload.id), ['t1', 't2'],
    'caller file order and within-file line order are preserved');
});

test('C10: an unsupported option is refused by name, not ignored', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  // Engine-side refusals (another owner): asserted here only as the consumer
  // reporting them faithfully — stable token, exit 1, nothing echoed.
  for (const [extra, token] of [
    [{ since: '1h' }, 'unsupported_option_since'],
    [{ until: '1h' }, 'unsupported_option_until'],
    [{ baseDir: '/tmp/secret-dir' }, 'unknown_option']
  ]) {
    const r = await cli(dir, ['runtime', 'events-query', '--sha256', hex],
      { stdin: eventsPayload(extra) });
    assert.equal(r.code, 1, `${token} is a failure, not an empty result`);
    assert.equal(r.stdout, '', 'an empty result would be misread as "no matches"');
    assert.match(r.stderr, new RegExp(token));
    assert.doesNotMatch(r.stderr, /secret-dir/, 'no caller value is echoed');
  }
});

test('C10: a jqFilter not starting with a dot is refused', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const r = await cli(dir, ['runtime', 'events-query', '--sha256', await sha256(target)],
    { stdin: eventsPayload({ jqFilter: 'payload.id' }) });
  assert.equal(r.code, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /jq_filter_must_start_with_dot/);
});

test('C10: only the exact op name routes; stdin is the only source', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  // `events`, `events_query` and `query` are `unknown_op` in the engine and are
  // not on this allowlist either, so they never leave the consumer: usage 2.
  for (const op of ['events', 'events_query', 'query']) {
    const r = await cli(dir, ['runtime', op, '--sha256', hex], { closeStdin: false });
    assert.equal(r.code, 2, `${op} is not this route`);
  }
  // No log discovery: with no files the answer is empty, and nothing on disk is
  // read to fill it in.
  const empty = await cli(dir, ['runtime', 'events-query', '--sha256', hex],
    { stdin: JSON.stringify({ files: [] }) });
  assert.equal(empty.code, 0, empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout), { rows: [], matched: 0, scanned: 0 });
});

test('C10: an invalid jqFilter is refused even when no row matches', async (t) => {
  const { dir, target } = await scratchPackage(t);
  // MUST-5 was that the jq expression was validated only when a row was actually
  // pushed, so an invalid filter matching nothing came back as a clean empty
  // result — the one answer a caller is most likely to misread as "no matches".
  // The requirement is unconditional: a filter that is not accepted is refused
  // whether or not anything matched. No permissive alternative is allowed here;
  // an engine that answers 0 rows instead fails this case, by design.
  const r = await cli(dir, ['runtime', 'events-query', '--sha256', await sha256(target)],
    { stdin: eventsPayload({ jqFilter: 'payload.id', kind: 'no-such-kind' }) });
  assert.equal(r.code, 1, 'an invalid filter is a refusal, never an empty result');
  assert.equal(r.stdout, '', 'nothing is printed');
  assert.match(r.stderr, /jq_filter_must_start_with_dot/, 'refused by its own code');
});
