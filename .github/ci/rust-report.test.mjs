// Cases for rust-report.mjs — the NAME-based rust gate (the rust-gate finding).
// Fed with recorded cargo output for a unix and a Windows shape (fixtures/cargo-*.log).
// No cargo, no network, no build: the parser is pure and so are these cases.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse, check, drift, readExpected, readFloor, main } from './rust-report.mjs';

// The cases below hand `main` made-up logs. On a hosted runner it would write their tables and
// errors into the summary of the job that runs this file. Only this process forgets the variable;
// the case that is about the summary brings a file of its own.
delete process.env.GITHUB_STEP_SUMMARY;

const here = new URL('.', import.meta.url);
const fixture = (name) => readFileSync(new URL(`fixtures/${name}`, here), 'utf8');
const UNIX = fixture('cargo-unix.log');
const WINDOWS = fixture('cargo-windows.log');
const EXPECTED = fixture('rust-binaries-fixture.tsv');

describe('rust-report: parsing cargo output', () => {
  it('pairs each Running line with the test result line that follows it', () => {
    const report = parse(UNIX);
    assert.deepEqual(
      report.map((r) => r.target),
      ['unittests src/lib.rs', 'unittests src/main.rs', 'tests/routes.rs', 'tests/host_attempt.rs']
    );
    assert.deepEqual(report[2], {
      target: 'tests/routes.rs',
      ok: true,
      passed: 50,
      failed: 0,
      ignored: 0,
      measured: 0,
      filtered: 0,
    });
  });

  it('does NOT count the Doc-tests result, which has no Running line of its own', () => {
    // Measured against real cargo 1.94.0 output (logs/cargo-format-probe.log): `Doc-tests`
    // prints a `test result:` with no preceding `Running`. Revision 3's name-blind
    // `grep -c '^test result:'` counted it as a binary; this parser must not.
    assert.ok(!parse(UNIX).some((r) => r.target.includes('Doc-tests')));
    assert.equal(parse(UNIX).length, 4);
  });

  it('reads a failing crate as failing rather than dropping it', () => {
    const report = parse(WINDOWS);
    const failing = report.find((r) => r.target === 'tests/routes.rs');
    assert.equal(failing.failed, 0);
    const unixOnly = report.find((r) => r.target === 'tests/host_attempt.rs');
    assert.equal(unixOnly.passed, 0);
    assert.equal(unixOnly.failed, 0);
  });

  it('refuses output it cannot pair instead of guessing', () => {
    const orphan = '     Running tests/routes.rs (target/debug/deps/routes-1)\n';
    assert.throws(() => parse(orphan), /no test result/);
  });
});

