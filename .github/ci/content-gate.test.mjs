// Cases for content-gate.mjs — the revised detect design (the revised detect design, as the
// controller revised it). Pure functions over a committed TSV, a synthetic filesystem view
// and a job-results object: no checkout, no workflow, no network.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import fsmod from 'node:fs';
import nodeOs from 'node:os';
import nodePath from 'node:path';
import { spawnSync } from 'node:child_process';
import { readExpectations, scan, gate, checkLegs, requiredJobs, cli as commandLine, parseLegSets } from './content-gate.mjs';
import { readJobs } from './workflow-read.mjs';

// The command line writes its table and its errors into the log and the summary of the job it runs
// in. Here it is handed made-up tables, so this process forgets the summary, and what is printed
// is kept from the log. The case that is about both brings a summary of its own.
delete process.env.GITHUB_STEP_SUMMARY;
let printed = '';
const cli = (...args) => {
  const { log, error } = console;
  const lines = [];
  console.log = (line) => lines.push(line);
  console.error = (line) => lines.push(line);
  try {
    return commandLine(...args);
  } finally {
    Object.assign(console, { log, error });
    printed = lines.join('\n');
  }
};

// The file this repository actually commits, read from beside this one. Revision 5c's
// first item is a claim about THAT file on a real branch, so a hand-written copy here
// would be the one thing the case must not trust.
const COMMITTED = readFileSync(new URL('./expected-content.tsv', import.meta.url), 'utf8');

// EVERY ROW OF THE COMMITTED TABLE READS `landed`. Cases below that are about the commits
// before the content arrived derive that earlier copy here — the state, the expiry, and the
// nested row's old marker, dir and floor — rather than carrying a second fixture that could
// drift.
const awaitingUntil = (piece, date) => [
  new RegExp(`^(${piece}\\t(?:[^\\t]*\\t){5})landed\\t-\\t`, 'm'), `$1awaiting\t${date}\t`,
];
const BEFORE_THE_TESTER = [
  [/^(compat-nested-fixtures\t)[^\t]*\t([^\t]*\t)[^\t]*\t[^\t]*\t/m,
    '$1runtime/compat/run.mjs\t$2runtime/compat/fixtures/work/apps/server\t3\t'],
  awaitingUntil('compat-nested-fixtures', '2027-01-31'),
  awaitingUntil('compat-fixtures', '2027-01-15'),
  awaitingUntil('journeys', '2027-01-15'),
  awaitingUntil('entry-rehomed', '2027-01-31'),
  awaitingUntil('engine-manifest', '2027-01-31'),
  awaitingUntil('v6-acceptance', '2027-01-31'),
  awaitingUntil('workbench-suites', '2027-01-31'),
  awaitingUntil('archived-readers', '2027-01-31'),
].reduce((text, [from, to]) => {
  // A derivation that matches nothing would leave the case reading the committed table.
  assert.match(text, from);
  return text.replace(from, to);
}, COMMITTED);

const TSV = [
  '# comment',
  'piece\tmarker\tmin_bytes\tdir\tmin_files\tjobs\tstate\texpiry\towner\tnote',
  'journeys\truntime/journeys/run.mjs\t200\truntime/journeys\t17\tjourneys\tawaiting\t2027-01-15\ttester\tthe 77-case measure',
  'compat-fixtures\truntime/compat/fixtures/PROVENANCE.md\t200\truntime/compat/fixtures\t20\tcompat\tlanded\t-\ttester\tfive packages',
  'entry-rehomed\tlib/serve.js\t100\tlib\t5\tproduct-entry\tawaiting\t2027-01-31\tentry owner\tmain layout',
].join('\n');

// A synthetic tree: path -> bytes for a file, or a number of files for a directory.
const tree = (over) =>
  Object.assign(
    {
      'runtime/compat/fixtures/PROVENANCE.md': { bytes: 4200 },
      'runtime/compat/fixtures': { files: 29 },
    },
    over
  );
const look = (t) => ({
  statFile: (p) => (t[p] && t[p].bytes !== undefined ? { bytes: t[p].bytes } : null),
  countFiles: (p) => (t[p] && t[p].files !== undefined ? t[p].files : null),
});

describe('content-gate: a flag is a real marker with content', () => {
  it('reads the committed expectations, skipping comments and the header', () => {
    const rows = readExpectations(TSV);
    assert.deepEqual(rows.map((r) => r.piece), ['journeys', 'compat-fixtures', 'entry-rehomed']);
    assert.equal(rows[0].state, 'awaiting');
    assert.equal(rows[0].expiry, '2027-01-15');
    assert.equal(rows[1].expiry, null);
  });

  it('is true only when the marker is present AND non-empty AND the directory has enough files', () => {
    assert.equal(scan({ expected: TSV, fs: look(tree()) }).flags['compat-fixtures'], true);
  });

  it('is FALSE on a bare directory with no marker — the reviewer objection, by name', () => {
    const t = tree();
    delete t['runtime/compat/fixtures/PROVENANCE.md'];
    const s = scan({ expected: TSV, fs: look(t) });
    assert.equal(s.flags['compat-fixtures'], false);
    assert.match(s.reasons['compat-fixtures'], /marker is absent/);
  });

  it('is FALSE on an EMPTY marker file', () => {
    const s = scan({ expected: TSV, fs: look(tree({ 'runtime/compat/fixtures/PROVENANCE.md': { bytes: 0 } })) });
    assert.equal(s.flags['compat-fixtures'], false);
    assert.match(s.reasons['compat-fixtures'], /0 bytes/);
  });

  it('is FALSE when the directory holds fewer files than the committed minimum', () => {
    const s = scan({ expected: TSV, fs: look(tree({ 'runtime/compat/fixtures': { files: 3 } })) });
    assert.equal(s.flags['compat-fixtures'], false);
    assert.match(s.reasons['compat-fixtures'], /3 files, fewer than the 20/);
  });
});

describe('content-gate: the gate job', () => {
  const flags = { journeys: false, 'compat-fixtures': true, 'entry-rehomed': false };
  const reasons = { journeys: 'marker is absent', 'entry-rehomed': 'marker is absent' };
  const run = (jobs, over = {}) =>
    gate({ expected: TSV, flags, reasons, jobs, today: '2026-12-21', ...over });

  it('passes when detect succeeded, the landed job succeeded and no expiry has passed', () => {
    const v = run({ detect: 'success', compat: 'success', journeys: 'skipped', 'product-entry': 'skipped' });
    assert.deepEqual(v.problems, []);
    assert.equal(v.ok, true);
  });

  it('FAILS when detect itself failed — otherwise its dependants skip and the run is green', () => {
    const v = run({ detect: 'failure', compat: 'success', journeys: 'skipped', 'product-entry': 'skipped' });
    assert.equal(v.ok, false);
    assert.match(v.problems.join('\n'), /detect concluded failure/);
  });

  it('FAILS when detect was skipped or cancelled, which is not a success', () => {
    for (const state of ['skipped', 'cancelled', '']) {
      assert.equal(run({ detect: state, compat: 'success' }).ok, false);
    }
  });

  it('FAILS when a LANDED piece\'s job was skipped — a skipped required check counts as success', () => {
    // the revised detect design, first way a failure hides: a compat regressing to "awaiting content"
    // would merge silently. Here it is a named failure of the one required check.
    const v = run({ detect: 'success', compat: 'skipped', journeys: 'skipped', 'product-entry': 'skipped' });
    assert.equal(v.ok, false);
    assert.match(v.problems.join('\n'), /compat-fixtures is landed but job compat concluded skipped/);
  });

  it('FAILS when a landed piece\'s job failed', () => {
    const v = run({ detect: 'success', compat: 'failure' });
    assert.equal(v.ok, false);
    assert.match(v.problems.join('\n'), /job compat concluded failure/);
  });

  it('FAILS when an awaiting row is past its expiry', () => {
    const v = run({ detect: 'success', compat: 'success' }, { today: '2027-01-16' });
    assert.equal(v.ok, false);
    assert.match(v.problems.join('\n'), /journeys has been awaiting since.*expiry 2027-01-15/);
  });

  it('passes on the expiry date itself and fails the day after', () => {
    const jobs = { detect: 'success', compat: 'success' };
    assert.equal(run(jobs, { today: '2027-01-15' }).ok, true);
    assert.equal(run(jobs, { today: '2027-01-16' }).ok, false);
  });

  it('FAILS when a piece is present while its row still says awaiting (the row cannot rot)', () => {
    const v = run({ detect: 'success', compat: 'success' }, { flags: { ...flags, journeys: true } });
    assert.equal(v.ok, false);
    // The line names both readings now (a row can be HELD awaiting on purpose), so the case
    // asks for what has not changed: the piece is named, and the row is not required.
    assert.match(v.problems.join('\n'), /is present in the checkout but its row says awaiting/);
  });

  it('refuses an awaiting row with no expiry rather than letting it sit forever', () => {
    const noExpiry = TSV.replace('awaiting\t2027-01-15', 'awaiting\t-');
    const v = gate({ expected: noExpiry, flags, reasons, jobs: { detect: 'success', compat: 'success' }, today: '2026-12-21' });
    assert.equal(v.ok, false);
    assert.match(v.problems.join('\n'), /awaiting with no expiry/);
  });

  it('writes a table naming every piece, its state and the job that answered for it', () => {
    const v = run({ detect: 'success', compat: 'success', journeys: 'skipped', 'product-entry': 'skipped' });
    assert.match(v.table, /\| piece \| expected \| present \| job \|/);
    assert.match(v.table, /compat-fixtures \| landed \| yes \| compat=success/);
    assert.match(v.table, /journeys \| awaiting until 2027-01-15 \| no \| journeys=skipped/);
  });
});

