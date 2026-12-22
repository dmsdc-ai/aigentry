#!/usr/bin/env node
// Generate .github/ci/rust-binaries.tsv from the tree that is on the branch plus one recorded
// `cargo test` run. The table is NEVER hand-edited: a hand-written table is how revision 5
// ended up describing an older tree (no row for runtime/tests/session_deliver_op.rs, which
// fails all three `rust` legs the moment the workflow commit lands) and how `min_passed` came
// to be 1 almost everywhere, so a target eroded from 34 cases to 1 stayed green
// (the review of revision 5, on the measured floor).
//
// HOW I RUN IT (one line, from the repository root):
//   node .github/ci/gen-rust-binaries.mjs runtime <cargo-test.log> > .github/ci/rust-binaries.tsv
//
// The log argument is a recorded `cargo test` run of THAT tree on a POSIX host. The generator
// refuses if the tree and the log disagree in either direction, and refuses a log that had any
// failure — counts are only ever baked out of a green run.
//
// Node 20.11 compatible; no dependency.

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { EXIT_OUTSIDE_REPO, repoRoot, resolveInRepo } from './repo-path.mjs';

// The sanity floor FOLLOWS the measured total instead of being a hand-set constant. It is a
// backstop for "this run produced almost nothing", not a measurement: every row already pins
// its own count, so the floor only has to be close enough to catch a collapse. 0.9 leaves room
// for a case legitimately removed between a regeneration and a run.
export const FLOOR_RATIO = 0.9;

const fail = (m) => {
  throw new Error(`gen-rust-binaries: ${m}`);
};

// src/**.rs, for the #[test] count that goes in the note of the lib row.
function countTests(file) {
  if (!existsSync(file)) return 0;
  return (readFileSync(file, 'utf8').match(/#\[test\]/g) || []).length;
}

function walkRs(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkRs(full));
    else if (entry.name.endsWith('.rs')) out.push(full);
  }
  return out;
}