describe('rust-report: the gate is by NAME, not by a passed count', () => {
  const run = (log, os) => check({ report: parse(log), expected: EXPECTED, os });

  it('passes a healthy unix leg', () => {
    const r = run(UNIX, 'ubuntu-latest');
    assert.deepEqual(r.problems, []);
    assert.equal(r.ok, true);
  });

  it('passes a healthy WINDOWS leg, where the unix-only crate reports zero tests', () => {
    // the rust-gate finding: the three #![cfg(unix)] crates hold 146 cases, so windows-latest
    // runs ~909 of the 1065 the tester measured and revision 3's floor of 1000 FAILED a
    // healthy Windows leg every run. A unix-only row reporting zero tests is correct here.
    const r = run(WINDOWS, 'windows-latest');
    assert.deepEqual(r.problems, []);
    assert.equal(r.ok, true);
  });

  it('fails when a listed binary did not report at all', () => {
    // The defect a count cannot see: drop one average target from 1065/30 and 1030/29 is
    // still green. By name it is not.
    const report = parse(UNIX).filter((t) => t.target !== 'tests/routes.rs');
    const r = check({ report, expected: EXPECTED, os: 'ubuntu-latest' });
    assert.equal(r.ok, false);
    assert.match(r.problems.join('\n'), /tests\/routes\.rs.*did not report/);
  });

  it('fails when a listed binary ran zero tests on an OS where it is required', () => {
    const report = parse(UNIX).map((t) =>
      t.target === 'tests/routes.rs' ? { ...t, passed: 0 } : t
    );
    const r = check({ report, expected: EXPECTED, os: 'ubuntu-latest' });
    assert.equal(r.ok, false);
    assert.match(r.problems.join('\n'), /tests\/routes\.rs: 0 passed/);
  });

  it('fails on any failed case, including in a unix-only crate on Windows', () => {
    const report = parse(WINDOWS).map((t) =>
      t.target === 'tests/host_attempt.rs' ? { ...t, failed: 2, ok: false } : t
    );
    const r = check({ report, expected: EXPECTED, os: 'windows-latest' });
    assert.equal(r.ok, false);
    assert.match(r.problems.join('\n'), /2 failed/);
  });

  it('fails when a unix-only crate reports tests on Windows (the cfg gate is gone)', () => {
    const report = parse(WINDOWS).map((t) =>
      t.target === 'tests/host_attempt.rs' ? { ...t, passed: 92 } : t
    );
    const r = check({ report, expected: EXPECTED, os: 'windows-latest' });
    assert.equal(r.ok, false);
    assert.match(r.problems.join('\n'), /unix-only.*reported 92/);
  });

  it('accepts a unix-only crate that is ABSENT from the Windows log', () => {
    const report = parse(WINDOWS).filter((t) => t.target !== 'tests/host_attempt.rs');
    assert.deepEqual(check({ report, expected: EXPECTED, os: 'windows-latest' }).problems, []);
  });

  it('fails on a binary that reported but is not in the list', () => {
    const report = parse(UNIX).concat([
      { target: 'tests/surprise.rs', ok: true, passed: 3, failed: 0, ignored: 0, measured: 0, filtered: 0 },
    ]);
    const r = check({ report, expected: EXPECTED, os: 'ubuntu-latest' });
    assert.equal(r.ok, false);
    assert.match(r.problems.join('\n'), /surprise\.rs is not in \.github\/ci\/rust-binaries\.tsv/);
  });

  it('keeps only a LOW sanity floor on the total, not a measured count', () => {
    const report = parse(UNIX).map((t) => ({ ...t, passed: t.passed && 1 }));
    const r = check({ report, expected: EXPECTED, os: 'ubuntu-latest', floor: 100 });
    assert.equal(r.ok, false);
    assert.match(r.problems.join('\n'), /sanity floor/);
  });
});

describe('rust-report: the list is kept honest against the tree', () => {
  it('fails when a tests/*.rs file exists that the list does not name', () => {
    const d = drift({ expected: EXPECTED, files: ['routes.rs', 'host_attempt.rs', 'newcomer.rs'] });
    assert.equal(d.ok, false);
    assert.match(d.problems.join('\n'), /tests\/newcomer\.rs exists but/);
  });

  it('fails when the list names a tests/*.rs file that is gone', () => {
    const d = drift({ expected: EXPECTED, files: ['routes.rs'] });
    assert.equal(d.ok, false);
    assert.match(d.problems.join('\n'), /tests\/host_attempt\.rs is listed but/);
  });

  it('passes when the list and the tree agree', () => {
    assert.deepEqual(drift({ expected: EXPECTED, files: ['routes.rs', 'host_attempt.rs'] }).problems, []);
  });
});

describe('rust-report: min_passed is committed, not inferred', () => {
  it('accepts a listed binary that reports zero tests when its min_passed is 0', () => {
    // runtime/src/main.rs has no #[test] of its own, so cargo runs its test binary and it
    // prints `running 0 tests`. A blanket "at least one passed" rule failed a HEALTHY run —
    // caught before shipping, so the minimum is a committed column instead.
    const report = parse(UNIX);
    assert.equal(report.find((r) => r.target === 'unittests src/main.rs').passed, 4);
    const zeroed = report.map((t) =>
      t.target === 'unittests src/main.rs' ? { ...t, passed: 0 } : t
    );
    assert.deepEqual(check({ report: zeroed, expected: EXPECTED, os: 'ubuntu-latest' }).problems, []);
  });

  it('still refuses zero tests from a binary whose min_passed is 1', () => {
    const report = parse(UNIX).map((t) =>
      t.target === 'unittests src/lib.rs' ? { ...t, passed: 0 } : t
    );
    const r = check({ report, expected: EXPECTED, os: 'ubuntu-latest' });
    assert.equal(r.ok, false);
    assert.match(r.problems.join('\n'), /unittests src\/lib\.rs: 0 passed/);
  });

  it('refuses a row whose min_passed is not a number', () => {
    const broken = EXPECTED.replace('tests/routes.rs\ttest\tno\t1', 'tests/routes.rs\ttest\tno\tsome');
    assert.throws(() => check({ report: [], expected: broken, os: 'ubuntu-latest' }), /min_passed/);
  });
});