// ---------------------------------------------------------------------------
// Revision 5b — the review of revision 5, on the pinned matrix legs and the known-red register.
// ---------------------------------------------------------------------------

describe('content-gate: a marker present with its thresholds unmet is a FAILURE', () => {
  // The hole: land run.mjs plus 10 of 17 nested cases and `minFiles` is unmet, so the flag is
  // false, the job skips, the row stays `awaiting` and the gate passes. Half-landed content
  // then looks exactly like content that never landed.
  const partial = tree({
    'runtime/journeys/run.mjs': { bytes: 900 },
    'runtime/journeys': { files: 10 },
  });

  it('reports a third state, `partial`, rather than a false flag', () => {
    const s = scan({ expected: TSV, fs: look(partial) });
    assert.equal(s.flags.journeys, false);
    assert.equal(s.states.journeys, 'partial');
    assert.equal(s.states['entry-rehomed'], 'absent');
    assert.equal(s.states['compat-fixtures'], 'present');
  });

  it('a marker below min_bytes is partial too, not absent', () => {
    const thin = tree({ 'runtime/journeys/run.mjs': { bytes: 12 }, 'runtime/journeys': { files: 17 } });
    assert.equal(scan({ expected: TSV, fs: look(thin) }).states.journeys, 'partial');
  });

  it('the gate FAILS on a partial piece, awaiting or not, and names what is short', () => {
    const s = scan({ expected: TSV, fs: look(partial) });
    const v = gate({
      expected: TSV,
      flags: s.flags,
      reasons: s.reasons,
      states: s.states,
      jobs: { detect: { result: 'success' }, journeys: { result: 'skipped' }, compat: { result: 'success' }, 'product-entry': { result: 'skipped' } },
      today: '2026-12-22',
    });
    assert.equal(v.ok, false);
    assert.match(v.problems.join('\n'), /journeys/);
    assert.match(v.problems.join('\n'), /partial|fewer than/);
  });

  it('still passes when every awaiting piece is wholly absent', () => {
    const s = scan({ expected: TSV, fs: look(tree()) });
    const v = gate({
      expected: TSV,
      flags: s.flags,
      reasons: s.reasons,
      states: s.states,
      jobs: { detect: { result: 'success' }, journeys: { result: 'skipped' }, compat: { result: 'success' }, 'product-entry': { result: 'skipped' } },
      today: '2026-12-22',
    });
    assert.deepEqual(v.problems, []);
  });
});

describe('content-gate: the declared matrix legs are pinned by name', () => {
  // `needs.rust.result` is the JOB aggregate: delete windows-latest from strategy.matrix.os and
  // `rust` still concludes success, so the gate is green with an image untested. The leg SET is
  // read from the workflow file itself and compared with a committed list. What this proves is
  // that the legs are still DECLARED; that each declared leg passed is what the aggregate
  // already says, since a failed leg fails the job.
  const WORKFLOW = [
    'jobs:',
    '  rust:',
    '    strategy:',
    '      matrix:',
    '        os: [ubuntu-latest, macos-latest, windows-latest]',
    '    runs-on: ${{ matrix.os }}',
    '  test:',
    '    strategy:',
    '      matrix:',
    "        os: [ubuntu-latest, macos-latest, windows-latest]",
    "        node: ['20.11.0', '22']",
    '',
  ].join('\n');
  const EXPECTED_LEGS = [
    'job\tdimension\tvalues',
    'rust\tos\tubuntu-latest,macos-latest,windows-latest',
    'test\tos\tubuntu-latest,macos-latest,windows-latest',
    "test\tnode\t20.11.0,22",
  ].join('\n');

  it('reads a dimension that sits below a COMMENT inside matrix:', () => {
    // ci.yml's node-v6 matrix carries three comment lines before `node:`; a parser that lets a
    // comment end the matrix block reports the dimension as "not declared at all" and the gate
    // refuses a healthy workflow. Measured against the real file, not imagined.
    const commented = WORKFLOW.replace('      matrix:\n        os:', '      matrix:\n        # why these three\n\n        os:');
    assert.deepEqual(checkLegs({ workflow: commented, expected: EXPECTED_LEGS }), []);
  });

  it('accepts the workflow as it stands', () => {
    assert.deepEqual(checkLegs({ workflow: WORKFLOW, expected: EXPECTED_LEGS }), []);
  });

  it('FAILS when a leg is deleted from a matrix, naming the job, the dimension and the leg', () => {
    const cut = WORKFLOW.replace(
      '        os: [ubuntu-latest, macos-latest, windows-latest]\n    runs-on',
      '        os: [ubuntu-latest, macos-latest]\n    runs-on'
    );
    const problems = checkLegs({ workflow: cut, expected: EXPECTED_LEGS });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /rust/);
    assert.match(problems[0], /os/);
    assert.match(problems[0], /windows-latest/);
  });

  it('FAILS when a Node leg is dropped from main\'s own test job', () => {
    const cut = WORKFLOW.replace("        node: ['20.11.0', '22']", "        node: ['22']");
    assert.match(checkLegs({ workflow: cut, expected: EXPECTED_LEGS }).join('\n'), /test.*node.*20\.11\.0/);
  });

  it('FAILS when a job named in the list is gone from the workflow altogether', () => {
    const gone = WORKFLOW.replace('  rust:\n', '  rusty:\n');
    assert.match(checkLegs({ workflow: gone, expected: EXPECTED_LEGS }).join('\n'), /rust/);
  });

  it('notices a leg ADDED but not committed, so the list cannot rot either', () => {
    const added = WORKFLOW.replace(
      '        os: [ubuntu-latest, macos-latest, windows-latest]\n    runs-on',
      '        os: [ubuntu-latest, macos-latest, windows-latest, windows-2022]\n    runs-on'
    );
    assert.match(checkLegs({ workflow: added, expected: EXPECTED_LEGS }).join('\n'), /windows-2022/);
  });
});

describe('content-gate: a known-red leg is NAMED with an owner and an expiry, and stays red', () => {
  // The dispatch's question. The engine does not compile for win32 today (the engine owner), so the
  // `rust` leg on windows-latest fails at compile. It must not be masked, made
  // continue-on-error or dropped. So: the register NAMES it — job, leg, owner, expiry, reason —
  // and the gate still FAILS. The register changes the WORDING of a red run, never its verdict.
  const KNOWN_RED = [
    'job\tleg\towner\texpiry\treason',
    'rust\twindows-latest\tthe engine owner\t2027-01-31\tthe engine does not compile for win32 yet',
  ].join('\n');
  const askWith = (jobs, today, knownRed = KNOWN_RED) => {
    const s = scan({ expected: TSV, fs: look(tree()) });
    return gate({ expected: TSV, flags: s.flags, reasons: s.reasons, states: s.states, jobs, today, knownRed });
  };
  const RED = {
    detect: { result: 'success' },
    rust: { result: 'failure' },
    journeys: { result: 'skipped' },
    compat: { result: 'success' },
    'product-entry': { result: 'skipped' },
  };

  it('does NOT turn a known-red job green', () => {
    const v = askWith(RED, '2026-12-22');
    assert.equal(v.ok, false);
  });

  it('names the leg, its owner and its expiry in the problem it reports', () => {
    const text = askWith(RED, '2026-12-22').problems.join('\n');
    assert.match(text, /rust/);
    assert.match(text, /windows-latest/);
    assert.match(text, /the engine owner/);
    assert.match(text, /2027-01-31/);
  });

  // REVISION 5e. A register entry is keyed by JOB, and the only signal the gate has is the
  // job aggregate, which says failure without saying which leg failed. So a red on ANOTHER
  // leg of the same job prints as the known leg. The gate cannot tell them apart; the words
  // it prints must therefore not claim it can.
  it('says that the known leg is at least the leg that is red, not the only one', () => {
    const text = askWith(RED, '2026-12-22').problems.join('\n');
    assert.match(text, /at least the known leg/);
    assert.match(text, /other legs of this job may also be red/);
    assert.match(text, /open the job/);
  });

  it('says the same thing when the entry is past its expiry', () => {
    const text = askWith(RED, '2027-06-01').problems.join('\n');
    assert.match(text, /STILL RED/);
    assert.match(text, /at least the known leg/);
    assert.match(text, /other legs of this job may also be red/);
  });

  it('says so differently once the expiry has passed: a known red that was never fixed', () => {
    const text = askWith(RED, '2027-02-01').problems.join('\n');
    assert.match(text, /overdue|past its expiry/i);
    assert.equal(askWith(RED, '2027-02-01').ok, false);
  });

  it('refuses a register entry for a job that is GREEN: the register must not rot', () => {
    const green = Object.assign({}, RED, { rust: { result: 'success' } });
    const v = askWith(green, '2026-12-22');
    assert.equal(v.ok, false);
    assert.match(v.problems.join('\n'), /known-red.*rust|rust.*no longer/i);
  });

  it('with no register, this function now refuses rust ITSELF (revision 5c changed this)', () => {
    // Revision 5b recorded the opposite here: `rust` is named by no content row, so the gate
    // had no opinion and the run went red only through the gate JOB's required-job step.
    // the rehearsal of revision 5b case (c) measured what that costs — the script printed "every expectation
    // holds" over a red `rust` — and for any job not on that committed list there would have
    // been no protection at all. The script is no longer silent: a red job no entry names is
    // reported as UNKNOWN and the verdict is false. The workflow step still runs; the two now
    // agree instead of one relying on the other.
    const v = askWith(RED, '2026-12-22', '');
    assert.equal(v.ok, false);
    assert.match(v.problems.join('\n'), /red and UNKNOWN: rust/);
  });
});

