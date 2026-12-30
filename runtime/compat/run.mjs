#!/usr/bin/env node
// Isolated runner for the compat/ regression suite. `run.sh` hands over to this
// file; Windows calls it directly. There is no other list and no other policy.
//
// Usage:  node compat/run.mjs <staged-input-root> [extra node --test args]
//
// <staged-input-root> holds the staged fixture trees (hub/ and work/ at least).
// Nothing is downloaded, copied, spawned as a service, or read from git: the
// runner sets the fixture variables and calls `node --test` without a shell,
// once per suite, so each suite answers for its own number of cases. The output
// is one TAP document: a suite per entry, the totals of all of them at the end.
//
// Two roots come from outside it, through variables the runner passes on as they are:
//   AIGENTRY_SDK_FIXTURE             .github/fixtures/sdk/stage.mjs builds it
//   AIGENTRY_STDIO_METADATA_FIXTURE  .github/fixtures/stdio/stage.mjs builds it
// Both scripts take `--from <folder>` for a run without downloads.
//
// Which suites exist, and what each one needs, is suites.tsv read by suites.mjs.
// A suite whose fixture is not staged is BLOCKED: named with the reason, not
// run, never counted as a pass — and the run exits non-zero, because a run that
// left a suite out has not measured what it was asked to measure.
//
// Exit status:
//   0  every suite ran with exactly the cases evidence.mjs holds for it, and all passed
//   2  usage, a missing root, or `node --test` could not start
//   3  a suite is BLOCKED or did not run, a case was skipped, a suite has another number of
//      cases than evidence.mjs holds for it, or the Windows evidence is missing, wrong, or on
//      a host that is not Windows
//   4  a nested suite nobody declared, or a declared suite that is gone
//   *  otherwise the status of `node --test`
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { judge, totalsOf } from './evidence.mjs';
import { collect } from './suites.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROGRAM = `node ${path.relative(process.cwd(), process.argv[1]) || 'run.mjs'}`;

const say = (line) => process.stderr.write(`${PROGRAM}: ${line}\n`);