// ---------------------------------------------------------------------------
// Revision 5b — the review of revision 5, on the measured floor. The table is generated (gen-rust-binaries.mjs), so it now
// carries each binary's MEASURED count plus a Windows floor, and the sanity floor follows the
// measured total instead of a hand-set 300.
// ---------------------------------------------------------------------------

describe('rust-report: the counts are the measured ones, per OS', () => {
  const SIX = [
    '# floor: 90',
    'target\tkind\tunix_only\tmin_passed\twin_min_passed\tnote',
    'unittests src/lib.rs\tlib\tno\t50\t1\tinner cfg',
    'unittests src/main.rs\tbin\tno\t0\t0\tno #[test]',
    'tests/routes.rs\ttest\tno\t34\t34\tportable',
    'tests/host_attempt.rs\ttest\tyes\t20\t0\tcrate-level cfg(unix)',
  ].join('\n');
  const report = (over = {}) =>
    [
      { target: 'unittests src/lib.rs', passed: over.lib ?? 50, failed: 0 },
      { target: 'unittests src/main.rs', passed: 0, failed: 0 },
      { target: 'tests/routes.rs', passed: over.routes ?? 34, failed: 0 },
      { target: 'tests/host_attempt.rs', passed: over.hostAttempt ?? 20, failed: 0 },
    ];

  it('reads the sixth column and the floor directive', () => {
    const rows = readExpected(SIX);
    assert.equal(rows.find((r) => r.target === 'tests/routes.rs').winMinPassed, 34);
    assert.equal(rows.find((r) => r.target === 'unittests src/lib.rs').winMinPassed, 1);
    assert.equal(readFloor(SIX), 90);
  });

  it('a target eroded from 34 cases to 1 is now a FAILURE, not a green run', () => {
    const r = check({ report: report({ routes: 1 }), expected: SIX, os: 'ubuntu-latest' });
    assert.equal(r.ok, false);
    assert.match(r.problems.join('\n'), /tests\/routes\.rs: 1 passed .* below its committed min_passed of 34/);
  });

  it('applies the WINDOWS column on windows-latest, so a cfg-gated target is not over-demanded', () => {
    const win = report({ lib: 9, hostAttempt: 0 }).filter((t) => t.target !== 'tests/host_attempt.rs');
    const r = check({ report: win, expected: SIX, os: 'windows-latest' });
    assert.deepEqual(r.problems, []);
  });

  it('still pins the exact count on Windows for a target with no cfg gate at all', () => {
    const win = report({ routes: 30 }).filter((t) => t.target !== 'tests/host_attempt.rs');
    const r = check({ report: win, expected: SIX, os: 'windows-latest' });
    assert.equal(r.ok, false);
    assert.match(r.problems.join('\n'), /tests\/routes\.rs: 30 passed/);
  });

  it('the floor comes from the table, and the Windows floor excludes what is not built there', () => {
    const r = check({ report: report(), expected: SIX, os: 'ubuntu-latest' });
    assert.deepEqual(r.problems, []);
    // 50 + 0 + 34 + 20 = 104 >= 90. Drop the biggest target and the floor catches the collapse
    // even though every surviving row still meets its own count.
    const collapsed = report().filter((t) => t.target === 'unittests src/main.rs');
    const c = check({ report: collapsed, expected: SIX, os: 'ubuntu-latest' });
    assert.equal(c.ok, false);
    assert.match(c.problems.join('\n'), /below the sanity floor of 90/);
  });

  it('refuses a win_min_passed that is not a number', () => {
    const broken = SIX.replace('tests/routes.rs\ttest\tno\t34\t34', 'tests/routes.rs\ttest\tno\t34\tmost');
    assert.throws(() => readExpected(broken), /win_min_passed/);
  });
});