// ---- revision 5c: the COMMITTED rows against the branch they land on -----------------
// the push planner / the rehearsal of revision 5b / the review of revision 5b all measured the same thing: on 5c49599 the `v6-acceptance`
// row reads `partial`, because commit A already landed apps/server/sessions.mjs while the
// row's directory `modules/` holds nothing — and a partial piece is a failure whatever the
// row says. So `detect` fails and `gate` with it, on the workflow commit itself.
//
// The rule is right; the row was wrong. This case holds EVERY row to the branch: on the
// commit that lands these workflows, each piece must read `absent` (it has not landed) or
// `landed` — never `partial`. The marker must be a file that arrives WITH the row's directory.
//
// The fixture is the branch, measured: 245 files at 5c49599 (sealed
// 245/245 by the rehearsal of revision 5b). Only the paths these rows name are listed; everything else on the
// branch is irrelevant to them, and a path absent from this table is absent from the branch.
const BRANCH = {
  'apps/server/sessions.mjs': { bytes: 18002 }, // commit A landed this one
  lib: { files: 6 },
};

describe('every committed row is absent or landed on the branch (revision 5c)', () => {
  it('names the real rows, so this case cannot pass by reading a stale file', () => {
    const rows = readExpectations(COMMITTED);
    assert.equal(rows.length, 8);
    assert.ok(rows.some((r) => r.piece === 'v6-acceptance'));
  });

  it('computes absent or landed for every row — never partial', () => {
    const s = scan({ expected: COMMITTED, fs: look(BRANCH) });
    const bad = Object.entries(s.states).filter(([, v]) => v === 'partial');
    assert.deepEqual(bad, [], `partial on arrival: ${bad.map(([p]) => p).join(', ')}`);
  });

  // This case is about a tree staged BEFORE the tester's content, so it reads the
  // predecessor copy of the table: against this commit's copy those rows say landed.
  it('and the gate therefore passes on the workflow commit, with every job skipped', () => {
    const jobs = { detect: { result: 'success' } };
    for (const r of readExpectations(BEFORE_THE_TESTER)) for (const j of r.jobs) jobs[j] = { result: 'skipped' };
    const s = scan({ expected: BEFORE_THE_TESTER, fs: look(BRANCH) });
    const v = gate({ expected: BEFORE_THE_TESTER, flags: s.flags, reasons: s.reasons, states: s.states, jobs, today: '2026-12-22' });
    assert.equal(v.ok, true, v.problems.join('\n'));
  });

  it('v6-acceptance in particular: its marker arrives WITH modules/, not before it', () => {
    const row = readExpectations(COMMITTED).find((r) => r.piece === 'v6-acceptance');
    assert.ok(row.marker.startsWith(`${row.dir}/`),
      `the marker ${row.marker} is outside ${row.dir}/, so one can land without the other`);
  });

  it('still refuses the 5b row: this is a Red that was real, kept as a case', () => {
    const fiveB = COMMITTED.replace(/^v6-acceptance\t[^\t]*/m, 'v6-acceptance\tapps/server/sessions.mjs');
    assert.equal(scan({ expected: fiveB, fs: look(BRANCH) }).states['v6-acceptance'], 'partial');
  });
});

// ---- revision 5c: a leg GitHub never started ----------------------------------------
// On the run for the apps commit both macOS legs of main's `test` job were CANCELLED with
// zero steps run: "The job was not acquired by Runner of type hosted" — hosted capacity, not
// a defect in the tree. Revision 5b printed `required job test concluded cancelled`, a line a
// reader cannot tell from a failing test, and nothing told them what to do about it.
//
// It must still FAIL — a job that never ran proves nothing, and GitHub counts a skipped
// required check as successful — but it must say what happened, and how to clear it.
describe('a required job that never ran (revision 5c)', () => {
  const UNCONDITIONAL = ['detect', 'test', 'readme', 'rust'];
  const all = (result) => Object.fromEntries(UNCONDITIONAL.map((j) => [j, { result }]));

  it('passes when all four succeeded', () => {
    const v = requiredJobs({ jobs: all('success'), unconditional: UNCONDITIONAL });
    assert.equal(v.ok, true);
    assert.deepEqual(v.notRun, []);
  });

  it('fails a FAILURE as a failure, in the words of a red test', () => {
    const jobs = Object.assign(all('success'), { rust: { result: 'failure' } });
    const v = requiredJobs({ jobs, unconditional: UNCONDITIONAL });
    assert.equal(v.ok, false);
    assert.deepEqual(v.notRun, []);
    assert.match(v.problems.join('\n'), /rust concluded failure/);
    assert.equal(v.problems.join('\n').includes('not run'), false);
  });

  it('fails a CANCELLED job as NOT RUN, named, with the result', () => {
    const jobs = Object.assign(all('success'), { test: { result: 'cancelled' } });
    const v = requiredJobs({ jobs, unconditional: UNCONDITIONAL });
    assert.equal(v.ok, false);
    assert.deepEqual(v.notRun, ['test']);
    assert.match(v.problems.join('\n'), /not run: test \(cancelled\)/);
  });

  it('says the same of a SKIPPED required job and of one that is absent entirely', () => {
    const skipped = requiredJobs({ jobs: Object.assign(all('success'), { readme: { result: 'skipped' } }), unconditional: UNCONDITIONAL });
    assert.deepEqual(skipped.notRun, ['readme']);
    assert.match(skipped.problems.join('\n'), /not run: readme \(skipped\)/);
    const absent = requiredJobs({ jobs: { detect: { result: 'success' } }, unconditional: UNCONDITIONAL });
    assert.deepEqual(absent.notRun, ['test', 'readme', 'rust']);
    assert.match(absent.problems.join('\n'), /not run: test \(no result at all\)/);
  });

  it('gives the one-line instruction, once, not once per job', () => {
    const jobs = Object.assign(all('success'), { test: { result: 'cancelled' }, readme: { result: 'cancelled' } });
    const v = requiredJobs({ jobs, unconditional: UNCONDITIONAL });
    const text = v.problems.join('\n');
    assert.equal(text.match(/Re-run/g).length, 1);
    assert.match(text, /Re-run jobs/i);
  });

  it('never calls a not-run job a pass, however many there are', () => {
    const v = requiredJobs({ jobs: all('cancelled'), unconditional: UNCONDITIONAL });
    assert.equal(v.ok, false);
    assert.equal(v.notRun.length, 4);
  });

  it('accepts the raw toJSON(needs) shape and a flattened string alike', () => {
    const v = requiredJobs({ jobs: { detect: 'success', test: 'success', readme: 'success', rust: 'cancelled' }, unconditional: UNCONDITIONAL });
    assert.deepEqual(v.notRun, ['rust']);
  });
});

