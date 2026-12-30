#!/usr/bin/env node
// The journey measure, as one command.
//
//   node runtime/journeys/run.mjs [output.tsv]
//
// Run from the repository root. Needs nothing outside the repository except
// node and the engine binary at its fixed package-local path
// (`runtime/target/release/aigentry-runtime`); build it first with
// `cargo build --release` inside `runtime/`.
//
// It measures every case in `runtime/journeys/*.test.mjs`, prints one line per
// case (pass, fail, or not reachable with the reason), writes the same table as
// TSV, and exits non-zero when any case failed, when a case the table expects
// is missing, and when zero cases ran. A case the table marks `not reachable`
// is **never** reported as a pass: it is its own third result, and if such a
// case ever starts asserting something reachable the table must be updated
// deliberately — the runner says so rather than counting it green.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = process.env.AIGENTRY_JOURNEY_TREE
  ? path.resolve(process.env.AIGENTRY_JOURNEY_TREE)
  : path.resolve(HERE, '..', '..');
// The table is a log, not working-tree content. Default
// to `<tree>/runtime/journeys/logs/journeys.tsv` — never the current directory,
// which is whatever the caller happened to `cd` into.
const LOGS = path.join(REPO, 'runtime', 'journeys', 'logs');
const OUT = path.resolve(process.argv[2] ?? path.join(LOGS, 'journeys.tsv'));
// The engine is `aigentry-runtime.exe` on Windows; everywhere else it has no
// extension. Nothing else about the path changes.
const ENGINE = path.join(
  REPO, 'runtime', 'target', 'release',
  process.platform === 'win32' ? 'aigentry-runtime.exe' : 'aigentry-runtime',
);

function die(message) {
  process.stderr.write(`journeys: ${message}\n`);
  process.exit(2);
}

if (!fs.existsSync(ENGINE)) {
  die(`the engine is not built at its fixed path (${path.relative(REPO, ENGINE)})`);
}

// --- the case table -------------------------------------------------------
const tablePath = path.join(HERE, 'cases.tsv');
if (!fs.existsSync(tablePath)) die('cases.tsv is missing');
const table = new Map();
for (const line of fs.readFileSync(tablePath, 'utf8').trim().split('\n').slice(1)) {
  // Fifth column, optional: the repository-relative module or fixture the case
  // cannot run without. It is what turns "did not run" into `blocked`, and it
  // is checked against the disk, so it can never hide a real failure.
  const [name, file, expected, reason, needs] = line.split('\t');
  table.set(name, { file, expected, reason: reason ?? '', needs: (needs ?? '').trim() });
}
if (table.size === 0) die('cases.tsv names no cases');

// --- run the suite --------------------------------------------------------
const files = fs.readdirSync(HERE).filter((f) => f.endsWith('.test.mjs')).sort();
if (files.length === 0) die('no case files');
const run = spawnSync(
  process.execPath,
  ['--test', '--test-reporter=tap', ...files.map((f) => path.join(HERE, f))],
  { cwd: REPO, encoding: 'utf8', env: { ...process.env, AIGENTRY_JOURNEY_TREE: REPO } },
);
const tap = `${run.stdout ?? ''}\n${run.stderr ?? ''}`;

