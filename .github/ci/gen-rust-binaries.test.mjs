// Contract for gen-rust-binaries.mjs: the table is GENERATED from the tree that is on the
// branch plus a recorded cargo run, and is never hand-edited.
//
// WHY (the review of revision 5, on the measured floor, with the notes that came with it). The staged table carried min_passed 1 almost
// everywhere, so a target eroded from 34 cases to 1 stayed green, and the table described an
// older tree: runtime/tests/session_deliver_op.rs had no row, which fails all three `rust`
// legs the moment the workflow commit lands. Both are properties of a hand-written table.
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let scanTree, measureLog, buildTable, FLOOR_RATIO, main;

before(async () => {
  const mod = await import('./gen-rust-binaries.mjs');
  scanTree = mod.scanTree;
  measureLog = mod.measureLog;
  buildTable = mod.buildTable;
  FLOOR_RATIO = mod.FLOOR_RATIO;
  main = mod.main;
});

const roots = [];
after_all_cleanup();
function after_all_cleanup() {
  process.on('exit', () => {
    for (const r of roots) {
      try {
        rmSync(r, { recursive: true, force: true });
      } catch {
        /* a leftover temp directory is not a failure */
      }
    }
  });
}

// A runtime/ tree: Cargo.toml plus tests/*.rs, exactly the shape the real one has.
function tree(files = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'genrust-'));
  roots.push(root);
  mkdirSync(path.join(root, 'src'), { recursive: true });
  mkdirSync(path.join(root, 'tests', 'support'), { recursive: true });
  writeFileSync(
    path.join(root, 'Cargo.toml'),
    '[package]\nname = "aigentry-runtime"\n\n[lib]\npath = "src/lib.rs"\n\n[[bin]]\nname = "aigentry-runtime"\npath = "src/main.rs"\n'
  );
  writeFileSync(path.join(root, 'src', 'lib.rs'), '#[test]\nfn a() {}\n');
  writeFileSync(path.join(root, 'src', 'main.rs'), 'fn main() {}\n');
  // tests/support/mod.rs must NOT become a row: the scan of tests/ is non-recursive.
  writeFileSync(path.join(root, 'tests', 'support', 'mod.rs'), 'pub fn helper() {}\n');
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(path.join(root, 'tests', name), body);
  }
  return root;
}

// Revision 5c: `main` takes file paths, and the point of the case is that two DIFFERENT paths
// give the same bytes, so each call needs its own log file.
function writeLog(text) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'genrust-log-'));
  roots.push(dir);
  const file = path.join(dir, 'cargo-test.log');
  writeFileSync(file, text);
  return file;
}

const logFor = (pairs, { failed = 0 } = {}) =>
  pairs
    .map(
      ([target, passed]) =>
        `     Running ${target} (target/debug/deps/x-00)\n\nrunning ${passed} tests\n\ntest result: ok. ${passed} passed; ${failed} failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s\n`
    )
    .join('\n') +
  '\n   Doc-tests aigentry_runtime\n\nrunning 0 tests\n\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n';

describe('gen-rust-binaries: what the tree says', () => {
  it('names the lib and bin unittest targets from Cargo.toml, and every tests/*.rs', () => {
    const root = tree({ 'alpha.rs': '#[test]\nfn a() {}\n', 'beta.rs': '#[test]\nfn b() {}\n' });
    const rows = scanTree(root);
    assert.deepEqual(rows.map((r) => r.target), [
      'unittests src/lib.rs',
      'unittests src/main.rs',
      'tests/alpha.rs',
      'tests/beta.rs',
    ]);
    assert.deepEqual(rows.map((r) => r.kind), ['lib', 'bin', 'test', 'test']);
  });

  it('does NOT walk into tests/support/: readdir is non-recursive, mod.rs is not a target', () => {
    const rows = scanTree(tree({ 'alpha.rs': '#[test]\nfn a() {}\n' }));
    assert.equal(rows.some((r) => r.target.includes('support')), false);
  });

  it('marks unix_only from a CRATE-level #![cfg(unix)] only', () => {
    const root = tree({
      'crate_gated.rs': '#![cfg(unix)]\n#[test]\nfn a() {}\n',
      'inner_gated.rs': '#[cfg(unix)]\n#[test]\nfn a() {}\n#[test]\nfn b() {}\n',
    });
    const by = new Map(scanTree(root).map((r) => [r.target, r]));
    assert.equal(by.get('tests/crate_gated.rs').unixOnly, true);
    // An inner gate does not make the crate unix-only: the binary still runs on Windows and
    // still passes its ungated cases. It only makes the count differ, which is `cfgGated`.
    assert.equal(by.get('tests/inner_gated.rs').unixOnly, false);
    assert.equal(by.get('tests/inner_gated.rs').cfgGated, true);
    assert.equal(by.get('tests/crate_gated.rs').cfgGated, false);
  });

  it('counts the #[test] attributes it finds, for the note column', () => {
    const rows = scanTree(tree({ 'alpha.rs': '#[test]\nfn a() {}\n#[test]\nfn b() {}\n' }));
    assert.equal(rows.find((r) => r.target === 'tests/alpha.rs').tests, 2);
  });
});