// ---- revision 5c, item 3c: the register's two holes ---------------------------------
// the rehearsal of revision 5b measured both. (c) a red leg with NO entry: the script printed "every expectation
// holds" and exited 0 — the run only went red because the workflow's own last step happens to
// list `rust`. The protection was real but came from somewhere else, and for any job not on
// that list there is none. And the `leg` column was never checked against the declared leg
// set, so an entry could name a leg that does not exist and look like cover.
describe('a red job with no register entry is red and UNKNOWN (revision 5c)', () => {
  const LEGS = [
    'job\tdimension\tvalues',
    'rust\tos\tubuntu-latest,macos-latest,windows-latest',
    'test\tos\tubuntu-latest,macos-latest,windows-latest',
  ].join('\n');
  const ENTRY = [
    'job\tleg\towner\texpiry\treason',
    'rust\twindows-latest\tthe engine owner\t2027-01-31\tthe engine does not compile for win32 yet',
  ].join('\n');
  const ask = (jobs, knownRed, legs = LEGS) => {
    const s = scan({ expected: TSV, fs: look(tree()) });
    return gate({ expected: TSV, flags: s.flags, reasons: s.reasons, states: s.states, jobs, today: '2026-12-22', knownRed, legs });
  };
  const GREEN = { detect: { result: 'success' }, compat: { result: 'success' }, journeys: { result: 'skipped' }, 'product-entry': { result: 'skipped' } };

  it('says nothing when nothing is red', () => {
    assert.equal(ask(GREEN, '').ok, true);
  });

  it('refuses a red job that no entry names, and calls it UNKNOWN', () => {
    const v = ask(Object.assign({}, GREEN, { rust: { result: 'failure' } }), '');
    assert.equal(v.ok, false);
    assert.match(v.problems.join('\n'), /red and UNKNOWN: rust/);
  });

  it('names the declared legs, since a job aggregate cannot say which leg it was', () => {
    const v = ask(Object.assign({}, GREEN, { rust: { result: 'failure' } }), '');
    assert.match(v.problems.join('\n'), /ubuntu-latest, macos-latest, windows-latest/);
  });

  it('does not call it unknown once an entry names it', () => {
    const v = ask(Object.assign({}, GREEN, { rust: { result: 'failure' } }), ENTRY);
    assert.equal(v.ok, false);
    assert.equal(v.problems.join('\n').includes('UNKNOWN'), false);
    assert.match(v.problems.join('\n'), /Named, not excused/);
  });

  it('refuses an entry whose leg is not in the declared leg set', () => {
    const wrong = ENTRY.replace('windows-latest', 'windows-2019');
    const v = ask(Object.assign({}, GREEN, { rust: { result: 'failure' } }), wrong);
    assert.equal(v.ok, false);
    assert.match(v.problems.join('\n'), /windows-2019 is not a declared leg of rust/);
  });

  it('refuses an entry for a job with no declared legs at all', () => {
    const v = ask(Object.assign({}, GREEN, { rust: { result: 'failure' } }), ENTRY, 'job\tdimension\tvalues\ntest\tos\tubuntu-latest');
    assert.equal(v.ok, false);
    assert.match(v.problems.join('\n'), /rust declares no legs/);
  });

  it('checks the leg only when a leg set was given: no file, no false accusation', () => {
    const v = gate({ expected: TSV, flags: {}, states: {}, jobs: Object.assign({}, GREEN, { rust: { result: 'failure' } }), today: '2026-12-22', knownRed: ENTRY });
    assert.equal(v.problems.join('\n').includes('not a declared leg'), false);
  });
});

// ---- revision 5c, item 3d: the node-v6 environment gap, named ------------------------
// the rehearsal of revision 5b: ci.yml sets AIGENTRY_RUNTIME_BIN, AIGENTRY_BASE_TREE and AIGENTRY_ADAPTER_DIR
// NOWHERE. It is silent today only because the row is awaiting and the job skips, and no row
// or register entry says so — a gap that is invisible until the day the row is flipped, when
// it would look like a defect in the tester's suites.
//
// The DECISION for this commit (see this revision's report): the complete recipe is revision 7's, which lands
// with its own commit; in THIS commit the row carries the gap as its reason, so the controller
// flipping the row reads it first. Silence is what was not allowed; the recipe or the reason
// were both offered, and a half-set recipe would be worse than either.
//
// The recipe has landed in the job since. The cases stay: they hold the row to whatever the job
// does not set, so taking a variable out again is not silent either.
describe('the node-v6 env gap is named by the row, not silent (revision 5c)', () => {
  const WORKFLOW_ENV = readFileSync(new URL('../workflows/ci.yml', import.meta.url), 'utf8');
  const NEEDED = ['AIGENTRY_RUNTIME_BIN', 'AIGENTRY_BASE_TREE', 'AIGENTRY_ADAPTER_DIR',
    'AIGENTRY_HUB_DIR', 'AIGENTRY_HUB_FIXTURE'];

  it('reads the real row, and the row is the v6-acceptance one', () => {
    const row = readExpectations(COMMITTED).find((r) => r.piece === 'v6-acceptance');
    assert.ok(row, 'there is no v6-acceptance row to carry the reason');
    // The CI job plus, since the first hosted run, the two CT bundles that need the same
    // content: all three are governed by this one row.
    assert.deepEqual(row.jobs, ['node-v6', 'acceptance', 'flake']);
  });

  // THE DEAD ASSERTION, FOUND BY THE INDEPENDENT REVIEW. The probe below used to be built as
  // new RegExp(`^\\\\s+${name}:`) inside a TEMPLATE LITERAL, which is the regex
  // ^\\s+NAME: — a literal backslash followed by one or more letters `s`. It matched nothing,
  // ever, so the "the job already sets it" branch was unreachable and this case only asserted
  // the note. It passed, and would have gone falsely red the day the variables were set. The
  // probe is now one named function with cases of its own, below.
  const setsEnv = (name) => new RegExp('^\\s+' + name + ':', 'm').test(WORKFLOW_ENV);

  it('the probe itself works: a variable ci.yml DOES set reads as set', () => {
    assert.equal(setsEnv('AIGENTRY_SAFE_SCRATCH'), true, 'the probe cannot see a variable that is set');
  });

  it('and a name nothing sets reads as not set', () => {
    assert.equal(setsEnv('AIGENTRY_NOT_A_VARIABLE_ANYWHERE'), false);
  });

  it('every variable the job does not set is named in the row, by name', () => {
    const row = readExpectations(COMMITTED).find((r) => r.piece === 'v6-acceptance');
    for (const name of NEEDED) {
      if (setsEnv(name)) continue;
      assert.match(row.note, new RegExp(name), `${name} is set nowhere and named nowhere`);
    }
  });

  it('and the row points at the recipe that would close it, not just at the hole', () => {
    const row = readExpectations(COMMITTED).find((r) => r.piece === 'v6-acceptance');
    // The note names the recipe in plain words (a committed file carries no path
    // outside the repository), so the case asks for the words, not the path.
    assert.match(row.note, /measured environment recipe/);
    assert.match(row.note, /the complete recipe/);
  });
});

// REVISION 5g. Every path the CLI is handed — the table, the needs JSON, the checkout
// directory, the workflow file — is resolved against the repository root and refused if it
// lands outside it. `cli` returns its exit code, so the rule is asserted directly.
describe('content-gate: an argument that leaves the checkout is refused', () => {
  const root = fsmod.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'cg-root-'));
  fsmod.mkdirSync(nodePath.join(root, '.github', 'ci'), { recursive: true });
  fsmod.writeFileSync(nodePath.join(root, 'table.tsv'), TSV);
  fsmod.writeFileSync(nodePath.join(root, 'needs.json'), '{"detect":{"result":"success"}}');
  fsmod.writeFileSync(nodePath.join(nodePath.dirname(root), 'cg-outside.tsv'), TSV);

  it('refuses a table at ../outside and reads nothing', () => {
    assert.equal(cli(['awaiting', '../cg-outside.tsv'], root), 3);
  });

  it('refuses an absolute table outside the root', () => {
    assert.equal(cli(['awaiting', nodePath.join(nodePath.dirname(root), 'cg-outside.tsv')], root), 3);
  });

  it('refuses a checkout directory outside the root', () => {
    assert.equal(cli(['scan', 'table.tsv', nodePath.dirname(root)], root), 3);
  });

  it('refuses a needs file outside the root', () => {
    assert.equal(cli(['gate', 'table.tsv', '../cg-outside.tsv', '.'], root), 3);
  });

  it('reads a table inside the root', () => {
    assert.notEqual(cli(['awaiting', 'table.tsv'], root), 3);
  });
});

