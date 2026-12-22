#!/usr/bin/env node
// Isolated runner for the compat/ regression suite — the
// shell-free equivalent of `run.sh`, so the suite can be run on Windows, where
// `/bin/sh`, `exec` and the `*.test.mjs` glob do not exist.
//
// Usage:  node compat/run.mjs <staged-input-root> [extra node --test args]
//
// Three differences from `run.sh`, each deliberate:
//
//   1. **It runs all eleven test files, not seven.** `run.sh` globs
//      `"$HERE"/*.test.mjs`, which the shell expands one level only, so
//      `http/handler`, `sdk/exports`, `sdk/logger` and `stdio/mcp-stdio` are
//      silently left out of every run. This walks the directory instead.
//   2. **It exits non-zero when zero tests ran.** A runner that finds nothing
//      and reports success is worse than one that fails: that is exactly how a
//      broken glob or a missing checkout looks from the outside.
//   3. No shell. `node --test` is spawned directly, with the fixture
//      variables in the child's environment rather than in a `VAR=x cmd`
//      prefix, which is shell syntax.
//
// Everything else is held identical on purpose: the same one argument, the
// same hub/work precondition (`pty/` is withheld from the public tree, so the
// two suites that read it are reported as not runnable rather than demanded
// as a precondition), the same fixture variables, the same
// TAP reporter, and the same pass-through of extra `node --test` arguments.
// Nothing is downloaded, copied, spawned as a service, or read from git.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROGRAM = `node ${path.relative(process.cwd(), process.argv[1]) || 'run.mjs'}`;

function die(message, code = 2) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

const [rootArg, ...rest] = process.argv.slice(2);
if (!rootArg || !fs.existsSync(rootArg) || !fs.statSync(rootArg).isDirectory()) {
  die(`usage: ${PROGRAM} <staged-input-root>   (directory containing hub/ and work/)`);
}
const ROOT = fs.realpathSync(path.resolve(rootArg));
for (const sub of ['hub', 'work']) {
  if (!fs.existsSync(path.join(ROOT, sub))) die(`missing fixture root: ${path.join(ROOT, sub)}`);
}

/**
 * `pty/` is withheld from the public tree: no LICENSE text at its root and the
 * decision to publish it is not this suite's to make (see `fixtures/NOTICE.md`).
 * The suites that read it are therefore NOT RUNNABLE from the public tree. They
 * are named, excluded and reported — never skipped in silence, and never
 * counted as a pass. Supplying the tree yourself, or pointing
 * AIGENTRY_PTY_FIXTURE at a telepty 0.11.4 root, brings them straight back.
 */
const WITHHOLDABLE = [
  {
    fixture: 'fixtures/pty',
    root: process.env.AIGENTRY_PTY_FIXTURE || path.join(ROOT, 'pty'),
    suites: ['telepty-compat.test.mjs', 'telepty-plan-cli.test.mjs'],
  },
  {
    // `fixtures/sdk` is withheld for a second reason as well as its licence
    // position: it is not self-contained. `aigentry-logger/dist/schema.js`
    // imports `ajv`, and `exports.test.mjs` needs `@dmsdc-ai/aigentry-
    // orchestrator`, neither of which is in this set. Point
    // AIGENTRY_SDK_FIXTURE at a root that resolves both and the suites run.
    fixture: 'fixtures/sdk',
    root: process.env.AIGENTRY_SDK_FIXTURE || path.join(ROOT, 'sdk'),
    suites: ['exports.test.mjs', 'logger.test.mjs'],
  },
];
const PTY_ROOT = WITHHOLDABLE[0].root;
const PTY_WITHHELD = !fs.existsSync(PTY_ROOT);

/**
 * Every `*.test.mjs` under compat/, at any depth, in a stable order —
 * **except under `fixtures/`**. The staged fixture trees are captured
 * packages and carry test files of their own (`fixtures/work/tests/*.test.mjs`,
 * six of them): they are bytes under test, never suites to run.
 */
function suites(dir) {
  return fs.readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((entry) => {
      const at = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === 'fixtures' ? [] : suites(at);
      return entry.isFile() && entry.name.endsWith('.test.mjs') ? [at] : [];
    });
}

const all = suites(HERE);
const withheld = WITHHOLDABLE
  .filter((entry) => !fs.existsSync(entry.root))
  .map((entry) => ({
    fixture: entry.fixture,
    files: all.filter((f) => entry.suites.includes(path.basename(f))),
  }))
  .filter((entry) => entry.files.length > 0);