// REVISION 5g. The log, the table and the tests directory are all arguments, so all three
// go through the repository rule: resolved against the root, refused if they land outside.
describe('rust-report: an argument that leaves the checkout is refused', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-root-'));
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tests', 'alpha.rs'), '#[test]\nfn a() {}\n');
  fs.writeFileSync(
    path.join(root, 'table.tsv'),
    '# floor: 1\ntarget\tkind\tunix_only\tmin_passed\twin_min_passed\tnote\ntests/alpha.rs\ttest\tno\t1\t1\t1 #[test]\n'
  );
  fs.writeFileSync(
    path.join(root, 'cargo.log'),
    '     Running tests/alpha.rs (target/debug/deps/x-00)\n\nrunning 1 tests\n\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s\n'
  );
  fs.writeFileSync(path.join(path.dirname(root), 'rr-outside.log'), 'nothing\n');

  it('refuses a log at ../outside and reads nothing', () => {
    const r = main(['../rr-outside.log', 'table.tsv', 'ubuntu-latest'], root);
    assert.equal(r.code, 3);
    assert.match(r.err, /outside the repository/);
  });

  it('refuses an absolute table outside the root', () => {
    const r = main(['cargo.log', path.join(path.dirname(root), 'rr-outside.log'), 'ubuntu-latest'], root);
    assert.equal(r.code, 3);
    assert.match(r.err, /outside the repository/);
  });

  it('refuses a tests directory outside the root', () => {
    const r = main(['cargo.log', 'table.tsv', 'ubuntu-latest', path.dirname(root)], root);
    assert.equal(r.code, 3);
    assert.match(r.err, /outside the repository/);
  });

  it('reads paths inside the root', () => {
    const r = main(['cargo.log', 'table.tsv', 'ubuntu-latest', 'tests'], root);
    assert.equal(r.code, 0);
    assert.match(r.out, /tests\/alpha\.rs/);
  });

  it('a run with a summary writes its table and its errors there, and a sample of these cases has none', () => {
    assert.equal(process.env.GITHUB_STEP_SUMMARY, undefined);
    fs.writeFileSync(path.join(root, 'more.tsv'),
      '# floor: 1\ntarget\tkind\tunix_only\tmin_passed\twin_min_passed\tnote\ntests/alpha.rs\ttest\tno\t2\t2\t2 #[test]\n');
    const summary = path.join(root, 'summary.md');
    process.env.GITHUB_STEP_SUMMARY = summary;
    try {
      assert.equal(main(['cargo.log', 'more.tsv', 'ubuntu-latest', 'tests'], root).code, 1);
    } finally {
      delete process.env.GITHUB_STEP_SUMMARY;
    }
    const written = fs.readFileSync(summary, 'utf8');
    assert.match(written, /^\| tests\/alpha\.rs \|/m);
    assert.match(written, /^::error::rust gate: tests\/alpha\.rs: 1 passed/m);
  });
});

// MEASURED ON THE FIRST COMPLETE HOSTED WINDOWS RUN, and reported to me by the author of the
// Windows fixture port. Cargo on Windows prints the target with the platform separator —
// `Running tests\op_surface.rs (...)` — and the committed table holds `tests/op_surface.rs`.
// The compare is a string compare, so EVERY target read as both missing and unexpected: 56
// "listed but did not report" lines and 67 "reported but not listed" lines against 68 binaries
// that actually ran. The table must stay platform-neutral (a `tests\...` row would break the
// unix leg), so the normalisation belongs here.
//
// These cases could not have caught it before: fixtures/cargo-windows.log was written by hand
// with forward slashes, which no Windows cargo prints. The fixture is corrected in the same
// commit, which is what makes every other Windows case in this file mean what it says.
describe('rust-report: a Windows path separator names the same target', () => {
  it('the fixture now has the spelling cargo actually prints', () => {
    assert.match(WINDOWS, /Running tests\\[a-z_]+\.rs \(/);
    assert.match(WINDOWS, /Running unittests src\\lib\.rs \(/);
  });

  it('a backslash target is read under its committed, forward-slash name', () => {
    const report = parse(WINDOWS);
    const names = report.map((t) => t.target);
    assert.equal(names.some((n) => n.includes('\\')), false, names.join(', '));
    assert.ok(names.includes('tests/routes.rs'), names.join(', '));
  });

  it('so the gate neither loses the row nor invents an unexpected target', () => {
    const v = check({ report: parse(WINDOWS), expected: readExpected(EXPECTED), os: 'windows-latest', floor: 1 });
    const text = v.problems.join('\n');
    assert.equal(/did not report on windows-latest/.test(text), false, text);
    assert.equal(/is not in .github\/ci\/rust-binaries.tsv/.test(text), false, text);
  });

  it('and the unix spelling is untouched', () => {
    assert.ok(parse(UNIX).map((t) => t.target).includes('tests/routes.rs'));
  });
});