// REVISION 5g, measured. ci.yml and ct.yml hand the gate the job conclusions as a file the
// WORKFLOW wrote into RUNNER_TEMP — runner data, not repository content, and not under the
// checkout. The gate names that one directory explicitly for that one argument; a path in
// neither place is still refused, so no workflow line changes.
describe('content-gate: the job conclusions come from the runner temp directory', () => {
  const root = fsmod.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'cg-ws-'));
  const tmp = fsmod.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'cg-tmp-'));
  fsmod.writeFileSync(nodePath.join(root, 'table.tsv'), TSV);
  fsmod.writeFileSync(nodePath.join(tmp, 'jobs.json'), '{"detect":{"result":"success"}}');
  fsmod.writeFileSync(nodePath.join(nodePath.dirname(root), 'cg-elsewhere.json'), '{}');

  const withTemp = (fn) => {
    const before = process.env.RUNNER_TEMP;
    process.env.RUNNER_TEMP = tmp;
    try { return fn(); } finally {
      if (before === undefined) delete process.env.RUNNER_TEMP; else process.env.RUNNER_TEMP = before;
    }
  };

  it('accepts the needs file the workflow wrote there', () => {
    assert.notEqual(withTemp(() => cli(['required', nodePath.join(tmp, 'jobs.json'), 'detect'], root)), 3);
  });

  it('accepts it for the gate as well', () => {
    assert.notEqual(withTemp(() => cli(['gate', 'table.tsv', nodePath.join(tmp, 'jobs.json'), '.'], root)), 3);
  });

  it('a refusal is printed and written to the summary of its run, and these cases have none', () => {
    assert.equal(process.env.GITHUB_STEP_SUMMARY, undefined);
    fsmod.writeFileSync(nodePath.join(root, 'gone.tsv'),
      `${TSV.split('\n').find((line) => line.startsWith('piece\t'))}\ngone\tno/such/file\t1\t-\t0\t-\tlanded\t-\tnobody\ta sample\n`);
    const summary = nodePath.join(tmp, 'summary.md');
    process.env.GITHUB_STEP_SUMMARY = summary;
    try {
      assert.equal(withTemp(() => cli(['gate', 'gone.tsv', nodePath.join(tmp, 'jobs.json'), '.'], root)), 1);
    } finally {
      delete process.env.GITHUB_STEP_SUMMARY;
    }
    const written = fsmod.readFileSync(summary, 'utf8');
    for (const text of [printed, written]) assert.match(text, /^\| gone \| landed \| no \|/m);
    assert.match(printed, /^::error::content gate: gone is landed but is not present/m);
    assert.match(written, /^::error:: gone is landed but is not present/m);
  });

  it('still refuses a conclusions file somewhere else entirely', () => {
    assert.equal(withTemp(() => cli(['required', nodePath.join(nodePath.dirname(root), 'cg-elsewhere.json'), 'detect'], root)), 3);
  });
});

// ---- MEASURED ON THE FIRST HOSTED RUN: ct.yml did not ask the table --------------------
// `acceptance` and `flake` ran although modules/** is not on the branch, so they failed for
// content they cannot have ("Cannot find module .../modules/installer/artifacts.mjs",
// "AIGENTRY_RUNTIME_BIN must be set", 24 of 24 flake runs), and the CT gate then failed on
// their results — because both were in the gate's UNCONDITIONAL list, required whatever the
// table says. ci.yml never did this: its node-v6 job is gated on the same row's flag.
//
// The rule: a CT bundle whose content row reads `awaiting` is SKIPPED and reported awaiting,
// never run. Only `detect` is required unconditionally in CT.
describe('the CT bundles are governed by the same table as the CI jobs', () => {
  const row = () => readExpectations(COMMITTED).find((r) => r.piece === 'v6-acceptance');

  it('the acceptance row names the CT bundles that need its content', () => {
    assert.ok(row().jobs.includes('acceptance'), 'acceptance is not named by any row');
    assert.ok(row().jobs.includes('flake'), 'flake is not named by any row');
  });

  it('only detect is required unconditionally in CT', () => {
    const jobs = { detect: { result: 'success' }, acceptance: { result: 'skipped' }, flake: { result: 'skipped' } };
    const v = requiredJobs({ jobs, unconditional: ['detect'] });
    assert.equal(v.ok, true, v.problems.join('\n'));
  });

  // This case is about a tree staged BEFORE the tester's content, so it reads the
  // predecessor copy of the table: against this commit's copy those rows say landed.
  it('the gate passes when a bundle is skipped and its row says awaiting', () => {
    const tree = { lib: { files: 6 } };
    const s = scan({ expected: BEFORE_THE_TESTER, fs: look(tree) });
    const jobs = { detect: { result: 'success' } };
    for (const r of readExpectations(BEFORE_THE_TESTER)) for (const j of r.jobs) jobs[j] = { result: 'skipped' };
    const v = gate({ expected: BEFORE_THE_TESTER, flags: s.flags, reasons: s.reasons, states: s.states, jobs, today: '2026-12-22' });
    assert.equal(v.ok, true, v.problems.join('\n'));
  });

  it('and still refuses a skipped bundle once its row says landed', () => {
    const landed = BEFORE_THE_TESTER.replace(
      /^(v6-acceptance\t(?:[^\t]*\t){5})awaiting\t[^\t]*\t/m,
      '$1landed\t-\t'
    );
    assert.notEqual(landed, BEFORE_THE_TESTER);
    const tree = { lib: { files: 14 }, 'lib/runtime.js': { bytes: 1858 } };
    const s = scan({ expected: landed, fs: look(tree) });
    const jobs = { detect: { result: 'success' } };
    for (const r of readExpectations(landed)) for (const j of r.jobs) jobs[j] = { result: 'skipped' };
    const v = gate({ expected: landed, flags: s.flags, reasons: s.reasons, states: s.states, jobs, today: '2026-12-22' });
    assert.equal(v.ok, false);
  });
});

// Found by replaying the CT gate locally. The known-red register is keyed by JOB, and CT
// has no `rust` job at all — so the entry for it matched a job that is not in this
// workflow, and the CT gate refused every run for a red leg CT never had. An entry speaks
// about a job of the run it is reading; a job absent from the conclusions is not a red one.
// A LANDED row whose job never ran is still a failure: that is the gate's own rule above,
// and the case below keeps it.
describe('the known-red register speaks only about jobs this run has', () => {
  const ENTRY = [
    'job\tleg\towner\texpiry\treason',
    'rust\twindows-latest\tthe engine owner\t2027-01-31\tthe engine does not compile for win32 yet',
  ].join('\n');
  const ctJobs = { detect: { result: 'success' }, acceptance: { result: 'skipped' }, flake: { result: 'skipped' } };
  const ask = (jobs) => {
    const s = scan({ expected: TSV, fs: look(tree()) });
    return gate({ expected: TSV, flags: s.flags, reasons: s.reasons, states: s.states, jobs, today: '2026-12-22', knownRed: ENTRY });
  };

  it('says nothing about rust in a run that has no rust job', () => {
    const v = ask(ctJobs);
    assert.equal(v.problems.join('\n').includes('rust'), false, v.problems.join('\n'));
  });

  it('and still names it in a run that does have it, red', () => {
    const v = ask(Object.assign({ rust: { result: 'failure' } }, ctJobs));
    assert.match(v.problems.join('\n'), /rust leg windows-latest is red and KNOWN/);
  });

  it('and still refuses an entry for a job that succeeded', () => {
    const v = ask(Object.assign({ rust: { result: 'success' } }, ctJobs));
    assert.match(v.problems.join('\n'), /remove the entry in the commit that fixed it/);
  });
});

// REVIEW OF REVISION 5i, the NOTE. Skipping an entry whose job is not in the run was right
// for CT — the register must not refuse a workflow for a leg it never had — but it made a
// typo'd entry SILENTLY INERT: `rsut` would be skipped by every run of every workflow and
// name nothing. So the register is also read against the declared leg sets, which name every
// job that is pinned anywhere: an entry for a job no workflow declares is a FAILURE, while
// an entry for a declared job that this particular run does not have is simply not applied.
describe('a register entry for a job no workflow has is caught, not ignored', () => {
  const LEGS = ['job\tdimension\tlegs', 'rust\tos\tubuntu-latest,macos-latest,windows-latest'].join('\n');
  const ask = (knownRed, jobs, legs = LEGS) => {
    const s = scan({ expected: TSV, fs: look(tree()) });
    return gate({ expected: TSV, flags: s.flags, reasons: s.reasons, states: s.states, jobs, today: '2026-12-22', knownRed, legs });
  };
  const entry = (job) => ['job\tleg\towner\texpiry\treason',
    `${job}\twindows-latest\tthe engine owner\t2027-01-31\tthe engine does not compile for win32 yet`].join('\n');
  const CT = { detect: { result: 'success' }, acceptance: { result: 'skipped' }, flake: { result: 'skipped' } };

  it('refuses an entry whose job is declared nowhere, naming it', () => {
    const v = ask(entry('rsut'), CT);
    assert.equal(v.ok, false);
    assert.match(v.problems.join('\n'), /rsut/);
    assert.match(v.problems.join('\n'), /no workflow declares/);
  });

  it('still says nothing about a DECLARED job this run does not have', () => {
    const v = ask(entry('rust'), CT);
    assert.equal(v.problems.join('\n').includes('rust'), false, v.problems.join('\n'));
  });

  it('and still names it in a run that does have it, red', () => {
    const v = ask(entry('rust'), Object.assign({ rust: { result: 'failure' } }, CT));
    assert.match(v.problems.join('\n'), /rust leg windows-latest is red and KNOWN/);
  });

  it('makes no accusation when no leg set is committed at all', () => {
    const v = ask(entry('rsut'), CT, '');
    assert.equal(v.problems.join('\n').includes('rsut'), false);
  });
});