describe('gen-rust-binaries: what the recorded run says', () => {
  it('pairs each Running line with the result line after it', () => {
    const m = measureLog(logFor([['unittests src/lib.rs', 550], ['tests/alpha.rs', 17]]));
    assert.equal(m.get('unittests src/lib.rs').passed, 550);
    assert.equal(m.get('tests/alpha.rs').passed, 17);
  });

  it('accounts for the Doc-tests result line, which has NO Running line, and never lists it', () => {
    // This is the 46th result line the architect could not account for: 43 integration crates
    // + 2 unittest targets = 45 Running lines, and cargo's Doc-tests block prints a `test
    // result:` with no `Running` of its own.
    const m = measureLog(logFor([['tests/alpha.rs', 3]]));
    assert.equal(m.has('Doc-tests'), false);
    assert.equal(m.size, 1);
    assert.equal(measureLog(logFor([['tests/alpha.rs', 3]])).docTests, undefined);
  });

  it('refuses a log whose result lines do not all belong to a target', () => {
    assert.throws(() => measureLog('test result: ok. 4 passed; 0 failed; 0 ignored;\n'), /no target/i);
  });

  it('refuses to bake counts out of a run that had a failure', () => {
    assert.throws(
      () => buildTable({ rows: scanTree(tree({ 'alpha.rs': '#[test]\nfn a() {}\n' })), measured: measureLog(logFor([['unittests src/lib.rs', 1], ['unittests src/main.rs', 0], ['tests/alpha.rs', 2]], { failed: 1 })) }),
      /failed/i
    );
  });
});

describe('gen-rust-binaries: the table', () => {
  const build = (files, pairs, extra = {}) => {
    const root = tree(files);
    return buildTable(Object.assign({ rows: scanTree(root), measured: measureLog(logFor(pairs)), source: 'test' }, extra));
  };
  const dataRows = (text) =>
    text.split('\n').filter((l) => l && !l.startsWith('#') && !l.startsWith('target\t')).map((l) => l.split('\t'));

  it('writes six tab-separated columns with the header the reader expects', () => {
    const text = build({ 'alpha.rs': '#[test]\nfn a() {}\n' }, [['unittests src/lib.rs', 1], ['unittests src/main.rs', 0], ['tests/alpha.rs', 7]]);
    assert.match(text, /^target\tkind\tunix_only\tmin_passed\twin_min_passed\tnote$/m);
    for (const cols of dataRows(text)) assert.equal(cols.length, 6);
  });

  it('min_passed is the MEASURED count of that binary, not 1', () => {
    const text = build({ 'alpha.rs': '#[test]\nfn a() {}\n' }, [['unittests src/lib.rs', 550], ['unittests src/main.rs', 0], ['tests/alpha.rs', 34]]);
    const by = new Map(dataRows(text).map((c) => [c[0], c]));
    assert.equal(by.get('tests/alpha.rs')[3], '34');
    assert.equal(by.get('unittests src/lib.rs')[3], '550');
    // main.rs has no #[test] of its own and legitimately reports zero: that stays 0, so a
    // healthy run is not failed by a blanket "at least one passed".
    assert.equal(by.get('unittests src/main.rs')[3], '0');
  });
});