function die(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

const [rootArg, ...rest] = process.argv.slice(2);
if (!rootArg || !fs.existsSync(rootArg) || !fs.statSync(rootArg).isDirectory()) {
  die(`usage: ${PROGRAM} <staged-input-root>   (directory containing hub/ and work/)`);
}
const ROOT = fs.realpathSync(path.resolve(rootArg));
for (const sub of ['hub', 'work']) {
  if (!fs.existsSync(path.join(ROOT, sub))) die(`missing fixture root: ${path.join(ROOT, sub)}`);
}

const ownScratch = process.env.AIGENTRY_SAFE_SCRATCH
  ? null
  : fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aigentry-compat-')));
const env = {
  ...process.env,
  AIGENTRY_SURFACE_FIXTURE: ROOT,
  AIGENTRY_HUB_FIXTURE: path.join(ROOT, 'hub'),
  AIGENTRY_WORK_FIXTURE: path.join(ROOT, 'work'),
  AIGENTRY_ADAPTER_DIR: process.env.AIGENTRY_ADAPTER_DIR || path.join(HERE, '..', 'adapter'),
  // One scratch directory outside the tree, so a suite never writes into it.
  AIGENTRY_SAFE_SCRATCH: process.env.AIGENTRY_SAFE_SCRATCH || ownScratch,
};
// Roots a staged input may or may not carry. An explicit value always wins, so a
// caller can point any of them somewhere else.
const OPTIONAL = {
  // Withheld from the repository (fixtures/NOTICE.md); CI stages it at run time.
  AIGENTRY_PTY_FIXTURE: path.join(ROOT, 'pty'),
  AIGENTRY_HTTP_FIXTURE: path.join(ROOT, 'http-source'),
  AIGENTRY_SDK_FIXTURE: path.join(ROOT, 'sdk'),
  // A RECORDED TRANSCRIPT, not an installed telepty: `stdiorec/` answers from
  // `recording.json` and refuses (named, exit 3) any request that differs from
  // what the released 0.11.4 server was observed to accept. Nothing
  // third-party is redistributed. A case that passes here is REPLAYED.
  AIGENTRY_STDIO_FIXTURE: path.join(ROOT, 'stdiorec'),
};
for (const [name, at] of Object.entries(OPTIONAL)) {
  if (!env[name] && fs.existsSync(at)) env[name] = at;
}

const { run: files, blocked, excluded, undeclared, missing } = collect({ root: HERE, env });

function reportGaps() {
  for (const e of blocked) say(`BLOCKED ${e.path}: ${e.why}. It did not run and is not a pass.`);
  for (const e of excluded.filter((x) => x.path.endsWith('.test.mjs'))) say(`excluded ${e.path}: ${e.why}`);
  for (const p of undeclared) say(`UNDECLARED ${p}: not in suites.tsv, so it did not run`);
  for (const p of missing) say(`MISSING ${p}: suites.tsv names it and the file is not there`);
}

// The replay states in its own header what it is, and that header is what this
// summary prints — so no reader of a CT log can mistake it for a live server.
const REPLAY = path.join(ROOT, 'stdiorec', 'recording.json');
function reportReplay() {
  if (env.AIGENTRY_STDIO_FIXTURE !== OPTIONAL.AIGENTRY_STDIO_FIXTURE || !fs.existsSync(REPLAY)) return;
  const { header } = JSON.parse(fs.readFileSync(REPLAY, 'utf8'));
  process.stderr.write(
    `${PROGRAM}: stdio fixture — ${header.what}\n`
    + `${PROGRAM}: the recording reached no daemon: pointed at ${header.daemonReach.pointedAt}, `
    + `nothing listening, ${header.daemonReach.probeTool} answered `
    + `${JSON.stringify(header.daemonReach.whatTheChildDid)}\n`
    + `${PROGRAM}: cases passing against it are REPLAYED, never live. `
    + `${(header.blocked ?? []).length} case(s) are not in the recording and need another root: `
    + `${(header.blocked ?? []).map((b) => b.case).join(', ') || 'none'}\n`,
  );
}

/** One suite by itself, printed as one entry of the document. */
function runSuite(file, number) {
  const suite = path.relative(HERE, file).split(path.sep).join('/');
  const child = spawnSync(
    process.execPath,
    ['--test', '--test-reporter=tap', ...rest, file],
    // The default buffer is 1 MiB, and overflowing it kills the run half way.
    { stdio: ['inherit', 'pipe', 'inherit'], env, maxBuffer: 64 * 1024 * 1024 },
  );
  const tap = child.stdout?.toString('utf8') ?? '';
  const lines = tap.split('\n').filter((line) => line && line !== 'TAP version 13').map((line) => `    ${line}\n`);
  const held = !child.error && child.status === 0;
  process.stdout.write(`# Subtest: ${suite}\n${lines.join('')}${held ? 'ok' : 'not ok'} ${number} - ${suite}\n`);
  return { suite, tap, held, error: child.error, status: child.status };
}

/** Runs everything there is to run and returns the exit status. */
function main() {
  reportGaps();
  if (files.length === 0) {
    say(`no runnable suite under ${HERE}`);
    return 3;
  }
  reportReplay();

  process.stdout.write('TAP version 13\n');
  const results = files.map((file, i) => runSuite(file, i + 1));
  const totals = results.map(({ tap }) => totalsOf(tap));
  const all = (name) => totals.reduce((sum, one) => sum + (one[name] || 0), 0);
  process.stdout.write(`1..${files.length}\n${Object.keys(totals[0]).map((name) => `# ${name} ${all(name)}\n`).join('')}`);

  const stopped = results.filter(({ error }) => error);
  for (const { suite, error } of stopped) say(`node --test did not complete ${suite}: ${error.message}`);
  if (stopped.length > 0) return 2;

  // Restate it after the TAP, so a reader of the tail cannot take the totals
  // for the whole suite.
  reportGaps();

  const failed = results.filter(({ held }) => !held);
  for (const { suite, status } of failed) say(`FAILED ${suite}: node --test ended with ${status ?? 'a signal'}`);
  if (failed.length > 0) return failed[0].status ?? 1;
  // "Zero tests ran" is a failure of the runner, not a clean run.
  if (all('tests') === 0) {
    say(`zero tests ran over ${files.length} file(s) — refusing to report success`);
    return 3;
  }
  if (undeclared.length > 0 || missing.length > 0) return 4;
  if (blocked.length > 0) {
    say(`${blocked.length} suite(s) BLOCKED: what ran passed, the blocked ones did not run`);
    return 3;
  }
  // A caller who asked for one group gets one group; only a whole run is counted.
  if (rest.some((a) => /^--test-(name-pattern|skip-pattern|only|shard)\b/.test(a))) {
    say('narrowed by the caller, so the totals of a whole run were not checked');
    return 0;
  }
  const LIST = path.join(HERE, 'support', 'windows-evidence.tsv');
  const { problems, summary } = judge({
    platform: process.platform,
    results,
    list: fs.existsSync(LIST) ? fs.readFileSync(LIST, 'utf8') : '',
  });
  if (problems.length > 0) {
    for (const { suite, tap } of results) {
      for (const line of tap.split('\n')) {
        if (/^\s*(not )?ok \d+ .*# (SKIP|TODO)\b/i.test(line)) say(`did not run: ${suite}: ${line.trim()}`);
      }
    }
    for (const problem of problems) say(problem);
    say(`not a whole run: ${all('pass')} passed, ${problems.length} fault(s)`);
    return 3;
  }
  if (summary) say(summary);
  return 0;
}

// Not process.exit: on Windows a pipe is written later, and the end of a long log would be lost.
try {
  process.exitCode = main();
} finally {
  if (ownScratch) fs.rmSync(ownScratch, { recursive: true, force: true });
}