// THE AMENDMENT, MERGED BY HAND. Two changes wanted the same v6-acceptance line: revision 5i
// set `jobs` to the three jobs that need the content, and the amendment moved the marker to
// the loader the entry commit brings. Applied one after the other, each would drop the
// other's half. One line now carries both meanings, and these cases hold each half.
//
// The measurement behind the marker: with the 33 module files overlaid, acceptance collects
// 393 and 64 fail, because the branch's lib/commands.js has no `runtime` verb. So the
// modules commit must NOT make this row present — it cannot make the jobs pass.
describe('the merged v6-acceptance row keeps both halves', () => {
  const row = () => readExpectations(COMMITTED).find((r) => r.piece === 'v6-acceptance');
  const MODULES_COMMIT = { lib: { files: 6 }, modules: { files: 29 }, shared: { files: 4 },
    'modules/terminals/evidence.mjs': { bytes: 6711 } };

  it('the marker is the loader only the entry commit brings', () => {
    assert.equal(row().marker, 'lib/runtime.js');
    assert.equal(row().dir, 'lib');
  });

  it('and the three jobs that need the content are all named', () => {
    assert.deepEqual(row().jobs, ['node-v6', 'acceptance', 'flake']);
  });

  // THE CASE THE REVIEW ASKED FOR. If the modules commit lands while the marker is still a
  // modules file, this row reads `present` against an `awaiting` row and the gate refuses
  // the modules commit — the failure the merge exists to prevent.
  // This case is about a tree staged BEFORE the tester's content, so it reads the
  // predecessor copy of the table: against this commit's copy those rows say landed.
  it('the modules commit leaves this row absent, and the gate passes', () => {
    const s = scan({ expected: BEFORE_THE_TESTER, fs: look(MODULES_COMMIT) });
    assert.equal(s.states['v6-acceptance'], 'absent');
    const jobs = { detect: { result: 'success' } };
    for (const r of readExpectations(BEFORE_THE_TESTER)) for (const j of r.jobs) jobs[j] = { result: 'skipped' };
    const v = gate({ expected: BEFORE_THE_TESTER, flags: s.flags, reasons: s.reasons, states: s.states, jobs, today: '2026-12-22' });
    assert.equal(v.ok, true, v.problems.join('\n'));
  });

  it('with the un-merged marker it would read present and the gate would refuse', () => {
    const unmerged = BEFORE_THE_TESTER.replace(/^(v6-acceptance\t)[^\t]*\t[^\t]*\t[^\t]*\t/m,
      '$1modules/terminals/evidence.mjs\t500\tmodules\t');
    assert.notEqual(unmerged, BEFORE_THE_TESTER);
    const s = scan({ expected: unmerged, fs: look(MODULES_COMMIT) });
    assert.equal(s.states['v6-acceptance'], 'present');
    const jobs = { detect: { result: 'success' } };
    for (const r of readExpectations(unmerged)) for (const j of r.jobs) jobs[j] = { result: 'skipped' };
    const v = gate({ expected: unmerged, flags: s.flags, reasons: s.reasons, states: s.states, jobs, today: '2026-12-22' });
    assert.equal(v.ok, false);
    assert.match(v.problems.join('\n'), /its row says awaiting/);
  });
});

// A LEG THAT HAS NOT BEEN MEASURED TO THE END. The first hosted Linux run of the rust job was
// cancelled with one binary still running, so that leg has no complete numbers: it is not
// green, and calling it a known red would claim an understanding of it that nobody has. The
// register grows a `state` column — `red` (the default, and what an entry without the column
// means) and `unmeasured` — and says which it is in words.
describe('a leg with no complete measurement is named as unmeasured, not as a known red', () => {
  const LEGS = [
    'job\tdimension\tvalues',
    'rust\tos\tubuntu-latest,macos-latest,windows-latest',
  ].join('\n');
  const REGISTER = [
    'job\tleg\towner\texpiry\treason\tstate',
    'rust\twindows-latest\tthe engine owner\t2027-01-31\tdoes not compile there yet\tred',
    'rust\tubuntu-latest\tthis revision\t2027-01-31\tthe first run was cancelled mid-binary\tunmeasured',
  ].join('\n');
  const ask = (result) => gate({
    expected: 'piece\tmarker\tmin_bytes\tdir\tmin_files\tjobs\tstate\texpiry\towner\tnote',
    flags: {}, states: {}, jobs: { rust: { result } },
    today: '2026-12-22', knownRed: REGISTER, legs: LEGS,
  });

  it('says the leg is not yet measured to the end, and does not call it a known red', () => {
    const text = ask('failure').problems.join('\n');
    assert.match(text, /rust leg ubuntu-latest is NOT YET MEASURED TO THE END/);
    assert.equal(/ubuntu-latest is red and KNOWN/.test(text), false);
  });

  it('keeps calling the other leg a known red in the same run', () => {
    assert.match(ask('failure').problems.join('\n'), /rust leg windows-latest is red and KNOWN/);
  });

  it('still refuses the run: unmeasured is not green', () => {
    assert.equal(ask('failure').ok, false);
  });

  it('and an entry without the column still reads as a known red', () => {
    const old = [
      'job\tleg\towner\texpiry\treason',
      'rust\twindows-latest\tthe engine owner\t2027-01-31\tdoes not compile there yet',
    ].join('\n');
    const v = gate({ expected: 'piece\tmarker\tmin_bytes\tdir\tmin_files\tjobs\tstate\texpiry\towner\tnote',
      flags: {}, states: {}, jobs: { rust: { result: 'failure' } }, today: '2026-12-22', knownRed: old, legs: LEGS });
    assert.match(v.problems.join('\n'), /is red and KNOWN/);
  });

  it('an unknown state is a failure, not a silent default', () => {
    const typo = REGISTER.replace('\tunmeasured', '\tunmeasurd');
    const v = gate({ expected: 'piece\tmarker\tmin_bytes\tdir\tmin_files\tjobs\tstate\texpiry\towner\tnote',
      flags: {}, states: {}, jobs: { rust: { result: 'failure' } }, today: '2026-12-22', knownRed: typo, legs: LEGS });
    assert.match(v.problems.join('\n'), /unmeasurd/);
  });

  it('the committed register no longer says that about the Linux leg, which has been measured', () => {
    const text = readFileSync(new URL('./known-red.tsv', import.meta.url), 'utf8');
    assert.equal(/^rust\tubuntu-latest\t/m.test(text), false);
  });
});

// ---- THE TESTER'S COMMIT: the three rows that must change with it ---------------------
//
// MEASURED on the staged set (112 files, seal 110/110 plus its own table). The publication
// review found the commit fails its own required check on arrival, and these cases hold
// each half of that, so the change cannot be dropped and cannot drift from the set:
//
//   compat-nested-fixtures  marker runtime/compat/run.mjs is PRESENT (8446 bytes) while its
//                           dir runtime/compat/fixtures/work/apps/server holds TWO files
//                           (http.mjs 8065, store-api.mjs 60945) against min_files 3 —
//                           `partial`, and a partial piece fails whatever the row says.
//   compat-fixtures         PROVENANCE.md present (7475) and 49 files >= 20: `present`
//                           against a row that still says `awaiting`.
//   journeys                run.mjs present (9388) and 24 files >= 17: the same.
const TESTER_SET = {
  'runtime/compat/fixtures/PROVENANCE.md': { bytes: 7475 },
  'runtime/compat/fixtures': { files: 49 },
  'runtime/compat/run.mjs': { bytes: 8446 },
  'runtime/compat/fixtures/work/apps/server': { files: 2 },
  'runtime/compat/fixtures/work/apps/server/http.mjs': { bytes: 8065 },
  'runtime/compat/fixtures/http-source/apps/server': { files: 8 },
  'runtime/compat/fixtures/http-source/apps/server/main.mjs': { bytes: 20275 },
  'runtime/journeys/run.mjs': { bytes: 9388 },
  'runtime/journeys': { files: 24 },
  lib: { files: 6 },
};
const THREE = ['compat-fixtures', 'compat-nested-fixtures', 'journeys'];

describe("the tester's set, against the rows as they stood before this commit", () => {
  const BEFORE = BEFORE_THE_TESTER;

  it('is a different table from the one this commit lands', () => {
    assert.notEqual(BEFORE, COMMITTED);
  });

  it('reads PARTIAL for the nested fixtures: the marker is there, the threshold is not', () => {
    const s = scan({ expected: BEFORE, fs: look(TESTER_SET) });
    assert.equal(s.states['compat-nested-fixtures'], 'partial');
    assert.match(s.reasons['compat-nested-fixtures'], /2 file/);
  });

  it('reads PRESENT for compat-fixtures while that row still says awaiting', () => {
    const s = scan({ expected: BEFORE, fs: look(TESTER_SET) });
    assert.equal(s.states['compat-fixtures'], 'present');
    assert.equal(readExpectations(BEFORE).find((r) => r.piece === 'compat-fixtures').state, 'awaiting');
  });

  it('reads PRESENT for journeys while that row still says awaiting', () => {
    const s = scan({ expected: BEFORE, fs: look(TESTER_SET) });
    assert.equal(s.states.journeys, 'present');
    assert.equal(readExpectations(BEFORE).find((r) => r.piece === 'journeys').state, 'awaiting');
  });

  it('and the gate refuses the commit on arrival, naming all three rows', () => {
    const s = scan({ expected: BEFORE, fs: look(TESTER_SET) });
    const jobs = { detect: { result: 'success' } };
    for (const r of readExpectations(BEFORE)) for (const j of r.jobs) jobs[j] = { result: 'skipped' };
    const v = gate({ expected: BEFORE, flags: s.flags, reasons: s.reasons, states: s.states, jobs, today: '2026-12-22' });
    assert.equal(v.ok, false);
    const text = v.problems.join('\n');
    assert.match(text, /compat-nested-fixtures is PARTIALLY present/);
    assert.match(text, /compat-fixtures is present in the checkout but its row says awaiting/);
    assert.match(text, /journeys is present in the checkout but its row says awaiting/);
  });
});