describe('gen-rust-binaries: Windows, and the floor', () => {
  const build = (files, pairs) => {
    const root = tree(files);
    return buildTable({ rows: scanTree(root), measured: measureLog(logFor(pairs)), source: 'test' });
  };
  const dataRows = (text) =>
    text.split('\n').filter((l) => l && !l.startsWith('#') && !l.startsWith('target\t')).map((l) => l.split('\t'));

  it('win_min_passed equals min_passed for a crate with no cfg gate at all', () => {
    const text = build({ 'alpha.rs': '#[test]\nfn a() {}\n' }, [['unittests src/lib.rs', 1], ['unittests src/main.rs', 0], ['tests/alpha.rs', 7]]);
    const by = new Map(dataRows(text).map((c) => [c[0], c]));
    assert.equal(by.get('tests/alpha.rs')[4], '7');
  });

  it('a cfg-gated crate keeps a LOWER Windows floor, because this log is a Unix run', () => {
    // The recorded run is one platform's. For a crate with inner #[cfg(...)] the Windows count
    // is genuinely smaller and is NOT readable from this log, so the generator writes a floor
    // it can defend (1, or 0 when nothing ran at all) and says so in the note.
    const text = build(
      { 'inner.rs': '#[cfg(unix)]\n#[test]\nfn a() {}\n#[test]\nfn b() {}\n' },
      [['unittests src/lib.rs', 1], ['unittests src/main.rs', 0], ['tests/inner.rs', 2]]
    );
    const row = dataRows(text).find((c) => c[0] === 'tests/inner.rs');
    assert.equal(row[3], '2');
    assert.equal(row[4], '1');
    assert.match(row[5], /cfg/);
  });

  it('a unix_only crate has a Windows floor of 0: it is not built there', () => {
    const text = build({ 'u.rs': '#![cfg(unix)]\n#[test]\nfn a() {}\n' }, [['unittests src/lib.rs', 1], ['unittests src/main.rs', 0], ['tests/u.rs', 5]]);
    const row = dataRows(text).find((c) => c[0] === 'tests/u.rs');
    assert.equal(row[2], 'yes');
    assert.equal(row[4], '0');
  });

  it('records the measured total and the derived floor in the header, as comments', () => {
    const text = build({ 'alpha.rs': '#[test]\nfn a() {}\n' }, [['unittests src/lib.rs', 550], ['unittests src/main.rs', 0], ['tests/alpha.rs', 34]]);
    assert.match(text, /# measured total: 584 passed, 0 failed/);
    // The floor FOLLOWS the real total instead of being a hand-set 300, as the review of revision 5 asked.
    assert.match(text, new RegExp(`# floor: ${Math.floor(584 * FLOOR_RATIO)}`));
  });
});

describe('gen-rust-binaries: the tree and the log must agree', () => {
  it('refuses a tests/*.rs file the log never ran — the table would describe another tree', () => {
    const root = tree({ 'alpha.rs': '#[test]\nfn a() {}\n', 'beta.rs': '#[test]\nfn b() {}\n' });
    assert.throws(
      () => buildTable({ rows: scanTree(root), measured: measureLog(logFor([['unittests src/lib.rs', 1], ['unittests src/main.rs', 0], ['tests/alpha.rs', 2]])), source: 'test' }),
      /tests\/beta\.rs/
    );
  });

  it('refuses a target the log ran that the tree does not hold', () => {
    const root = tree({ 'alpha.rs': '#[test]\nfn a() {}\n' });
    assert.throws(
      () => buildTable({ rows: scanTree(root), measured: measureLog(logFor([['unittests src/lib.rs', 1], ['unittests src/main.rs', 0], ['tests/alpha.rs', 2], ['tests/ghost.rs', 9]])), source: 'test' }),
      /tests\/ghost\.rs/
    );
  });
});

// ---- revision 5c, item 3a: the output must be reproducible ---------------------------
// the rehearsal of revision 5b regenerated the table from its OWN log of the same tree and got a file that
// differs from the committed one at exactly one line — line 15, the provenance comment, which
// named the generator's own input paths. All 46 data rows were identical. Because the header
// stamps the caller's argv, the output can never equal the committed file unless the author's
// exact arguments are replayed, so `cmp` cannot be a CI check — and a generated table nobody
// can regenerate is a hand-edited table with a comment on top.
// REVISION 5g. `main` now resolves its arguments against a root and refuses anything
// outside it. These fixtures live in two separate temporary directories on purpose (the
// case is that two DIFFERENT paths give the same bytes), so the root they share is the
// temporary directory itself — the confinement rule has its own cases below.
const TMP_ROOT = os.tmpdir();

describe('the generated header is deterministic (revision 5c)', () => {
  const log = logFor([['unittests src/lib.rs', 1], ['unittests src/main.rs', 0], ['tests/alpha.rs', 2]]);
  const files = { 'alpha.rs': '#[test]\nfn a() {}\n#[test]\nfn b() {}\n' };

  it('two runs over the same tree and the same log are byte-identical, whatever the paths', () => {
    const a = main([tree(files), writeLog(log)], TMP_ROOT);
    const b = main([tree(files), writeLog(log)], TMP_ROOT);
    assert.equal(a.code, 0);
    assert.equal(b.code, 0);
    assert.equal(a.out, b.out, 'the generator stamps something that is not in its inputs');
  });

  it('no header line contains a filesystem path from the caller', () => {
    const r = main([tree(files), writeLog(log)], TMP_ROOT);
    for (const line of r.out.split('\n').filter((l) => l.startsWith('#'))) {
      assert.equal(/\.\.\/|\/(tmp|var|Users|home)\//.test(line), false, `a caller path leaked: ${line}`);
      assert.equal(/\.log\b/.test(line) && !/<cargo-test\.log>/.test(line), false, `a log file name leaked: ${line}`);
    }
  });

  it('still records WHAT the table was made from, in words that cannot drift', () => {
    const r = main([tree(files), writeLog(log)], TMP_ROOT);
    assert.match(r.out, /# source: the runtime tree being pushed \+ a recorded `cargo test` run of it/);
  });

  it('names the leg whose log the committed table must equal, in the file itself', () => {
    const r = main([tree(files), writeLog(log)], TMP_ROOT);
    assert.match(r.out, /ubuntu-latest/);
  });
});

// REVISION 5g. Both arguments are paths, so both go through the repository rule.
describe('gen-rust-binaries: an argument that leaves the checkout is refused', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'genrb-root-'));
  mkdirSync(path.join(root, 'runtime', 'tests'), { recursive: true });
  mkdirSync(path.join(root, 'runtime', 'src'), { recursive: true });
  writeFileSync(
    path.join(root, 'runtime', 'Cargo.toml'),
    '[package]\nname = "aigentry-runtime"\n\n[lib]\npath = "src/lib.rs"\n\n[[bin]]\nname = "aigentry-runtime"\npath = "src/main.rs"\n'
  );
  writeFileSync(path.join(root, 'runtime', 'src', 'lib.rs'), '#[test]\nfn u() {}\n');
  writeFileSync(path.join(root, 'runtime', 'src', 'main.rs'), 'fn main() {}\n');
  writeFileSync(path.join(root, 'runtime', 'tests', 'a.rs'), '#[test]\nfn t() {}\n');
  writeFileSync(
    path.join(root, 'cargo.log'),
    logFor([['unittests src/lib.rs', 1], ['unittests src/main.rs', 0], ['tests/a.rs', 1]])
  );
  writeFileSync(path.join(path.dirname(root), 'genrb-outside.log'), 'nothing\n');

  it('refuses a log at ../outside and reads nothing', () => {
    const r = main(['runtime', '../genrb-outside.log'], root);
    assert.equal(r.code, 3);
    assert.match(r.err, /outside the repository/);
    assert.equal(r.out, '');
  });

  it('refuses an absolute tree outside the root', () => {
    const r = main([path.dirname(root), 'cargo.log'], root);
    assert.equal(r.code, 3);
    assert.match(r.err, /outside the repository/);
  });

  it('reads paths inside the root', () => {
    const r = main(['runtime', 'cargo.log'], root);
    assert.equal(r.code, 0);
    assert.match(r.out, /tests\/a\.rs/);
  });
});

// THE OTHER HALF OF THE WINDOWS SEPARATOR DEFECT, stated rather than changed. rust-report.mjs
// now normalises `tests\x.rs` to the table's spelling, because it must read logs from every
// leg. This generator must NOT: the table it writes is committed and platform-neutral, and a
// `tests\...` row would fail the unix leg. It is run on the ubuntu leg alone, and handed a
// Windows log it refuses loudly instead of writing rows nobody can use.
describe('gen-rust-binaries: a Windows log is refused, not silently converted', () => {
  it('fails, naming the absence of a target, rather than producing backslash rows', () => {
    const windows = logFor([['unittests src/lib.rs', 5], ['tests/alpha.rs', 3]]).replace(/Running (\S+)/g, (m, t) => `Running ${t.replace(/\//g, '\\')}`);
    assert.match(windows, /Running tests\\alpha\.rs/);
    // The refusal it gives: a result line arrives with no target before it, because no
    // `Running` line matched. Loud and about the log, which is what a reader needs.
    assert.throws(() => measureLog(windows), /has no target before it/);
  });
});