const excluded = new Set(withheld.flatMap((entry) => entry.files));
const files = all.filter((f) => !excluded.has(f));
if (files.length === 0) die(`${PROGRAM}: no test files found under ${HERE}`);
function reportWithheld() {
  for (const entry of withheld) {
    process.stderr.write(
      `${PROGRAM}: not runnable from the public tree: fixture withheld — `
      + `${entry.fixture} (${entry.files.map((f) => path.relative(HERE, f)).join(', ')}). `
      + 'These suites did not run and are not counted as passing.\n',
    );
  }
}
reportWithheld();

// The nested suites read three more fixture variables that `run.sh`'s stated
// contract never mentions, because `run.sh` could not reach those files at all.
// Two of the three roots now live in `fixtures/` and are set from there; the
// third cannot be packaged (see `fixtures/NOTICE.md`) and is only honoured from
// the environment. An explicit value always wins, so a caller can point any of
// them somewhere else.
const PACKAGED = {
  AIGENTRY_HTTP_FIXTURE: path.join(ROOT, 'http-source'),
  AIGENTRY_SDK_FIXTURE: path.join(ROOT, 'sdk'),
  // A RECORDED TRANSCRIPT, not an installed telepty: `stdiorec/` answers from
  // `recording.json` and refuses (named, exit 3) any request that differs from
  // what the released 0.11.4 server was observed to accept. Nothing
  // third-party is redistributed. A case that passes here is REPLAYED.
  AIGENTRY_STDIO_FIXTURE: path.join(ROOT, 'stdiorec'),
};
const fixtures = {};
for (const [name, at] of Object.entries(PACKAGED)) {
  if (process.env[name]) continue;
  if (fs.existsSync(at)) fixtures[name] = at;
}

// The replay states in its own header what it is, and that header is what this
// summary prints — so no reader of a CT log can mistake it for a live server.
const REPLAY = path.join(ROOT, 'stdiorec', 'recording.json');
if (fixtures.AIGENTRY_STDIO_FIXTURE && fs.existsSync(REPLAY)) {
  const { header } = JSON.parse(fs.readFileSync(REPLAY, 'utf8'));
  process.stderr.write(
    `${PROGRAM}: stdio fixture — ${header.what}\n`
    + `${PROGRAM}: the recording reached no daemon: pointed at ${header.daemonReach.pointedAt}, `
    + `nothing listening, ${header.daemonReach.probeTool} answered `
    + `${JSON.stringify(header.daemonReach.whatTheChildDid)}\n`
    + `${PROGRAM}: cases passing against it are REPLAYED, never live. `
    + `${(header.blocked ?? []).length} case(s) stay blocked: `
    + `${(header.blocked ?? []).map((b) => b.case).join(', ') || 'none'}\n`,
  );
} else if (!process.env.AIGENTRY_STDIO_FIXTURE) {
  process.stderr.write(
    `${PROGRAM}: note — AIGENTRY_STDIO_FIXTURE unset and no recorded transcript is `
    + 'packaged; stdio/mcp-stdio will fail for want of a telepty 0.11.4 root.\n',
  );
}

const child = spawnSync(
  process.execPath,
  ['--test', '--test-reporter=tap', ...rest, ...files],
  {
    stdio: ['inherit', 'pipe', 'inherit'],
    env: {
      ...process.env,
      AIGENTRY_SURFACE_FIXTURE: ROOT,
      AIGENTRY_HUB_FIXTURE: path.join(ROOT, 'hub'),
      AIGENTRY_WORK_FIXTURE: path.join(ROOT, 'work'),
      ...(PTY_WITHHELD ? {} : { AIGENTRY_PTY_FIXTURE: PTY_ROOT }),
      ...fixtures,
    },
  },
);

const tap = child.stdout?.toString('utf8') ?? '';
process.stdout.write(tap);

if (child.error) die(`${PROGRAM}: could not start node --test: ${child.error.message}`, 2);

// "Zero tests ran" is a failure of the runner, not a clean run. Read it from
// TAP's own plan line rather than from a count this file keeps itself.
const plan = /^1\.\.(\d+)$/m.exec(tap);
const ran = plan ? Number(plan[1]) : 0;
if (ran === 0) {
  die(`${PROGRAM}: zero tests ran over ${files.length} file(s) — refusing to report success`, 3);
}

// Restate it after the TAP, so a reader of the tail cannot take the plan line
// for the whole suite.
reportWithheld();

process.exit(child.status === null ? 1 : child.status);