describe("the tester's set, against the rows this commit lands", () => {
  const row = (p) => readExpectations(COMMITTED).find((r) => r.piece === p);

  it('every one of the three reads present', () => {
    const s = scan({ expected: COMMITTED, fs: look(TESTER_SET) });
    for (const p of THREE) assert.equal(s.states[p], 'present', `${p}: ${s.reasons[p]}`);
  });

  // Two of the three were once HELD awaiting while their content was on the branch. A held row
  // does not require its job, so the hold is over: what the tree holds is landed and required.
  it('all three read landed, with no expiry left to extend', () => {
    for (const p of THREE) {
      assert.equal(row(p).state, 'landed', p);
      assert.equal(row(p).expiry, null, p);
    }
  });

  it('no committed row waits, so no job can be skipped behind a green gate', () => {
    for (const r of readExpectations(COMMITTED)) assert.equal(r.state, 'landed', r.piece);
    const s = scan({ expected: COMMITTED, fs: look(TESTER_SET) });
    const jobs = { detect: { result: 'success' } };
    for (const r of readExpectations(COMMITTED)) {
      for (const j of r.jobs) jobs[j] = { result: s.states[r.piece] === 'present' ? 'success' : 'skipped' };
    }
    const v = gate({ expected: COMMITTED, flags: s.flags, reasons: s.reasons, states: s.states, jobs, today: '2026-12-22' });
    assert.equal(v.ok, false);
    const text = v.problems.join('\n');
    for (const p of ['entry-rehomed', 'engine-manifest', 'v6-acceptance', 'workbench-suites', 'archived-readers']) {
      assert.match(text, new RegExp(`${p} is landed but is not present in the checkout`));
    }
    for (const p of THREE) assert.equal(text.includes(`${p} is landed but`), false, p);
  });

  it('and still refuses if one of those jobs is skipped now that its row is landed', () => {
    const s = scan({ expected: COMMITTED, fs: look(TESTER_SET) });
    const jobs = { detect: { result: 'success' } };
    for (const r of readExpectations(COMMITTED)) {
      for (const j of r.jobs) jobs[j] = { result: s.states[r.piece] === 'present' ? 'success' : 'skipped' };
    }
    jobs.journeys = { result: 'skipped' };
    const v = gate({ expected: COMMITTED, flags: s.flags, reasons: s.reasons, states: s.states, jobs, today: '2026-12-22' });
    assert.equal(v.ok, false);
    assert.match(v.problems.join('\n'), /journeys/);
  });

  // The nested row changed in two ways, and neither is a threshold bent to fit the set.
  it("the nested marker is now INSIDE its own dir, so the two cannot arrive apart", () => {
    assert.ok(row('compat-nested-fixtures').marker.startsWith(`${row('compat-nested-fixtures').dir}/`));
  });

  it('it is the file the nested HTTP suite opens, not one only the top-level suites read', () => {
    const suite = readFileSync(new URL('../../runtime/compat/http/handler.test.mjs', import.meta.url), 'utf8');
    assert.ok(suite.includes("path.join(FIXTURE, 'apps/server/main.mjs')"));
    assert.equal(row('compat-nested-fixtures').marker, 'runtime/compat/fixtures/http-source/apps/server/main.mjs');
  });

  it('its floor is the whole directory that suite copies, which is eight files', () => {
    assert.equal(row('compat-nested-fixtures').minFiles, 8);
  });

  it('and a dir holding only seven of those eight is still partial, not present', () => {
    const short = Object.assign({}, TESTER_SET, { 'runtime/compat/fixtures/http-source/apps/server': { files: 7 } });
    const s = scan({ expected: COMMITTED, fs: look(short) });
    assert.equal(s.states['compat-nested-fixtures'], 'partial');
  });

  it('no row is partial on the set as staged', () => {
    const s = scan({ expected: COMMITTED, fs: look(TESTER_SET) });
    const bad = Object.entries(s.states).filter(([, v]) => v === 'partial');
    assert.deepEqual(bad, []);
  });
});

// THE REVIEW OF THE PREVIOUS REVISION, NOTE: an `unmeasured` entry was added to the set of
// jobs the register has spoken about, so a DIFFERENT red leg of the same job — one nobody has
// accounted for — lost its red-and-UNKNOWN line. Only a `red` entry is cover. An `unmeasured`
// one says the opposite: nobody knows what this job's legs did.
describe('an unmeasured entry is not cover for a red nobody has accounted for', () => {
  const LEGS = ['job\tdimension\tvalues', 'ct-rust\tos\tubuntu-latest,macos-latest'].join('\n');
  const EXPECTED = 'piece\tmarker\tmin_bytes\tdir\tmin_files\tjobs\tstate\texpiry\towner\tnote';
  const ask = (register) => gate({ expected: EXPECTED, flags: {}, states: {},
    jobs: { 'ct-rust': { result: 'failure' } }, today: '2026-12-22', knownRed: register, legs: LEGS });

  it('a job whose only entry is unmeasured is still reported as red and UNKNOWN', () => {
    const only = ['job\tleg\towner\texpiry\treason\tstate',
      'ct-rust\tubuntu-latest\tthis revision\t2027-01-31\tcancelled mid-binary\tunmeasured'].join('\n');
    const text = ask(only).problems.join('\n');
    assert.match(text, /NOT YET MEASURED TO THE END/);
    assert.match(text, /red and UNKNOWN: ct-rust/);
  });

  it('while a red entry for the same job still covers it, as before', () => {
    const red = ['job\tleg\towner\texpiry\treason\tstate',
      'ct-rust\tubuntu-latest\tthe owner\t2027-01-31\tknown\tred'].join('\n');
    const text = ask(red).problems.join('\n');
    assert.match(text, /is red and KNOWN/);
    assert.equal(/red and UNKNOWN/.test(text), false);
  });

  it('and a job with both kinds of entry is covered by the red one', () => {
    const both = ['job\tleg\towner\texpiry\treason\tstate',
      'ct-rust\tubuntu-latest\tthis revision\t2027-01-31\tcancelled mid-binary\tunmeasured',
      'ct-rust\tmacos-latest\tthe owner\t2027-01-31\tknown\tred'].join('\n');
    const text = ask(both).problems.join('\n');
    assert.match(text, /NOT YET MEASURED TO THE END/);
    assert.match(text, /is red and KNOWN/);
    assert.equal(/red and UNKNOWN/.test(text), false);
  });
});

// THE REGISTER CARRIES NO ENTRY. An entry names a red leg; it never excused one. The ones it
// held described runs that later runs overtook, and a register that is wrong about a red leg is
// worse than none. With it empty every red leg is refused as unaccounted, and the Windows leg
// that used to have an entry stays in the matrix.
describe('the committed register accepts no red leg', () => {
  const register = readFileSync(new URL('./known-red.tsv', import.meta.url), 'utf8');
  const legs = readFileSync(new URL('./expected-legs.tsv', import.meta.url), 'utf8');

  it('holds its header and nothing else', () => {
    const lines = register.split('\n').filter((l) => l.trim() && !l.startsWith('#'));
    assert.deepEqual(lines, ['job\tleg\towner\texpiry\treason\tstate']);
  });

  it('so a red rust job is refused as UNKNOWN, with every leg it could be', () => {
    assert.match(legs, /^rust\tos\t[^\n]*windows-latest/m);
    const v = gate({ expected: 'piece\tmarker\tmin_bytes\tdir\tmin_files\tjobs\tstate\texpiry\towner\tnote',
      flags: {}, states: {}, jobs: { rust: { result: 'failure' } }, today: '2026-12-22', knownRed: register, legs });
    assert.equal(v.ok, false);
    assert.match(v.problems.join('\n'), /red and UNKNOWN: rust \/ one of [^\n]*windows-latest/);
  });
});

