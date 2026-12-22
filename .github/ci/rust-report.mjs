#!/usr/bin/env node
// The rust gate, BY NAME. the review of revision 4 (b): revision 3 gated on a passed count, which
//   * failed a HEALTHY windows-latest leg every run — tests/host_attempt.rs,
//     journal_recovery.rs and restart_acceptance.rs are whole crates under `#![cfg(unix)]`
//     holding 146 cases, so Windows runs ~909 of the 1065 the tester measured on Unix, and
//     the floor was 1000; and
//   * could not see a target that silently stopped being built: `test result:` lines carry no
//     target name, so dropping one average crate from 1065/30 leaves 1030/29 — still green.
//
// So: the expected binaries are COMMITTED in .github/ci/rust-binaries.tsv and every one of
// them must have RUN on this OS, with zero failed and at least one passed. Only a low sanity
// floor is kept on the total, as a backstop and not as a measurement.
//
// Cargo's output shape was MEASURED, not assumed (cargo 1.94.0, the pinned toolchain;
// out/logs/cargo-format-probe.log): each crate prints
//     `     Running unittests src/lib.rs (target/debug/deps/<crate>-<hash>)`
//     `     Running tests/<name>.rs (target/debug/deps/<name>-<hash>)`
// followed by its own `test result:` line, and `   Doc-tests <crate>` prints a `test result:`
// with NO Running line — which is exactly what revision 3's `grep -c '^test result:'`
// miscounted as a binary.
import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { EXIT_OUTSIDE_REPO, repoRoot, resolveInRepo } from './repo-path.mjs';

const RUNNING = /^\s*Running (\S+(?: \S+)?) \(/;
const RESULT = /^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; (\d+) measured; (\d+) filtered out/;
// A backstop, deliberately far below any measured count (the tester 1065, the tester 1088, Windows ~909).
// It catches "the whole run produced almost nothing"; it is NEVER the gate.
export const SANITY_FLOOR = 300;

export function parse(text) {
  const out = [];
  let pending = null;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    const running = line.match(RUNNING);
    if (running) {
      if (pending) throw new Error(`no test result followed ${pending}`);
      // MEASURED ON THE FIRST COMPLETE HOSTED WINDOWS RUN. Cargo prints the target with the
      // platform separator — `Running tests\op_surface.rs` — while the committed table holds
      // `tests/op_surface.rs`, so a plain string compare made every one of the 68 targets read
      // as BOTH missing (56 lines) and unexpected (67 lines). The table stays platform-neutral
      // on purpose: a `tests\...` row would fail the unix leg. One spelling is chosen here,
      // where the output is read, and it is the table's.
      pending = running[1].replace(/\\/g, '/');
      continue;
    }
    const result = line.match(RESULT);
    if (!result) continue;
    // A `test result:` with nothing pending is the Doc-tests line (or a re-run summary):
    // it names no target, so it is not a binary and is not counted as one.
    if (!pending) continue;
    out.push({
      target: pending,
      ok: result[1] === 'ok',
      passed: Number(result[2]),
      failed: Number(result[3]),
      ignored: Number(result[4]),
      measured: Number(result[5]),
      filtered: Number(result[6]),
    });
    pending = null;
  }
  if (pending) throw new Error(`no test result followed ${pending}`);
  return out;
}

// One row per expected binary. Comment lines and the header are skipped; `unix_only` is read
// as exactly `yes` or `no`, so a typo is a parse failure rather than a silently portable row.
// REVISION 5b (the review of revision 5, on the measured floor). The generated table records a floor derived from the measured
// total — `# floor: <n>` — instead of leaving a hand-set constant in this file. A table with no
// such line falls back to SANITY_FLOOR, so an older table still reads.
export function readFloor(tsv) {
  const m = /^#\s*floor:\s*(\d+)/m.exec(String(tsv));
  return m ? Number(m[1]) : null;
}