// --- read the TAP result of every case ------------------------------------
// One line per case: `ok N - <name>` / `not ok N - <name>`. Nested suite lines
// are indented, so only column-0 lines are cases of ours.
const seen = new Map();
for (const line of tap.split('\n')) {
  const m = /^(not )?ok \d+ - (.+?)(?: # (SKIP|TODO).*)?$/.exec(line);
  if (!m) continue;
  const name = m[2].trim();
  // Skip the per-file lines node emits beside the case lines. Matched on the
  // suffix alone: a bare `includes('/')` would also drop any *case* whose name
  // carried a slash, silently turning it into "not reachable". Measured: no
  // journey case name contains one today, and the guard below keeps it that
  // way instead of relying on it.
  if (/\.test\.(mjs|js|cjs)$/.test(name)) continue;
  if (name.includes('/')) {
    die(`the case name ${JSON.stringify(name)} contains "/", which TAP readers `
      + 'cannot tell from a file path — rename the case');
  }
  // A case marked SKIP or TODO was not measured, whatever the line answers.
  seen.set(name, m[3] ?? (m[1] ? 'fail' : 'ok'));
}

// --- what the tree is supposed to carry -----------------------------------
// `content.tsv` (path, state) is the content table: the modules and fixtures
// this tree claims to hold. A case that is blocked for something the table
// calls `present` is a real breakage and refuses the gate; blocked for
// something the table does not claim is an honest statement of scope.
const contentPath = path.join(HERE, 'content.tsv');
const content = new Map();
if (fs.existsSync(contentPath)) {
  for (const line of fs.readFileSync(contentPath, 'utf8').trim().split('\n').slice(1)) {
    if (!line.trim()) continue;
    const [where, state] = line.split('\t');
    content.set(where.trim(), (state ?? '').trim());
  }
}

// --- classify -------------------------------------------------------------
const rows = [];
let pass = 0;
let fail = 0;
let blocked = 0;
let unreachable = 0;
const claimed = [];
for (const [name, entry] of table) {
  const observed = seen.get(name);
  const absent = entry.needs
    .split(',').map((x) => x.trim()).filter(Boolean)
    .filter((where) => !fs.existsSync(path.join(REPO, where)));
  if (observed === 'ok' && absent.length > 0) {
    // The case held without something the table says it cannot run without.
    // The table is wrong, and a wrong table is never green.
    rows.push([name, entry.file, 'fail',
      `the case held while ${absent.join(', ')} is absent — its needs column is wrong`]);
    fail += 1;
  } else if (absent.length > 0) {
    // The fourth outcome. Never a pass and never a fail: the case could not
    // run, and the row says what was missing instead of blaming the product
    // for it. Only the disk decides this — a `needs` that is in fact present
    // leaves the case to be measured like any other, and a case that held
    // anyway is handled above. It covers both a file that cannot load and an
    // import inside the case body.
    rows.push([name, entry.file, 'blocked', `cannot run: ${absent.join(', ')} absent`]);
    blocked += 1;
    for (const where of absent) {
      if (content.get(where) === 'present') claimed.push([name, where]);
    }
  } else if (observed === undefined) {
    rows.push([name, entry.file, 'fail', 'the case did not run']);
    fail += 1;
  } else if (observed === 'SKIP' || observed === 'TODO') {
    // Neither a pass nor proof that a pinned gap is still there.
    rows.push([name, entry.file, 'fail', `the case is marked ${observed} and was not measured`]);
    fail += 1;
  } else if (entry.expected === 'not reachable') {
    // Never a pass. The case asserts the gap, so `ok` means the gap is still
    // there; `fail` means the gap closed and the table is now wrong — which is
    // a failure of the table, counted once, in `fail`. A row is in exactly one
    // bucket, so the buckets of the summary always sum to the rows it names.
    if (observed === 'ok') {
      rows.push([name, entry.file, 'not reachable', entry.reason || 'pinned as not reachable']);
      unreachable += 1;
    } else {
      rows.push([name, entry.file, 'fail',
        `the gap closed — update cases.tsv: ${entry.reason}`]);
      fail += 1;
    }
  } else if (observed === 'ok') {
    rows.push([name, entry.file, 'pass', '']);
    pass += 1;
  } else {
    rows.push([name, entry.file, 'fail', 'the case asserted and did not hold']);
    fail += 1;
  }
}

// Zero cases ran at all: a broken harness must never look like a clean run.
// The one honest exception is a tree where every row is blocked for something
// absent — then nothing ran because nothing could, and the rows say so.
if (seen.size === 0 && blocked < rows.length) {
  process.stderr.write(tap.split('\n').slice(-25).join('\n'));
  die('zero cases ran');
}

// A case the suite ran that the table does not name is a drift in the other
// direction, and is reported rather than ignored.
const extra = [...seen.keys()].filter((name) => !table.has(name));
for (const name of extra) rows.push([name, '—', 'fail', 'not named in cases.tsv']);
fail += extra.length;

// --- report ---------------------------------------------------------------
const width = Math.max(...rows.map(([name]) => name.length));
for (const [name, , result, reason] of rows) {
  process.stdout.write(`${name.padEnd(width)}  ${result.padEnd(14)}${reason}\n`);
}
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, ['case\tfile\tresult\treason', ...rows.map((r) => r.join('\t'))].join('\n') + '\n');
process.stdout.write(
  `\n${rows.length} cases: ${pass} pass, ${fail} fail, ${blocked} blocked, `
  + `${unreachable} not reachable\n`
  + `table written to ${OUT}\n`,
);

// The buckets are a partition of the rows. If they ever stop summing, the line
// is lying about what was measured, and that is itself a refusal.
const summed = pass + fail + blocked + unreachable;
if (summed !== rows.length) {
  die(`the summary counts ${summed} over ${rows.length} rows — a row is in two buckets`);
}

// Blocked is honest about scope, except where this tree says it holds the thing
// that is missing. Then it is a breakage, and the gate refuses.
for (const [name, needs] of claimed) {
  process.stderr.write(
    `journeys: ${name} is blocked on ${needs}, but content.tsv says it is present\n`,
  );
}

process.exit(fail > 0 || claimed.length > 0 ? 1 : 0);