// MEASURED ON THE FIRST HOSTED RUN OF THE CT BUNDLES. Three refusals read
// "red and UNKNOWN: <job> / leg not declared in expected-legs.tsv" — compat-all, compat-nested
// and journeys are CT bundles, and the leg list was CI-only, so no entry could cover them and
// no leg of theirs was pinned. A job nothing pins cannot be covered, and a red nobody has
// accounted for is exactly what that message is for; the fix is the declarations, not silence.
describe('the CT bundles are declared, and none of their reds is excused', () => {
  const legs = readFileSync(new URL('./expected-legs.tsv', import.meta.url), 'utf8');
  const register = readFileSync(new URL('./known-red.tsv', import.meta.url), 'utf8');
  const rowsOf = (text) => text.split('\n').filter((l) => l.trim() && !l.startsWith('#') && !l.startsWith('job\t')).map((l) => l.split('\t'));

  it('every CT bundle that has a matrix declares its legs, with the workflow named', () => {
    const want = { 'compat-all': 'ubuntu-latest,macos-latest,windows-latest',
      'compat-nested': 'ubuntu-latest,macos-latest,windows-latest',
      journeys: 'ubuntu-latest' };
    for (const [job, values] of Object.entries(want)) {
      const row = rowsOf(legs).find((c) => c[0] === job && c[3] === 'ct.yml');
      assert.ok(row, `${job} is not declared for ct.yml`);
      assert.equal(row[2], values, job);
    }
  });

  it('and the CI leg rows still say which workflow they are about', () => {
    for (const c of rowsOf(legs)) assert.match(c[3] || '', /^c[it]\.yml$/, c.join(' '));
  });

  it('a red CT bundle is refused as unaccounted, naming the legs it declares', () => {
    for (const job of ['compat-all', 'compat-nested', 'journeys']) {
      const v = gate({ expected: 'piece\tmarker\tmin_bytes\tdir\tmin_files\tjobs\tstate\texpiry\towner\tnote',
        flags: {}, states: {}, jobs: { [job]: { result: 'failure' } }, today: '2026-12-22', knownRed: register, legs });
      assert.equal(v.ok, false, job);
      assert.match(v.problems.join('\n'), new RegExp(`red and UNKNOWN: ${job} / one of `));
    }
  });

  it('any entry the register ever carries has an owner, an expiry and a reason', () => {
    for (const row of rowsOf(register)) {
      assert.ok(row[2] && row[2] !== '-', `${row[0]} has no owner`);
      assert.match(row[3], /^\d{4}-\d{2}-\d{2}$/, `${row[0]} has no expiry date`);
      assert.ok(row[4] && row[4].length > 20, `${row[0]} has no stated reason`);
    }
  });

  it('their legs are legs those jobs really declare', () => {
    const declared = parseLegSets(legs);
    for (const c of rowsOf(register)) {
      assert.ok(declared[c[0]], `${c[0]} is in the register and pinned nowhere`);
      assert.ok(declared[c[0]].includes(c[1]), `${c[0]} leg ${c[1]} is not declared`);
    }
  });

  it('a bundle that ran zero cases still fails: nothing is excused by not running', () => {
    const v = gate({ expected: 'piece\tmarker\tmin_bytes\tdir\tmin_files\tjobs\tstate\texpiry\towner\tnote',
      flags: {}, states: {}, jobs: { 'compat-all': { result: 'failure' } },
      today: '2026-12-22', knownRed: register, legs });
    assert.equal(v.ok, false);
    assert.match(v.problems.join('\n'), /compat-all/);
  });
});

// NEITHER GATE COULD PASS. A row names every job its flag gates, in both workflows, and a gate
// holds the results of its own jobs only. So CI refused for CT's compat-all and CT refused for
// CI's compat, each with "(nothing)", whatever had run. The gate now takes the workflow as an
// argument; cross-workflow.test.mjs holds that rule. These cases hold the two gate steps to it:
// they run the step's own script, then ask both halves of the verdict, the rows and the jobs
// required by name.
describe('each gate answers for its own jobs, and for all of them', () => {
  const REGISTER = readFileSync(new URL('./known-red.tsv', import.meta.url), 'utf8');
  const LEGS = readFileSync(new URL('./expected-legs.tsv', import.meta.url), 'utf8');
  const ROWS = readExpectations(COMMITTED);
  const WORKFLOWS = Object.fromEntries(['ci.yml', 'ct.yml']
    .map((file) => [file, readFileSync(new URL(`../workflows/${file}`, import.meta.url), 'utf8')]));
  // The tree with every piece in it, at exactly the committed floors.
  const WHOLE = {};
  for (const r of ROWS) {
    WHOLE[r.marker] = { bytes: r.minBytes };
    if (r.dir) WHOLE[r.dir] = { files: Math.max(r.minFiles, WHOLE[r.dir]?.files ?? 0) };
  }
  const without = (key, all) => Object.fromEntries(Object.entries(all).filter(([k]) => k !== key));

  for (const [file, text] of Object.entries(WORKFLOWS)) {
    const jobs = readJobs(text);
    const steps = jobs.find((j) => j.name === 'gate').steps;
    const lines = steps.flatMap((s) => s.run.split('\n'));
    const inline = /node -e '\n([\s\S]*?)\n'\n/.exec(steps.find((s) => /node -e '/.test(s.run)).run)[1];
    const required = /content-gate\.mjs required "\$RUNNER_TEMP\/needs\.json" (.+)/
      .exec(lines.join('\n'))[1].trim().split(' ');
    const block = text.slice(text.indexOf('\n  gate:'));
    const needs = /\n    needs:\s*(\[[^\]]*\]|(?:\n {6}- \S+)+)/.exec(block)[1].match(/[a-z][a-z0-9-]*/g);

    const ask = (results, { expected = COMMITTED, tree: at = WHOLE } = {}) => {
      const dir = fsmod.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'gate-step-'));
      const raw = Object.fromEntries(Object.entries(results).map(([job, result]) => [job, { result, outputs: {} }]));
      fsmod.writeFileSync(nodePath.join(dir, 'needs.json'), JSON.stringify(raw));
      const step = spawnSync(process.execPath, ['-e', inline],
        { cwd: dir, env: { ...process.env, RUNNER_TEMP: dir }, encoding: 'utf8' });
      assert.equal(step.status, 0, step.stderr);
      const answered = JSON.parse(fsmod.readFileSync(nodePath.join(dir, 'jobs.json'), 'utf8'));
      fsmod.rmSync(dir, { recursive: true, force: true });
      const s = scan({ expected, fs: look(at) });
      const rows = gate({ expected, flags: s.flags, reasons: s.reasons, states: s.states, jobs: answered,
        today: '2026-12-30', knownRed: REGISTER, legs: LEGS, workflow: file, workflows: WORKFLOWS });
      const named = requiredJobs({ jobs: raw, unconditional: required });
      return { ok: rows.ok && named.ok, problems: [...rows.problems, ...named.problems] };
    };
    const refused = (verdict, name, what) => {
      assert.equal(verdict.ok, false, what);
      assert.match(verdict.problems.join('\n'), new RegExp(`(^|[^\\w-])${name}([^\\w-]|$)`, 'm'), what);
    };
    const all = (result) => Object.fromEntries(needs.map((job) => [job, result]));

    it(`${file}: the gate waits for every other job of the file`, () => {
      assert.deepEqual([...needs].sort(), jobs.map((j) => j.name).filter((n) => n !== 'gate').sort());
    });

    it(`${file}: the verdict is read from the committed table, for this workflow by name`, () => {
      assert.deepEqual(lines.filter((l) => /content-gate\.mjs gate /.test(l)),
        [`node .github/ci/content-gate.mjs gate .github/ci/expected-content.tsv "$RUNNER_TEMP/jobs.json" . ${file.slice(0, 2)}`]);
      // A second table made during the run could say anything.
      assert.equal(/expected-content\.(?!tsv\b)/.test(text), false);
      assert.equal(steps.some((s) => s.if !== undefined || s['continue-on-error'] !== undefined), false);
    });

    it(`${file}: it passes when every job succeeded and every piece is there`, () => {
      const v = ask(all('success'));
      assert.equal(v.ok, true, v.problems.join('\n'));
    });

    it(`${file}: it refuses when any one job failed, was skipped or was cancelled, and names it`, () => {
      for (const job of needs) {
        for (const result of ['failure', 'skipped', 'cancelled']) {
          refused(ask({ ...all('success'), [job]: result }), job, `${job} ${result}`);
        }
      }
    });

    it(`${file}: it refuses when any one job left no conclusion, and names it`, () => {
      for (const job of needs) refused(ask(without(job, all('success'))), job, job);
    });

    it(`${file}: it refuses when any one piece is not in the tree, although every job succeeded`, () => {
      for (const r of ROWS) refused(ask(all('success'), { tree: without(r.marker, WHOLE) }), r.piece, r.piece);
    });

    it(`${file}: it refuses a piece that is there while its row is held back`, () => {
      for (const { piece } of ROWS) {
        const held = COMMITTED.replace(...awaitingUntil(piece, '2099-12-31'));
        assert.notEqual(held, COMMITTED, piece);
        refused(ask(all('success'), { expected: held }), piece, piece);
      }
    });

    it(`${file}: it compares the declared legs, and a leg taken out of a matrix is refused`, () => {
      assert.ok(lines.includes(`node .github/ci/content-gate.mjs legs .github/ci/expected-legs.tsv .github/workflows/${file}`));
      const short = text.replace(', windows-latest]', ']');
      assert.notEqual(short, text);
      assert.deepEqual(checkLegs({ workflow: text, expected: LEGS, which: file }), []);
      assert.match(checkLegs({ workflow: short, expected: LEGS, which: file }).join('\n'), /windows-latest/);
    });
  }
});