export function readExpected(tsv) {
  const rows = [];
  // The HEADER decides the columns, so a five-column table (the test fixture) and the generated
  // six-column one are both read correctly, and a note is never mistaken for a count.
  const header = (tsv.split('\n').find((l) => l.startsWith('target\t')) || 'target\tkind\tunix_only\tmin_passed\tnote').split('\t');
  const at = (line, name) => {
    const i = header.indexOf(name);
    return i < 0 ? undefined : line[i];
  };
  for (const line of tsv.split('\n')) {
    if (!line.trim() || line.startsWith('#') || line.startsWith('target\t')) continue;
    const cols = line.split('\t');
    const target = at(cols, 'target');
    const kind = at(cols, 'kind');
    const unixOnly = at(cols, 'unix_only');
    const minPassed = at(cols, 'min_passed');
    const winMinPassed = at(cols, 'win_min_passed');
    const note = at(cols, 'note');
    if (unixOnly !== 'yes' && unixOnly !== 'no') {
      throw new Error(`rust-binaries.tsv: ${target}: unix_only must be yes or no, got ${unixOnly}`);
    }
    if (winMinPassed !== undefined && !/^\d+$/.test(winMinPassed)) {
      throw new Error(`rust-binaries.tsv: ${target}: win_min_passed must be a number, got ${winMinPassed}`);
    }
    // min_passed is COMMITTED, not inferred at gate time: runtime/src/main.rs has no #[test]
    // of its own, so its test binary legitimately reports `running 0 tests`, and a blanket
    // "at least one passed" would fail a healthy run.
    if (!/^\d+$/.test(minPassed || '')) {
      throw new Error(`rust-binaries.tsv: ${target}: min_passed must be a number, got ${minPassed}`);
    }
    rows.push({
      target,
      kind,
      unixOnly: unixOnly === 'yes',
      minPassed: Number(minPassed),
      // Absent on a five-column table: the POSIX count is then required on every OS, which is
      // what revision 5 did. The generated table always writes it.
      winMinPassed: winMinPassed === undefined ? Number(minPassed) : Number(winMinPassed),
      note,
    });
  }
  return rows;
}

export const isWindows = (os) => /windows/i.test(os);

// The gate. `expected` is the TSV text, `report` is parse()'s output, `os` is the runner
// label. Every problem is collected and reported, so one run names all of them.
export function check({ report, expected, os, floor }) {
  const rows = typeof expected === 'string' ? readExpected(expected) : expected;
  const windows = isWindows(os);
  // Where the total floor comes from, in order: the caller, then the table's own `# floor:`
  // line, then the old constant. On WINDOWS it is the sum of the per-row Windows floors
  // instead — a unix-only crate is not built there and a cfg-gated one runs fewer cases, so
  // holding a Windows run to a POSIX total would redden a healthy leg.
  let totalFloor = floor;
  if (totalFloor === undefined) {
    totalFloor = windows
      ? rows.reduce((n, r) => n + r.winMinPassed, 0)
      : (typeof expected === 'string' ? readFloor(expected) : null) ?? SANITY_FLOOR;
  }
  const seen = new Map(report.map((t) => [t.target, t]));
  const problems = [];
  const table = [];

  for (const row of rows) {
    const got = seen.get(row.target);
    // A unix-only crate on Windows: cargo still builds it, and it reports ZERO tests because
    // every case is compiled out. Absent is equally correct (a filtered build). Neither is a
    // pass to be claimed and neither is a failure.
    const optional = windows && row.unixOnly;
    if (!got) {
      if (!optional) {
        problems.push(`${row.target} is listed in .github/ci/rust-binaries.tsv but did not report on ${os}`);
      }
      table.push({ target: row.target, state: optional ? 'not built (unix-only)' : 'MISSING', passed: 0, failed: 0 });
      continue;
    }
    if (got.failed > 0) {
      problems.push(`${row.target}: ${got.failed} failed on ${os}`);
    } else if (optional) {
      if (got.passed > 0) {
        problems.push(`${row.target} is marked unix-only but reported ${got.passed} passed on ${os}: either the #![cfg(unix)] gate is gone or the row is wrong`);
      }
    } else if (got.passed < (windows ? row.winMinPassed : row.minPassed)) {
      const want = windows ? row.winMinPassed : row.minPassed;
      const which = windows ? 'win_min_passed' : 'min_passed';
      problems.push(`${row.target}: ${got.passed} passed on ${os}, below its committed ${which} of ${want}; a binary that runs no test is not evidence`);
    }
    table.push({
      target: row.target,
      state: got.failed ? 'FAILED' : optional ? 'zero tests (unix-only)' : 'ok',
      passed: got.passed,
      failed: got.failed,
    });
  }

  // Drift the other way: something ran that nobody committed.
  for (const t of report) {
    if (!rows.some((r) => r.target === t.target)) {
      problems.push(`${t.target} is not in .github/ci/rust-binaries.tsv but reported on ${os}: add the row, or remove the target`);
    }
  }

  const passed = report.reduce((n, t) => n + t.passed, 0);
  if (passed < totalFloor) {
    problems.push(`${passed} passed in total, below the sanity floor of ${totalFloor}: this run produced almost nothing`);
  }
  return { ok: problems.length === 0, problems, rows: table, passed, binaries: report.length };
}