// Cargo.toml's [lib] path and [[bin]] path, plus every tests/*.rs. The tests/ scan is
// deliberately NON-recursive: tests/support/mod.rs is a helper module, not a test target, and
// cargo does not build it as one.
export function scanTree(runtimeDir) {
  const manifest = path.join(runtimeDir, 'Cargo.toml');
  if (!existsSync(manifest)) fail(`${manifest} does not exist`);
  const toml = readFileSync(manifest, 'utf8');
  const section = (header) => {
    const i = toml.indexOf(header);
    if (i < 0) return null;
    const m = /^\s*path\s*=\s*"([^"]+)"/m.exec(toml.slice(i));
    return m ? m[1] : null;
  };
  const libPath = section('[lib]');
  const binPath = section('[[bin]]');
  if (!libPath) fail('Cargo.toml has no [lib] path');
  if (!binPath) fail('Cargo.toml has no [[bin]] path');

  const srcFiles = walkRs(path.join(runtimeDir, 'src'));
  const srcTests = srcFiles.reduce((n, f) => n + countTests(f), 0);
  const rows = [
    {
      target: `unittests ${libPath}`,
      kind: 'lib',
      unixOnly: false,
      // The lib target compiles every src/** module, so an inner cfg anywhere in src/** makes
      // its Windows count differ from the recorded POSIX one.
      cfgGated: srcFiles.some((f) => /#\[cfg\(/.test(readFileSync(f, 'utf8'))),
      tests: srcTests - countTests(path.join(runtimeDir, binPath)),
    },
    {
      target: `unittests ${binPath}`,
      kind: 'bin',
      unixOnly: false,
      cfgGated: false,
      tests: countTests(path.join(runtimeDir, binPath)),
    },
  ];

  const testsDir = path.join(runtimeDir, 'tests');
  const names = existsSync(testsDir)
    ? readdirSync(testsDir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith('.rs'))
        .map((e) => e.name)
        .sort()
    : [];
  for (const name of names) {
    const body = readFileSync(path.join(testsDir, name), 'utf8');
    // A CRATE-level #![cfg(unix)] means the whole binary is absent on Windows. An inner
    // #[cfg(unix)] does not: that binary still runs there, it just runs fewer cases.
    const unixOnly = /^\s*#!\[cfg\(unix\)\]/m.test(body);
    rows.push({
      target: `tests/${name}`,
      kind: 'test',
      unixOnly,
      cfgGated: !unixOnly && /^\s*#\[cfg\(/m.test(body),
      tests: (body.match(/#\[test\]/g) || []).length,
    });
  }
  return rows;
}

// Pair every `Running <target>` line with the `test result:` line that follows it. cargo's
// Doc-tests block prints a `test result:` with NO `Running` line of its own — that is the 46th
// result line on this tree (43 integration crates + 2 unittest targets = 45 Running lines), and
// it is counted but never becomes a row.
export function measureLog(text) {
  const measured = new Map();
  let pending = null;
  let docTests = null;
  for (const line of String(text).split('\n')) {
    const run = /^\s+Running (unittests \S+|tests\/\S+\.rs) \(/.exec(line);
    if (run) {
      pending = run[1];
      continue;
    }
    if (/^\s*Doc-tests /.test(line)) {
      pending = '\u0000doc';
      continue;
    }
    const result = /^test result: \w+\. (\d+) passed; (\d+) failed;/.exec(line);
    if (!result) continue;
    const entry = { passed: Number(result[1]), failed: Number(result[2]) };
    if (pending === '\u0000doc') docTests = entry;
    else if (pending) measured.set(pending, entry);
    else fail('a `test result:` line has no target before it: the log is not a whole cargo run');
    pending = null;
  }
  if (measured.size === 0) fail('the log holds no `Running` target at all');
  Object.defineProperty(measured, 'doc', { value: docTests, enumerable: false });
  return measured;
}

export const DEFAULT_SOURCE =
  'the runtime tree being pushed + a recorded `cargo test` run of it (ubuntu-latest leg)';

export function buildTable({ rows, measured, source = DEFAULT_SOURCE }) {
  const names = new Set(rows.map((r) => r.target));
  for (const target of measured.keys()) {
    if (!names.has(target)) fail(`the log ran ${target}, which the tree does not hold`);
  }
  let total = 0;
  let failed = 0;
  const lines = [];
  for (const r of rows) {
    const m = measured.get(r.target);
    if (!m) fail(`${r.target} is in the tree but the log never ran it; regenerate from one run of this tree`);
    if (m.failed > 0) fail(`${r.target} reported ${m.failed} failed; counts are only baked out of a green run`);
    total += m.passed;
    failed += m.failed;
    // The Windows floor. The recorded run is one platform's: a unix-only crate is not built on
    // Windows at all (0), a cfg-gated crate runs an unknown-but-smaller subset (1, or 0 when
    // the target has no cases at all), and everything else runs exactly the same cases.
    const win = r.unixOnly ? 0 : r.cfgGated ? Math.min(1, m.passed) : m.passed;
    const note = [
      `${r.tests} #[test]`,
      r.unixOnly ? 'crate-level #![cfg(unix)]: absent on Windows' : '',
      !r.unixOnly && r.cfgGated ? 'inner #[cfg(...)]: the Windows count is smaller and is not in this log' : '',
    ]
      .filter(Boolean)
      .join('; ');
    lines.push([r.target, r.kind, r.unixOnly ? 'yes' : 'no', String(m.passed), String(win), note].join('\t'));
  }
  const doc = measured.doc;
  const header = [
    '# .github/ci/rust-binaries.tsv — every test binary ci.yml\'s `rust` job expects to run.',
    '#',
    '# GENERATED by .github/ci/gen-rust-binaries.mjs. Do not hand-edit: run',
    '#   node .github/ci/gen-rust-binaries.mjs runtime <cargo-test.log> > .github/ci/rust-binaries.tsv',
    '# at every engine push, from the tree that is being pushed and a recorded run of it.',
    '#',
    '# The gate is by NAME, not by a total: .github/ci/rust-report.mjs pairs each `Running',
    '# <target>` line with the `test result:` line after it and requires every row below to have',
    '# run on this OS, and nothing to have run that no row names.',
    '#',
    '# min_passed is that binary\'s MEASURED count on a POSIX host; win_min_passed is what may be',
    '# required on windows-latest, where a unix_only crate is not built (0) and a cfg-gated one',
    '# runs a smaller subset this log cannot see (1). Both are floors, not measurements.',
    '#',
    `# source: ${source}`,
    '# REPRODUCIBILITY (revision 5c, the rehearsal of revision 5b). Nothing above or below is taken from the',
    '# caller\'s argv: the same tree and the same log give the same bytes from any directory, so',
    '# `cmp` against this file is a check a job can run. The committed table must equal the',
    '# output regenerated from the **ubuntu-latest** leg\'s log. That leg is the one named',
    '# because min_passed is a POSIX count and ubuntu is the cheapest POSIX leg; macos-latest',
    '# would agree today but is not required to (a count may legitimately differ per OS), and',
    '# windows-latest certainly differs — a unix_only crate is not built there at all. The other',
    '# legs are gated on the ROWS by rust-report.mjs, not on the file\'s bytes.',
    `# targets: ${rows.length} (${rows.filter((r) => r.unixOnly).length} unix-only), ${rows.reduce((n, r) => n + r.tests, 0)} #[test] attributes in the tree`,
    `# measured total: ${total} passed, ${failed} failed over ${measured.size} targets` +
      (doc ? `, plus a Doc-tests result line with ${doc.passed} passed (no Running line of its own)` : ''),
    `# floor: ${Math.floor(total * FLOOR_RATIO)} (${FLOOR_RATIO} of the measured total; rust-report.mjs reads this line)`,
    'target\tkind\tunix_only\tmin_passed\twin_min_passed\tnote',
  ];
  return header.concat(lines).join('\n') + '\n';
}

export function main(argv, root = repoRoot()) {
  const [runtimeDir, logFile] = argv;
  if (!runtimeDir || !logFile) {
    return { code: 2, out: '', err: 'usage: gen-rust-binaries.mjs <runtime-dir> <cargo-test.log>\n' };
  }
  // REVISION 5g. The tree and the log are both arguments: resolve each against the
  // repository root, refuse anything outside it, and use only the resolved paths.
  const dir = resolveInRepo(runtimeDir, root, { kind: 'directory' });
  if (!dir.ok) return { code: EXIT_OUTSIDE_REPO, out: '', err: `gen-rust-binaries: ${dir.reason}\n` };
  const log = resolveInRepo(logFile, root);
  if (!log.ok) return { code: EXIT_OUTSIDE_REPO, out: '', err: `gen-rust-binaries: ${log.reason}\n` };
  try {
    const text = buildTable({
      rows: scanTree(dir.path),
      measured: measureLog(readFileSync(log.path, 'utf8')),
      // REVISION 5c (item 3a): NOT the caller's paths. What matters is semantic — which tree
      // and which kind of run — and that is fixed by the procedure, not by where a file sat.
      source: DEFAULT_SOURCE,
    });
    return { code: 0, out: text, err: '' };
  } catch (err) {
    return { code: 1, out: '', err: `${err.message}\n` };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = main(process.argv.slice(2));
  if (r.out) process.stdout.write(r.out);
  if (r.err) process.stderr.write(r.err);
  process.exit(r.code);
}