// The list is kept honest against the TREE, in both directions: a new tests/*.rs that nobody
// listed, and a listed one that has been deleted. `files` is the basenames of runtime/tests.
export function drift({ expected, files }) {
  const rows = typeof expected === 'string' ? readExpected(expected) : expected;
  const listed = rows.filter((r) => r.kind === 'test').map((r) => r.target);
  const present = files.filter((f) => f.endsWith('.rs')).map((f) => `tests/${f}`);
  const problems = [];
  for (const p of present) {
    if (!listed.includes(p)) problems.push(`${p} exists but is not named in .github/ci/rust-binaries.tsv`);
  }
  for (const l of listed) {
    if (!present.includes(l)) problems.push(`${l} is listed but no longer exists in the tree`);
  }
  return { ok: problems.length === 0, problems };
}

// ---- the command line, used by ci.yml's `rust` job -------------------------------------
// Usage: node .github/ci/rust-report.mjs <cargo.log> <rust-binaries.tsv> <os-label> <tests-dir>
// Prints a per-binary table to the job summary (when GITHUB_STEP_SUMMARY is set) and to
// stdout, and exits 1 on any problem. Both checks run before it exits, so one run names
// every defect: the drift against the tree AND the per-binary result.
// REVISION 5g. `main` returns its text instead of printing it, so the path rule can be
// asserted; the CLI below prints exactly what it used to and exits with the same codes.
export function main(argv, root = repoRoot()) {
  const [logPath, tsvPath, os, testsDir] = argv;
  if (!logPath || !tsvPath || !os) {
    return { code: 2, out: '', err: 'usage: rust-report.mjs <cargo.log> <rust-binaries.tsv> <os-label> [tests-dir]\n' };
  }
  // Every path argument is resolved against the repository root and refused if it lands
  // outside it; only the resolved paths are read.
  const log = resolveInRepo(logPath, root);
  if (!log.ok) return { code: EXIT_OUTSIDE_REPO, out: '', err: `rust-report: ${log.reason}\n` };
  const tsv = resolveInRepo(tsvPath, root);
  if (!tsv.ok) return { code: EXIT_OUTSIDE_REPO, out: '', err: `rust-report: ${tsv.reason}\n` };
  let tests = null;
  if (testsDir) {
    tests = resolveInRepo(testsDir, root, { kind: 'directory' });
    if (!tests.ok) return { code: EXIT_OUTSIDE_REPO, out: '', err: `rust-report: ${tests.reason}\n` };
  }

  const expected = readFileSync(tsv.path, 'utf8');
  const problems = [];
  if (tests) {
    problems.push(...drift({ expected, files: readdirSync(tests.path) }).problems);
  }
  const result = check({ report: parse(readFileSync(log.path, 'utf8')), expected, os });
  problems.push(...result.problems);

  const lines = [
    `| rust binary (${os}) | state | passed | failed |`,
    '| --- | --- | ---: | ---: |',
    ...result.rows.map((r) => `| ${r.target} | ${r.state} | ${r.passed} | ${r.failed} |`),
    `| **total** | ${result.binaries} binaries | **${result.passed}** | ${result.rows.reduce((n, r) => n + r.failed, 0)} |`,
  ];
  for (const p of problems) lines.push('', `::error::rust gate: ${p}`);
  const text = lines.join('\n');
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n');
  }
  return { code: problems.length ? 1 : 0, out: text + '\n', err: '' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = main(process.argv.slice(2));
  if (r.out) process.stdout.write(r.out);
  if (r.err) process.stderr.write(r.err);
  process.exit(r.code);
}
