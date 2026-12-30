// .github/ci/workflow-order.test.mjs — the ORDER of the steps inside a job, and the claims the
// comments make about other jobs. Both are things a reader cannot check by eye and a hosted run
// used to find only by failing.
//
// MEASURED ON THE FIRST HOSTED LINUX RUN OF THE rust JOB. tests/capture_store_op.rs case 12
// failed with its own message — "build the release engine first: .../runtime/target/release/
// aigentry-runtime" — because the job ran `cargo test` at step 8 and built the release engine
// at step 12. The measured recipe every local gate run uses builds the engine BEFORE the tests.
// Nothing in the set could see the order, so the order is pinned here.
//
// AND THE REVIEW OF REVISION 5j, its one FIX: a comment claiming two jobs carry the same
// environment recipe was only ever checked by a script outside the set that no hosted leg runs.
// The check is a case here now, where the detect glob picks it up with the rest.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJobs, buildsEngine, runsTests, sameRecipeClaims, setsTempRoot, needsEngine } from './workflow-read.mjs';
import { readExpectations } from './content-gate.mjs';
import { verdict } from './tap-verdict.mjs';
import { ALL_CASES, CASES, EVIDENCE, judge, listed } from '../../runtime/compat/evidence.mjs';

const read = (f) => readFileSync(new URL(`../workflows/${f}`, import.meta.url), 'utf8');
const CI = read('ci.yml');
const CT = read('ct.yml');
const BOTH = [['ci.yml', CI], ['ct.yml', CT]];
const RELEASE = read('release.yml');
const ALL_THREE = [...BOTH, ['release.yml', RELEASE]];

// NO PROGRAM THIS FILE STARTS MAY OUTLIVE ITS LIMIT. A made-up case that never settled kept the
// whole step asleep: Node 26 holds such a process open until every case has settled. Reaching the
// limit is an error and never a verdict.
const LIMIT = 60_000;
const start = (command, args, options) => {
  const got = spawnSync(command, args, { encoding: 'utf8', timeout: LIMIT, killSignal: 'SIGKILL', ...options });
  if (got.error) throw got.error;
  return got;
};
// The signal ends the program that was started, not a suite below it. So every made-up suite opens
// with a line that ends it a little later, whatever keeps it open. It never holds one open itself.
const endsAfter = (ms) => `setTimeout(() => process.exit(1), ${ms}).unref();\n`;
const ENDS = endsAfter(LIMIT + 5_000);

describe('no program that this file starts outlives its limit', () => {
  it('one that does not end is stopped, and that is an error', () => {
    assert.throws(() => start(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { timeout: 500 }), { code: 'ETIMEDOUT' });
  });

  it('a suite that something holds open ends by itself', () => {
    const got = start(process.execPath, ['-e', `${endsAfter(100)}console.log('open');\nsetInterval(() => {}, 1000);`]);
    assert.deepEqual([got.status, got.stdout], [1, 'open\n'], got.stderr);
  });

  it('there is one place that starts programs, and a made-up case that never settles has its own limit', () => {
    const lines = readFileSync(new URL(import.meta.url), 'utf8').split('\n');
    assert.equal(lines.filter((line) => /\bspawnSync\(/.test(line)).length, 1);
    const pending = lines.filter((line) => /new Promise\(\(\) => \{\}\)/.test(line));
    assert.equal(pending.length, 1);
    for (const line of pending) assert.match(line, /\{ timeout: \d{1,4} \}/);
  });
});

describe('the parser reads the workflow as jobs and ordered steps', () => {
  it('finds the jobs ci.yml declares, in file order', () => {
    const names = readJobs(CI).map((j) => j.name);
    assert.ok(names.includes('rust'), names.join(', '));
    assert.ok(names.includes('node-v6'));
    assert.ok(names.includes('gate'));
  });

  it('reads a job env block as keys', () => {
    const node = readJobs(CI).find((j) => j.name === 'node-v6');
    assert.deepEqual(Object.keys(node.env), ['AIGENTRY_SAFE_SCRATCH', 'AIGENTRY_RUNTIME_BIN',
      'AIGENTRY_ADAPTER_DIR', 'AIGENTRY_HUB_DIR', 'AIGENTRY_HUB_FIXTURE', 'AIGENTRY_BASE_TREE',
      'J9_BASE_TREE', 'AIGENTRY_TEST_FIXTURES']);
  });

  it('every job that runs the acceptance suites carries one recipe, key for key and value for value', () => {
    const acceptance = readJobs(CT).find((j) => j.name === 'acceptance').env;
    for (const [text, name] of [[CT, 'flake'], [CI, 'node-v6'], [CI, 'product-entry']]) {
      assert.deepEqual(readJobs(text).find((j) => j.name === name).env, acceptance, name);
    }
  });

  // Two suites stop at import without the hub, and a base comparison against the workspace is a
  // comparison of the tree with itself. The case above carries both answers to the other jobs.
  it('the recipe names the frozen hub, and a base tree that is not this tree', () => {
    const { env } = readJobs(CT).find((j) => j.name === 'acceptance');
    const here = '${{ github.workspace }}';
    for (const name of ['AIGENTRY_HUB_DIR', 'AIGENTRY_HUB_FIXTURE']) {
      assert.equal(env[name], `${here}/runtime/compat/fixtures/hub`, name);
    }
    for (const name of ['AIGENTRY_BASE_TREE', 'J9_BASE_TREE']) {
      assert.equal(env[name], `${here}/runtime/acceptance/fixtures/base-tree`, name);
    }
  });

  // The base side is committed. A job that took it from history would compare what it checked out.
  it('no job that carries the recipe makes a tree from git, and each checks out this one only', () => {
    for (const [text, name] of [[CT, 'acceptance'], [CT, 'flake'], [CI, 'node-v6'], [CI, 'product-entry']]) {
      const { steps } = readJobs(text).find((j) => j.name === name);
      assert.equal(steps.filter((s) => /^actions\/checkout@/.test(s.uses)).length, 1, name);
      assert.deepEqual(steps.filter((s) => /\bgit (archive|checkout|clone|fetch|show|worktree)\b/.test(s.run)), [], name);
    }
  });

  // By pattern, so a new suite runs without an edit here. A suite that is gone takes its cases with
  // it and leaves no trace, so the ones of the adapter are named.
  it('both acceptance jobs run every suite of runtime/acceptance and runtime/adapter', () => {
    for (const [text, name] of [[CT, 'acceptance'], [CI, 'node-v6']]) {
      const run = readJobs(text).find((j) => j.name === name).steps.map((s) => s.run).join('\n');
      assert.ok(run.includes('=(runtime/acceptance/*.test.mjs runtime/adapter/*.test.mjs)'), name);
    }
    for (const suite of ['client', 'engine', 'package-root', 'packaged-engine', 'runtime']) {
      assert.ok(existsSync(new URL(`../../runtime/adapter/${suite}.test.mjs`, import.meta.url)), suite);
    }
  });

  it('detect runs the cases of the scripts in both directories, and of the staging tools', () => {
    const run = readJobs(CI).find((j) => j.name === 'detect').steps.map((s) => s.run).join('\n');
    assert.ok(run.includes('suites=(.github/ci/*.test.mjs .github/ct/*.test.mjs .github/fixtures/*/*.test.mjs)'));
    // A pattern matches what is there. The one suite this was widened for is named.
    assert.ok(existsSync(new URL('../fixtures/readers/stage.test.mjs', import.meta.url)));
  });

  it('reads the steps of a job in order, with their run text', () => {
    const rust = readJobs(CI).find((j) => j.name === 'rust');
    assert.ok(rust.steps.length > 5, `${rust.steps.length} steps`);
    assert.ok(rust.steps.some((s) => /cargo test --locked/.test(s.run)));
    assert.ok(rust.steps.some((s) => /cargo build --release/.test(s.run)));
  });
});

describe('the release engine is built BEFORE anything that needs it', () => {
  for (const [file, text] of BOTH) {
    for (const job of readJobs(text)) {
      if (!buildsEngine(job)) continue;
      it(`${file}: ${job.name} builds the engine before its first test step`, () => {
        const build = job.steps.findIndex((s) => buildsEngine({ steps: [s] }));
        const test = job.steps.findIndex((s) => runsTests(s));
        assert.notEqual(build, -1);
        if (test === -1) return;
        assert.ok(build < test,
          `${job.name} runs "${job.steps[test].name}" at step ${test + 1} but builds the engine at step ${build + 1}: a test that needs the engine fails with "build the release engine first"`);
      });
    }
  }

  // THE REVIEW OF REVISION 5k, NOTE. The predicate used to be "the job sets
  // AIGENTRY_RUNTIME_BIN, or is called rust" — and node-v6, which runs the suites that resolve
  // the engine, sets no such variable and is not called rust, so the one job the first hosted
  // run's defect class most threatens was outside the rule by name. The predicate now asks
  // what the job DOES: it runs cargo test, or it names the engine path in a step, or it
  // declares the variable. Which jobs that selects is asserted below, so the rule cannot
  // quietly narrow to nothing again.
  it('every job that needs the engine builds it at all', () => {
    for (const [file, text] of BOTH) {
      for (const job of readJobs(text)) {
        if (!needsEngine(job)) continue;
        assert.ok(buildsEngine(job), `${file}: ${job.name} needs the engine and never builds it`);
      }
    }
  });

  it('and the predicate selects node-v6 even with its engine variable taken away', () => {
    const node = readJobs(CI).find((j) => j.name === 'node-v6');
    // Asked of the job WITHOUT its environment and WITHOUT its build steps, so the answer comes
    // from what the job reads, not from the variable or the build the rule is there to require.
    const stripped = { name: node.name, env: {}, steps: node.steps.filter((s) => !buildsEngine({ steps: [s] })) };
    assert.equal(buildsEngine(stripped), false);
    assert.equal(needsEngine(stripped), true, 'the job that reads the engine is outside the rule');
  });

  it('it selects every job the order cases cover, and not the ones that need nothing', () => {
    const selected = BOTH.flatMap(([f, t]) => readJobs(t).filter(needsEngine).map((j) => `${f}:${j.name}`));
    assert.ok(selected.length >= 8, selected.join(', '));
    assert.equal(selected.includes('ci.yml:detect'), false, 'detect needs no engine');
    assert.equal(selected.includes('ci.yml:gate'), false, 'gate needs no engine');
  });
});

// ONE SUITE ASKS WHICH BUILD IT TESTS. context.test.mjs compares the engine with a digest that the
// job has to state, and fails without one. ct.yml stated it and ci.yml did not, so both legs of
// node-v6 were red. The suites are found by the name of the variable and the jobs by the files they
// run, so a new suite or a new job is held to it as well.
describe('a job that runs a suite with a pinned engine states the digest of its own build first', () => {
  const PIN = 'AIGENTRY_RUNTIME_SHA256';
  const ENGINE = 'runtime/target/release/aigentry-runtime';
  const STATES = `echo "${PIN}=$(shasum -a 256 ${ENGINE} | cut -d' ' -f1)" >> "$GITHUB_ENV"`;
  const LIST = '.github/ci/product-entry.txt';
  const LISTED = readFileSync(new URL('./product-entry.txt', import.meta.url), 'utf8').split('\n');
  const ASKING = ['runtime/acceptance', 'runtime/adapter'].flatMap((dir) => readdirSync(new URL(`../../${dir}/`, import.meta.url))
    .filter((f) => f.endsWith('.test.mjs')).map((f) => `${dir}/${f}`))
    .filter((f) => readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8').includes(PIN));
  // By its own name, by the pattern of its folder, or from the list, which a pattern may leave out.
  const asks = ({ run }) => ASKING.some((f) => run.includes(f)
    || (run.includes(`${dirname(f)}/*.test.mjs`) && !(LISTED.includes(f) && run.includes(LIST)))
    || (LISTED.includes(f) && run.includes(`< ${LIST}`)));
  const ASKED = ALL_THREE.flatMap(([file, text]) => readJobs(text).filter((job) => job.steps.some(asks)).map((job) => [`${file} ${job.name}`, job]));

  const faults = (job) => {
    const found = [];
    const before = job.steps.slice(0, job.steps.findIndex(asks));
    const at = before.findIndex((s) => s.run.split('\n').includes(STATES));
    if (at === -1) found.push('no step before the suites states it');
    else {
      if (!before.slice(0, at).some((s) => buildsEngine(s))) found.push('the engine is not built before it');
      if (before.slice(at).some((s) => buildsEngine(s))) found.push('the engine is built again after it');
      for (const key of ['if', 'continue-on-error', 'shell', 'working-directory']) if (before[at][key] !== undefined) found.push(`its step has ${key}`);
    }
    const lines = job.steps.flatMap((s) => s.run.split('\n')).filter((line) => line.includes(PIN));
    if (lines.some((line) => line !== STATES)) found.push('another line sets it');
    if (PIN in job.env || PIN in job.inherited || job.steps.some((s) => (s.env ?? '').includes(PIN))) found.push('an env block sets it');
    return found;
  };

  it('these are the jobs', () => {
    assert.ok(ASKING.includes('runtime/acceptance/context.test.mjs'), ASKING.join(', '));
    assert.deepEqual(ASKED.map(([at]) => at), ['ci.yml node-v6', 'ct.yml acceptance']);
  });

  for (const [at, job] of ASKED) {
    it(`${at}: after its build and before the suites, and nowhere else`, () => {
      assert.deepEqual(faults(job), []);
    });

    it(`${at}: without it, too late, too early, under a condition or with a made-up value it is refused`, () => {
      const after = (change) => {
        const copy = structuredClone(job);
        change(copy.steps, copy.steps.findIndex((s) => s.run.includes(STATES)), copy);
        return faults(copy).join(', ');
      };
      const made = `echo "${PIN}=${'0'.repeat(64)}" >> "$GITHUB_ENV"`;
      assert.match(after((steps, i) => steps.splice(i, 1)), /no step before the suites/);
      assert.match(after((steps, i) => steps.push(...steps.splice(i, 1))), /no step before the suites/);
      assert.match(after((steps, i) => steps.unshift(...steps.splice(i, 1))), /not built before it/);
      assert.match(after((steps, i) => steps.splice(i + 1, 0, steps.find((s) => buildsEngine(s)))), /built again after it/);
      assert.match(after((steps, i) => { steps[i].if = "matrix.node == '22'"; }), /its step has if/);
      assert.match(after((steps, i) => { steps[i].run = steps[i].run.replace(STATES, () => made); }), /no step before the suites.*another line sets it/);
      assert.match(after((steps, i) => { steps[i].run += `${made}\n`; }), /another line sets it/);
      assert.match(after((steps, i, copy) => { copy.env[PIN] = '0'.repeat(64); }), /an env block sets it/);
    });

    it(`${at}: the step writes the digest of the engine that is there, and nothing without one`, () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'engine-pin-')));
      mkdirSync(dirname(join(root, ENGINE)), { recursive: true });
      writeFileSync(join(root, 'step.sh'), job.steps.find((s) => s.run.includes(STATES)).run);
      const told = join(root, 'env');
      const step = () => start('bash', ['--noprofile', '--norc', '-eo', 'pipefail', join(root, 'step.sh')],
        { cwd: root, env: { ...process.env, AIGENTRY_RUNTIME_BIN: join(root, ENGINE), GITHUB_ENV: told } });
      assert.notEqual(step().status, 0);
      assert.equal(existsSync(told), false);
      for (const bytes of ['one build', 'another build']) {
        writeFileSync(join(root, ENGINE), bytes, { mode: 0o755 });
        rmSync(told, { force: true });
        const got = step();
        assert.equal(got.status, 0, got.stderr);
        assert.equal(readFileSync(told, 'utf8'), `${PIN}=${createHash('sha256').update(bytes).digest('hex')}\n`);
      }
      rmSync(root, { recursive: true, force: true });
    });
  }
});

describe('a comment that claims another job\'s recipe must be telling the truth', () => {
  it('every "same recipe as <job>" claim names a real job with the same env keys', () => {
    const env = {};
    for (const [, text] of BOTH) for (const job of readJobs(text)) env[job.name] = Object.keys(job.env).sort();
    const bad = [];
    for (const [file, text] of BOTH) {
      for (const claim of sameRecipeClaims(text)) {
        if (!env[claim.other]) {
          bad.push(`${file}: ${claim.job} claims the recipe of ${claim.other}, which is no job`);
        } else if (String(env[claim.job]) !== String(env[claim.other])) {
          bad.push(`${file}: ${claim.job} says it carries the same recipe as ${claim.other}, but ${claim.job} sets ${env[claim.job].join(', ') || 'nothing'} and ${claim.other} sets ${env[claim.other].join(', ') || 'nothing'}`);
        }
      }
    }
    assert.deepEqual(bad, []);
  });

  it('and the claim reader finds a planted false claim', () => {
    const planted = CT.replace(/^  acceptance:$/m, '  acceptance:\n    # carries the same recipe as the `node-v6` job\n');
    assert.notEqual(planted, CT);
    const claims = sameRecipeClaims(planted).filter((c) => c.job === 'acceptance' && c.other === 'node-v6');
    assert.equal(claims.length, 1, 'the reader cannot see a claim it is meant to catch');
  });
});

// A HUNG TEST MUST COST MINUTES, NOT THE JOB. The first hosted Linux run sat for 24 minutes on
// one test that never returned and was killed only by a newer push, so the gate step and the
// evidence it writes never happened. These cases pin the bound and the two steps that must
// survive it.
describe('a test step that never returns still reaches the gate', () => {
  const rust = readJobs(CI).find((j) => j.name === 'rust');
  const test = rust.steps.find((s) => /cargo test --locked/.test(s.run));
  const after = rust.steps.slice(rust.steps.indexOf(test) + 1);
  const gateStep = after.find((s) => /rust-report\.mjs/.test(s.run));

  it('the test step is bounded', () => {
    assert.ok(Number(test['timeout-minutes']) > 0, 'the test step has no timeout-minutes');
  });

  it('and the bound is well under the job budget, so the step dies first', () => {
    assert.ok(Number(test['timeout-minutes']) < Number(rust['timeout-minutes']) - 10,
      `step ${test['timeout-minutes']} vs job ${rust['timeout-minutes']}`);
  });

  it('the step that names which binary ran is reached anyway', () => {
    assert.match(gateStep.if || '', /always\(\)/);
  });

  it('and it is reached only when the tests actually ran, not after a compile failure', () => {
    assert.match(gateStep.if || '', /steps\.cargo_test\.conclusion != 'skipped'/);
  });

  it('the evidence upload still takes both files whatever killed the job', () => {
    const upload = rust.steps.find((s) => /upload-artifact/.test(s.uses) && /rust-evidence/.test(s.with || ''));
    assert.match(upload.if || '', /always\(\)/);
  });

  // The cheap way to make that walk finish is to hand the step an empty TMPDIR. It would make
  // the job green and hide the defect itself, so it must not appear.
  // THE REVIEW OF REVISION 5k, its one FIX. The case below read each step's `run` and nothing
  // else, so the cheapest way to hide the defect — one line in the JOB's `env:` block, which
  // every step inherits — was invisible to it. It now asks one function about the whole job,
  // and three planted cases prove the function can see each place the variable can be set.
  it('nothing hands the test step a private temp root, which would hide the defect', () => {
    const found = setsTempRoot(rust);
    assert.deepEqual(found, [], found.join('; '));
  });

  it('a temp root planted in the JOB env block is caught (the review FIX)', () => {
    const planted = JSON.parse(JSON.stringify(rust));
    planted.env.TMPDIR = '${{ runner.temp }}/private';
    assert.match(setsTempRoot(planted).join('; '), /TMPDIR/);
  });

  it('one planted in a STEP env block is caught too', () => {
    const planted = JSON.parse(JSON.stringify(rust));
    planted.steps[0].env = 'TMPDIR: /tmp/empty\n';
    assert.match(setsTempRoot(planted).join('; '), /TMPDIR/);
  });

  it('and one exported inside a run line is still caught', () => {
    const planted = JSON.parse(JSON.stringify(rust));
    planted.steps[0].run += 'export TMPDIR="$RUNNER_TEMP/empty"\n';
    assert.match(setsTempRoot(planted).join('; '), /TMPDIR/);
  });

  it('the other temp variables the runner reads are covered, not only TMPDIR', () => {
    const planted = JSON.parse(JSON.stringify(rust));
    planted.env.TEMP = 'C:\\t';
    assert.match(setsTempRoot(planted).join('; '), /TEMP/);
  });
});

// A GREEN CASE THAT CHECKS NOTHING IS WORSE THAN NO CASE. These two ask the reader to prove it
// is still reading the file: the count of jobs it finds building the engine, and a planted
// reversal it must catch.
describe('the order cases are not vacuous', () => {
  it('the reader finds every job that builds the engine, in both files', () => {
    const building = BOTH.flatMap(([f, t]) => readJobs(t).filter(buildsEngine).map((j) => `${f}:${j.name}`));
    assert.ok(building.length >= 8, building.join(', '));
  });

  // THE REVIEW OF REVISION 5k, NOTE: the reversal was planted on `rust` alone, so the other
  // eight assertions rested on a detector demonstrated once. It is now planted on EVERY job
  // the order rule covers, in both files, and each one must be caught.
  for (const [file, text] of BOTH) {
    for (const job of readJobs(text)) {
      if (!buildsEngine(job) || !job.steps.some(runsTests)) continue;
      it(`${file}: a reversal planted in ${job.name} is caught`, () => {
        const steps = job.steps.slice();
        const build = steps.findIndex((s) => buildsEngine({ steps: [s] }));
        const [moved] = steps.splice(build, 1);
        steps.push(moved);
        const test = steps.findIndex((s) => runsTests(s));
        assert.notEqual(test, -1);
        assert.ok(steps.findIndex((s) => buildsEngine({ steps: [s] })) > test,
          `the reversal the first hosted run measured is not detectable in ${job.name}`);
      });
    }
  }
});

// THE REVIEW OF THE PREVIOUS REVISION, FIX: two further spellings of the same hiding place.
// The check reads the job env, each step env and each run line — so a WORKFLOW-level `env:`
// block, which every job inherits, was outside it, and a value written to the environment
// file with the assignment inside quotes defeated the run-line pattern (the review measured
// the regex, not just read it). Both reach every later step exactly as a job-level variable
// would. The NOTE in the same review is taken up below: the question is asked of every job
// that needs the engine, not of `rust` alone.
describe('a private temp root has nowhere left to hide', () => {
  const rust = readJobs(CI).find((j) => j.name === 'rust');

  it('a workflow-level env block, which every job inherits, is caught', () => {
    const planted = CI.replace(/^jobs:$/m, 'env:\n  TMPDIR: ${{ runner.temp }}/private\n\njobs:');
    assert.notEqual(planted, CI);
    const job = readJobs(planted).find((j) => j.name === 'rust');
    assert.match(setsTempRoot(job).join('; '), /workflow/i);
  });

  it('and the real workflows have no such block', () => {
    for (const [file, text] of BOTH) {
      for (const job of readJobs(text)) {
        assert.deepEqual(setsTempRoot(job), [], `${file}: ${job.name}`);
      }
    }
  });

  it('a quoted assignment written to the environment file is caught', () => {
    const planted = JSON.parse(JSON.stringify(rust));
    planted.steps[0].run += 'echo "TMPDIR=$RUNNER_TEMP/e" >> "$GITHUB_ENV"\n';
    assert.match(setsTempRoot(planted).join('; '), /TMPDIR/);
  });

  it('single quotes and a leading brace are not an escape either', () => {
    const planted = JSON.parse(JSON.stringify(rust));
    planted.steps[0].run += "printf '%s\\n' 'TEMP=/x' >> $GITHUB_ENV\n";
    assert.match(setsTempRoot(planted).join('; '), /TEMP/);
  });

  it('a path that merely READS the runner temp is not an accusation', () => {
    const planted = JSON.parse(JSON.stringify(rust));
    planted.steps[0].run += 'node gen.mjs > "$RUNNER_TEMP/regenerated.tsv"\n';
    assert.deepEqual(setsTempRoot(planted), []);
  });

  // THE NOTE: `rust` was the only job asked.
  it('every job that needs the engine is asked, not only rust', () => {
    const asked = BOTH.flatMap(([f, t]) => readJobs(t).filter(needsEngine).map((j) => `${f}:${j.name}`));
    assert.ok(asked.length >= 8, asked.join(', '));
    assert.ok(asked.includes('ci.yml:node-v6'));
  });
});

// THE REVIEW OF THE PREVIOUS REVISION, FIX: three more `env:` spellings that the reader took
// for an empty block — a flow-style block at workflow level, a workflow-level block whose keys
// sit at four spaces, and a flow-style block on a job. Each read as nothing, so a temp root
// written that way was invisible again.
//
// THE CHOICE, and it is the smaller one: the reader REFUSES a shape it does not implement,
// rather than growing a second parser for each spelling. Both close the hole; only refusing
// keeps it closed against the fourth spelling nobody has thought of yet. Everything these two
// workflows actually contain is block style at the documented indent, so nothing legitimate
// is refused — and a future author who reaches for flow style gets a sentence telling them
// which reader to teach, instead of a check that silently stops checking.
describe('an env block the reader cannot parse is refused, never read as empty', () => {
  const plant = (text, what) => text.replace(/^jobs:$/m, `${what}\n\njobs:`);

  it('a flow-style env at workflow level is refused by name', () => {
    assert.throws(() => readJobs(plant(CI, 'env: { TMPDIR: /tmp/empty }')), /flow style|does not implement/i);
  });

  it('a workflow-level block with keys at the wrong indent is refused', () => {
    assert.throws(() => readJobs(plant(CI, 'env:\n    TMPDIR: /tmp/empty')), /indent|does not implement/i);
  });

  it('a flow-style env on a job is refused', () => {
    const planted = CI.replace(/^  rust:$/m, '  rust:\n    env: { TMPDIR: /tmp/empty }');
    assert.notEqual(planted, CI);
    assert.throws(() => readJobs(planted), /flow style|does not implement/i);
  });

  it('the real workflows are read without complaint, in both files', () => {
    for (const [, text] of BOTH) assert.ok(readJobs(text).length > 0);
  });

  it('and a step `with:` in flow style is still none of its business', () => {
    assert.match(CI, /with: \{ persist-credentials: false \}/);
    assert.ok(readJobs(CI).length > 0);
  });
});

// MEASURED ON THE FIRST HOSTED RUN OF THE COMPAT AND JOURNEYS LEGS. The `compat-fixtures` row
// named job `compat`; the workflow declares `compat-all`. The gate therefore reported
// "job compat concluded (nothing)" for a job that ran, failed, and was never asked about —
// a name nothing can answer reads exactly like a job that was skipped. Nothing in the set
// compared the two sides, because the table and the workflows were read by different files.
describe('every job a content row names is a job some workflow declares', () => {
  const jobs = BOTH.flatMap(([file, text]) => readJobs(text).map((j) => ({ file, job: j })));
  const declared = new Set(jobs.map((j) => j.job.name));
  const rows = readExpectations(readFileSync(new URL('./expected-content.tsv', import.meta.url), 'utf8'));
  // Which jobs are actually gated on a piece: the `if:` that reads that flag out of detect.
  const gatedOn = (piece) => jobs
    .filter(({ job }) => new RegExp(`needs\\.detect\\.outputs\\.${piece}\\b`).test(job.if || ''))
    .map(({ job }) => job.name)
    // A bundle of the same name in both files is ONE job as far as a row is concerned: CI's
    // `journeys` and CT's `journeys` are gated on the same flag and named once.
    .filter((name, i, all) => all.indexOf(name) === i);

  it('the workflows declare the jobs the rows are about', () => {
    const missing = [];
    for (const row of rows) {
      for (const job of row.jobs) if (!declared.has(job)) missing.push(`${row.piece} names ${job}`);
    }
    assert.deepEqual(missing, [], `${missing.join('; ')} — declared: ${[...declared].sort().join(', ')}`);
  });

  // THE DEFECT ITSELF. A row may name a job that exists and still ask the wrong question: CI's
  // `compat` and CT's `compat-all` are two jobs, both gated on compat-fixtures, and the row
  // named only the first. The gate then reported "(nothing)" for the bundle that ran and
  // failed. The row must name every job its own flag gates, in either workflow.
  it('and names EVERY job its flag gates, in both workflows', () => {
    const wrong = [];
    for (const row of rows) {
      const gated = gatedOn(row.piece).sort();
      if (gated.length === 0) continue;
      if (String(gated) !== String([...row.jobs].sort())) {
        wrong.push(`${row.piece}: row says ${row.jobs.join(',') || '-'}, the workflows gate ${gated.join(',')}`);
      }
    }
    assert.deepEqual(wrong, [], wrong.join('; '));
  });

  it('the compat bundles in particular, which the first hosted run got wrong', () => {
    assert.deepEqual(gatedOn('compat-fixtures').sort(), ['compat', 'compat-all']);
    assert.deepEqual(rows.find((r) => r.piece === 'compat-fixtures').jobs.slice().sort(), ['compat', 'compat-all']);
  });
});

// MEASURED ON THE FIRST HOSTED RUN OF THE COMPAT BUNDLE, on all three systems. The job began
// with a precheck demanding five fixture roots, two of which have never been in the tree, so NO
// CASE RAN on any leg and the log upload found nothing. A leg that runs nothing and uploads
// nothing is the least informative red there is.
//
// runtime/compat/run.mjs decides per suite what is missing, names each suite it could not run,
// runs the rest, and exits non-zero if anything was left out. The job uses it.
describe('the compat bundle reports what it cannot run and runs the rest', () => {
  const ct = readJobs(CT);
  const compat = ct.find((j) => j.name === 'compat-all');
  const text = CT.slice(CT.indexOf('\n  compat-all:'), CT.indexOf('\n  compat-nested:'));

  it('no step exits because a withheld fixture root is absent', () => {
    for (const s of compat.steps) {
      assert.equal(/missing fixture root[^\n]*exit 1/.test(s.run || ''), false, `${s.name} still demands a root`);
    }
  });

  it('the runner that reports withheld fixtures as blocked is the one the job calls', () => {
    assert.ok(compat.steps.some((s) => /runtime\/compat\/run\.mjs/.test(s.run || '')),
      'the bundle does not call the runner that can report blocked suites');
  });

  it('and the two withheld roots are named in the job, as blocked, not demanded', () => {
    assert.match(text, /pty/);
    assert.match(text, /blocked/i);
  });

  it('the log directory exists before anything that can fail', () => {
    const first = compat.steps.findIndex((s) => /mkdir -p ct-logs/.test(s.run || ''));
    const runs = compat.steps.findIndex((s) => runsTests(s) || /run\.mjs/.test(s.run || ''));
    assert.notEqual(first, -1, 'nothing creates ct-logs');
    assert.ok(first < runs, 'the log directory is created after the step that writes into it');
  });

  it('and the upload takes them whatever happened', () => {
    const upload = compat.steps.find((s) => /upload-artifact/.test(s.uses || ''));
    assert.match(upload.if || '', /always\(\)/);
  });
});

// MEASURED ON THE FIRST HOSTED RUN, every system: runtime/compat/http/u21-admission.test.mjs
// failed with ENOENT on runtime/target/release/aigentry-runtime. The nested bundle reads the
// engine and no job built it.
//
// THE CHOICE, and why it is the smaller one: reusing the rust leg's artifact needs a rust job
// to depend on, and ct.yml has none — it would mean a cross-workflow artifact download, a new
// `needs`, and a run that is wrong whenever the two workflows are not in step. Building in the
// job is one step, the same step the rust leg already runs, on the same three systems.
describe('the nested compat bundle builds the engine it reads', () => {
  for (const [file, text] of [['ci.yml', CI], ['ct.yml', CT]]) {
    const job = readJobs(text).find((j) => j.name === 'compat-nested');
    it(`${file}: compat-nested builds the release engine`, () => {
      assert.ok(job, `${file} has no compat-nested job`);
      assert.ok(buildsEngine(job), 'the bundle reads the engine and never builds it');
    });

    it(`${file}: and builds it before any step that runs cases`, () => {
      const build = job.steps.findIndex((s) => buildsEngine({ steps: [s] }));
      const test = job.steps.findIndex((s) => runsTests(s));
      assert.ok(build !== -1 && (test === -1 || build < test), `build at ${build + 1}, tests at ${test + 1}`);
    });

    it(`${file}: on every leg the job declares, not one`, () => {
      const buildStep = job.steps.find((s) => buildsEngine({ steps: [s] }));
      assert.equal(/runner\.os|matrix\.os/.test(buildStep.if || ''), false,
        'the build is conditional on a system, so the other legs still have no engine');
    });
  }
});

// THE FOUR COMPAT JOBS READ ONE STAGED ROOT. Three suites read files of the released telepty
// package that the repository withholds. They are staged at run time, from one pinned archive,
// outside the checkout — and a job that skipped the staging, or pointed the runner back at the
// checkout, would report those suites BLOCKED again.
describe('every compat job stages the withheld files and runs the staged root', () => {
  const JOBS = [['ci.yml', CI, 'compat'], ['ci.yml', CI, 'compat-nested'],
    ['ct.yml', CT, 'compat-all'], ['ct.yml', CT, 'compat-nested']];
  const RUNS = /runtime\/compat\/run\.(sh|mjs)\b/;
  const STAGED = '"$RUNNER_TEMP/compat-fixtures"';

  for (const [file, text, name] of JOBS) {
    const job = readJobs(text).find((j) => j.name === name);
    const at = job.steps.findIndex((s) => /stage-telepty\.mjs/.test(s.run));

    it(`${file}: ${name} stages before it runs, on every leg`, () => {
      assert.notEqual(at, -1, 'nothing stages the withheld files');
      assert.ok(at < job.steps.findIndex((s) => RUNS.test(s.run)), 'the suites run before the staging');
      assert.equal(job.steps[at].if, undefined, 'the staging is conditional');
      assert.ok(job.steps[at].run.includes(STAGED), 'staged somewhere else');
    });

    it(`${file}: ${name} hands the runner the staged root, never the checkout's`, () => {
      const lines = job.steps.flatMap((s) => s.run.split('\n')).filter((l) => RUNS.test(l));
      assert.ok(lines.length > 0);
      for (const line of lines) assert.ok(line.includes(STAGED), line);
    });

    // The SDK projects and the stdio package metadata come from published packages. A staging
    // step that is conditional, tolerated or late would let the suites run without its root.
    it(`${file}: ${name} stages both published roots, and a failure there stops the job`, () => {
      const runs = job.steps.findIndex((s) => RUNS.test(s.run));
      for (const [script, root] of [['sdk', 'aigentry-sdk'], ['stdio', 'aigentry-stdio-metadata']]) {
        const step = job.steps.findIndex((s) => s.run.trim() === `node .github/fixtures/${script}/stage.mjs "$RUNNER_TEMP/${root}"`);
        assert.ok(step !== -1 && step < runs, `${script}: staged at ${step + 1}, suites at ${runs + 1}`);
        assert.equal(job.steps[step].if, undefined, script);
        assert.equal(job.steps[step]['continue-on-error'], undefined, script);
      }
    });

    it(`${file}: ${name} hands the roots to the runner's own step, and runs the whole set`, () => {
      for (const step of job.steps.filter((s) => RUNS.test(s.run))) {
        for (const line of ['AIGENTRY_SDK_FIXTURE: ${{ runner.temp }}/aigentry-sdk',
          'AIGENTRY_SAFE_SCRATCH: ${{ runner.temp }}/aigentry-sdk/scratch',
          'AIGENTRY_STDIO_METADATA_FIXTURE: ${{ runner.temp }}/aigentry-stdio-metadata']) {
          assert.ok((step.env || '').split('\n').includes(line), `${step.name}: ${line}`);
        }
        // The cases of a narrowed run are not counted, so no job may narrow it.
        assert.equal(/--test-(name-pattern|skip-pattern|only|shard)/.test(step.run), false, step.name);
        assert.equal(step['continue-on-error'], undefined, step.name);
      }
    });
  }

  it('and the stdio suite reads the metadata root those jobs hand over', () => {
    const suite = readFileSync(new URL('../../runtime/compat/stdio/mcp-stdio.test.mjs', import.meta.url), 'utf8');
    assert.match(suite, /process\.env\.AIGENTRY_STDIO_METADATA_FIXTURE\b/);
  });

  it('and in ct.yml the runner decides the step, not the summary written after it', () => {
    for (const name of ['compat-all', 'compat-nested']) {
      const step = readJobs(CT).find((j) => j.name === name).steps.find((s) => RUNS.test(s.run));
      assert.match(step.run, /status=\$\{PIPESTATUS\[0\]\}/, name);
      assert.match(step.run.trim(), /exit "\$status"$/, name);
      // Each job writes its own name into the summary. They once wrote each other's.
      assert.ok(step.run.includes(`summarize.mjs "${name}-$OS_LABEL"`), name);
    }
  });
});

// TWO ADAPTER SUITES STATE RULES FOR WINDOWS AND RAN ON LINUX ONLY, under a changed platform name.
// The Windows leg of ci.yml's compat job runs both. These cases ask for all that this takes: a leg
// on Windows, the step on that leg alone, both suites in the run the verdict judges, and the place
// between the setup and the compat suites.
describe('the two adapter suites with rules for Windows run on Windows', () => {
  const SUITES = ['runtime/adapter/package-root.test.mjs', 'runtime/adapter/portable-entry.test.mjs'];
  const LOG = '"$RUNNER_TEMP/adapter-windows.tap"';
  const LINES = ['status=0', `node --test --test-reporter=tap ${SUITES.join(' ')} | tee ${LOG} || status=$?`,
    `node .github/ci/tap-verdict.mjs "$status" ${LOG}`];
  const GUARD = "if: runner.os == 'Windows'";
  const LEGACY = /runtime\/compat\/run\.(sh|mjs)\b/;
  const OWN = CI.split('\n  compat:\n')[1].split(/\n {2}[a-z]/)[0];

  const faults = (own) => {
    const found = [];
    const [job] = readJobs(`jobs:\n  compat:\n${own}`);
    if (job.if !== "needs.detect.outputs.compat-fixtures == 'true'") found.push('the job has another condition');
    if (job['continue-on-error'] !== undefined) found.push('the job may fail');
    const legs = /^ {8}os: \[(.+)\]$/m.exec(own)?.[1].split(', ') ?? [];
    if (!legs.includes('windows-latest') || /^ {8}exclude:/m.test(own)) found.push('no leg on Windows');
    if (job['runs-on'] !== '${{ matrix.os }}') found.push('the leg does not choose the system');
    const at = job.steps.findIndex((s) => SUITES.some((name) => s.run.includes(name)));
    if (at === -1) return [...found, 'no step runs them'];
    const step = job.steps[at];
    const started = step.run.split('\n').find((line) => line.startsWith('node --test ')) ?? '';
    for (const name of SUITES) if (!started.split(' ').includes(name)) found.push(`${name} is not run`);
    if (step.run.trim() !== LINES.join('\n')) found.push('the run is not the one to judge');
    if (`if: ${step.if}` !== GUARD) found.push('the guard is not the one for Windows');
    for (const key of ['continue-on-error', 'shell', 'working-directory', 'env']) if (step[key] !== undefined) found.push(`the step has ${key}`);
    if (job.steps.slice(at + 1).some((s) => !LEGACY.test(s.run))) found.push('the setup goes on after it');
    if (job.steps.slice(0, at).some((s) => LEGACY.test(s.run))) found.push('the compat suites run before it');
    return found;
  };

  // The same job with one thing changed, which has to be there to be changed.
  const after = (from, to) => {
    const changed = OWN.replace(from, () => to);
    assert.notEqual(changed, OWN, from);
    return faults(changed).join(', ');
  };

  it('ci.yml: the Windows leg of compat runs both, after the setup and before the compat suites', () => {
    for (const name of SUITES) assert.ok(existsSync(new URL(`../../${name}`, import.meta.url)), name);
    assert.deepEqual(faults(OWN), []);
  });

  for (const name of SUITES) {
    it(`without ${name}, or with a name like it, it is refused`, () => {
      for (const other of ['', ` ${name.replace('.test.', '.tests.')}`]) {
        const said = after(` ${name}`, other);
        assert.ok(said.includes(`${name} is not run`), said);
      }
    });
  }

  it('without the step it is refused', () => {
    assert.match(after(LINES[1], 'true'), /no step runs them/);
  });

  it('a run that the verdict does not judge as it is written is refused', () => {
    for (const [from, to] of [[`\n          ${LINES[2]}`, ''], ['|| status=$?', '|| true'], ['tap-verdict.mjs "$status"', 'tap-verdict.mjs 0'],
      ['--test-reporter=tap', '--test-reporter=tap --test-name-pattern=entry']]) {
      assert.match(after(from, to), /the run is not the one to judge/, from);
    }
  });

  it('without its guard, or under another one, it is refused', () => {
    assert.match(after(`        ${GUARD}\n`, ''), /the guard is not the one for Windows/);
    for (const guard of ["runner.os != 'Windows'", "runner.os == 'Linux'", "matrix.os == 'windows-2019'", 'false', 'always()',
      "runner.os == 'Windows' && github.event_name == 'push'"]) {
      assert.match(after(GUARD, `if: ${guard}`), /the guard is not the one for Windows/, guard);
    }
  });

  it('where no leg reaches Windows it is refused', () => {
    const legs = '        os: [ubuntu-latest, macos-latest, windows-latest]';
    assert.match(after(', windows-latest]', ']'), /no leg on Windows/);
    assert.match(after(legs, `${legs}\n        exclude:\n          - os: windows-latest`), /no leg on Windows/);
    assert.match(after('runs-on: ${{ matrix.os }}', 'runs-on: ubuntu-latest'), /the leg does not choose the system/);
    assert.match(after("compat-fixtures == 'true'", "compat-fixtures == 'true' && false"), /the job has another condition/);
  });

  it('too early, too late or tolerated it is refused', () => {
    const steps = OWN.split(/\n(?= {6}- )/);
    const [step] = steps.splice(steps.findIndex((text) => text.includes(LINES[1])), 1);
    const legacy = steps.findIndex((text) => LEGACY.test(text));
    const at = (place) => faults([...steps.slice(0, place), step, ...steps.slice(place)].join('\n')).join(', ');
    assert.equal(at(legacy), '');
    for (let place = 1; place < legacy; place += 1) assert.match(at(place), /the setup goes on after it/, steps[place]);
    for (let place = legacy + 1; place <= steps.length; place += 1) assert.match(at(place), /the compat suites run before it/, steps[place - 1]);
    for (const line of ['continue-on-error: true', 'shell: pwsh', 'working-directory: runtime', 'env:\n          NODE_OPTIONS: --test-only']) {
      assert.ok(after(GUARD, `${GUARD}\n        ${line}`).includes(`the step has ${line.split(':')[0]}`), line);
    }
    assert.match(after('    timeout-minutes: 30', '    continue-on-error: true'), /the job may fail/);
  });
});

// A TAG PUBLISHES NOTHING UNTIL BOTH FILES HAVE PASSED, so the release workflow must be able to
// call both. Inside a called run `github.workflow` is the caller's name; a group without it
// would let the direct run and the called run on one tag cancel each other.
describe('both workflows can be prerequisites of a release', () => {
  for (const [file, text] of BOTH) {
    it(`${file} starts on branches, never on a tag of its own`, () => {
      const push = /\n  push:\n((?: {4,}\S.*\n)+)/.exec(text);
      assert.ok(push, 'the push trigger has no filter, so a tag starts this file twice');
      assert.match(push[1], /^ {4}branches:\n {6}- '\*\*'\n/m);
      assert.equal(/^ {4}tags:/m.test(push[1]), false);
    });

    it(`${file} is callable`, () => {
      assert.match(text.slice(0, text.indexOf('\njobs:')), /^  workflow_call:/m);
    });

    it(`${file}: every concurrency group names the workflow it runs under`, () => {
      const groups = text.match(/^\s+group: .*$/gm) || [];
      assert.ok(groups.length > 0);
      for (const g of groups) assert.ok(g.includes('${{ github.workflow }}'), g.trim());
    });
  }

  it('ct.yml: a push does not cancel the nightly run or one started by hand', () => {
    assert.match(CT, /^ {2}group: ct-.*\$\{\{ github\.event_name \}\}/m);
  });
});

describe('the flake repeat count is refused before the shell compares it', () => {
  it('when it is empty, no number, or longer than three digits', () => {
    const { run } = readJobs(CT).find((j) => j.name === 'flake').steps.find((s) => /REPEATS/.test(s.env || ''));
    assert.ok(run.includes("''|*[!0-9]*|????*) "));
    assert.ok(run.indexOf('????*') < run.indexOf('-gt 200'));
  });
});

// A journey the runner reports as blocked did not run, and the runner exits 0 with it.
describe('a blocked journey fails the job in both workflows', () => {
  for (const [file, text] of BOTH) {
    it(file, () => {
      // The step that RUNS the measure. An earlier step names the same file to check that it is
      // there, and a looser pattern picked that one.
      const measures = readJobs(text).find((j) => j.name === 'journeys').steps
        .filter((s) => /^node runtime\/journeys\/run\.mjs /m.test(s.run));
      assert.equal(measures.length, 1, measures.map((s) => s.name).join('; '));
      const [step] = measures;
      assert.match(step.run, /\$3 == "blocked"/);
      assert.match(step.run, /rc=1; verdict="FAIL/);
    });
  }
});

// The runner proves that every case its table names has run, and that nothing else has. So a case
// is lost only together with its row, and is passed over only when its row says it is out of reach.
// Both are edits of the table, and both are refused here.
describe('the journeys lose no case and pass over no more of them', () => {
  const JOURNEYS = new URL('../../runtime/journeys/', import.meta.url);
  const rows = readFileSync(new URL('cases.tsv', JOURNEYS), 'utf8').trim().split('\n').slice(1).map((l) => l.split('\t'));
  const OUT_OF_REACH = [
    'E2E07 (gap) — the kernel is compiled but unrouted',
    'E2E08 step 1 (gap) — the generation of a session is not part of any answer',
    'E2E09 (gap) — the engine router and the product CLI are different vocabularies',
    'E2E08 step 5 (device half) — a re-paired device is re-verified before any send',
    'REC07 step 3 — a lost lease publishes zero times and the new owner re-plans',
  ];

  it('the table names at least 89 cases, 84 of them measured, each once, in files that are there', () => {
    assert.ok(rows.length >= 89, `${rows.length}`);
    assert.ok(rows.filter(([, , expected]) => expected === 'measured').length >= 84);
    assert.equal(new Set(rows.map(([name]) => name)).size, rows.length);
    for (const [name, file] of rows) assert.ok(existsSync(new URL(file, JOURNEYS)), `${name}: ${file}`);
  });

  it('only five of them may be out of reach, and none that was measured may join them', () => {
    assert.deepEqual(rows.filter(([, , expected]) => expected !== 'measured')
      .filter(([name, , expected]) => expected !== 'not reachable' || !OUT_OF_REACH.includes(name)), []);
  });

  // The runner sees `ok 1 - name # SKIP` at the top level only, never on a nested case.
  it('no case is skipped: not in the files, and in neither workflow in the run', () => {
    for (const file of readdirSync(JOURNEYS).filter((f) => f.endsWith('.test.mjs'))) {
      assert.equal(/\b(skip|todo)\s*[:(]/.test(readFileSync(new URL(file, JOURNEYS), 'utf8')), false, file);
    }
    for (const [file, text] of BOTH) {
      const { run } = readJobs(text).find((j) => j.name === 'journeys').steps.find((s) => /journeys\.tap/.test(s.run));
      assert.match(run, /\nfiles=\(runtime\/journeys\/\*\.test\.mjs\)\n/, file);
      assert.match(run.trim(), /\nnode \.github\/ci\/tap-verdict\.mjs "\$status" \S*journeys\.tap"?$/, file);
    }
  });
});

// NODE ENDS WITH 0 OVER A SKIPPED CASE. Six jobs took that status for a pass, and in one of them ten
// cases had not run. Each job that starts suites itself now ends on tap-verdict.mjs. The cases
// about the text hold every such step to it, those that are added later as well. The guard of the
// release is one of them: its two suites judge the tools that publish.
const RUNS_SUITES = ALL_THREE.flatMap(([file, text]) => readJobs(text).flatMap((job) => job.steps
  .filter((s) => /^node --test\b/m.test(s.run)).map((step) => ({ at: `${file} ${job.name}`, step, text, id: job.name }))));
// This one is main's, byte for byte. Its suites leave cases out on Windows by design.
const MAINS = 'ci.yml test';

describe('every job that starts suites itself ends on the verdict over their log', () => {
  it('these are the jobs', () => {
    assert.deepEqual(RUNS_SUITES.map(({ at }) => at), ['ci.yml detect', MAINS, 'ci.yml node-v6', 'ci.yml product-entry',
      'ci.yml workbench', 'ci.yml compat', 'ci.yml journeys', 'ct.yml acceptance', 'ct.yml journeys', 'ct.yml flake', 'release.yml guard']);
  });

  // GitHub adds pipefail only where the shell is written out. Without it the status behind
  // `| tee` is the one of tee.
  it('each of them runs in bash with pipefail, set by its job or by its file', () => {
    const inJob = /^ {4}defaults:\n {6}run:\n {8}shell: bash$/m;
    const inFile = /^defaults:\n {2}run:\n(?: {4}#.*\n)* {4}shell: bash$/m;
    for (const { at, text, id } of RUNS_SUITES.filter((one) => one.at !== MAINS)) {
      const own = text.split(`\n  ${id}:\n`)[1].split(/\n {2}[a-z]/)[0];
      assert.ok(inJob.test(own) || inFile.test(text), at);
    }
  });

  it('release.yml: nothing of the guard runs before its suites, and no other step of the file starts any', () => {
    const jobs = readJobs(RELEASE);
    const { steps } = jobs.find((job) => job.name === 'guard');
    assert.deepEqual(steps.slice(0, steps.findIndex((s) => /\bnode --test\b/.test(s.run))).filter((s) => s.run !== ''), []);
    assert.equal(jobs.flatMap((job) => job.steps).filter((s) => runsTests(s)).length, 1);
  });

  for (const { at, step } of RUNS_SUITES.filter((one) => one.at !== MAINS)) {
    it(`${at}: keeps the status and the log, and hands over both`, () => {
      const lines = step.run.replace(/\\\n/g, '').trim().split('\n');
      const starts = lines.filter((line) => /\bnode --test\b/.test(line));
      assert.equal(starts.length, 1, starts.join('\n'));
      assert.equal(lines[lines.indexOf(starts[0]) - 1], 'status=0');
      // Two options and files. Any other option could leave cases out.
      const [, log] = /^node --test (?:--test-concurrency=1 )?--test-reporter=tap (?:[rt"][^ |]+ )+\| tee (?:-a \S+ > )?(\S+) \|\| status=\$\?$/.exec(starts[0]) ?? [];
      assert.ok(log, starts[0]);
      const asks = `node .github/ci/tap-verdict.mjs "$status" ${log}`;
      // The repeats go on after a bad run, to say how many there were.
      if (at === 'ct.yml flake') assert.ok(lines.includes(`if ! ${asks}; then`));
      else assert.equal(lines.at(-1), asks);
      assert.doesNotMatch(step.run, /\+o pipefail/);
      // One job has a leg for each system, and its step is for one of them.
      assert.equal(step.if, at === 'ci.yml compat' ? "runner.os == 'Windows'" : undefined);
      for (const key of ['continue-on-error', 'shell']) assert.equal(step[key], undefined, key);
    });
  }
});

// THE STEPS AS THE WORKFLOWS HOLD THEM, in a throwaway checkout whose suites are made up. Nothing of
// the job that runs this file is reached: every file the runner names is one of the copy.
describe('a case that did not run makes each of those jobs red', () => {
  const GOOD = `${ENDS}import test from 'node:test';\ntest('one', () => {});\ntest('two', () => {});\n`;
  const SKIPPED = `${GOOD}test('left out', { skip: '::error::not a command' }, () => {});\n`;
  const FAILING = `${GOOD}test('broken', () => { throw new Error('no'); });\n`;
  const FIVE = ['pass', 'pass', ...Array(5).fill('not reachable')];
  const measure = (results) => `import { writeFileSync } from 'node:fs';\nwriteFileSync(process.argv[2], ${
    JSON.stringify(['case\tfile\tresult\treason', ...results.map((result, i) => `case ${i}\ta.test.mjs\t${result}\t`), ''].join('\n'))});\n`;
  // The last suite of a job is the one that is changed.
  const SUITES = {
    'ci.yml detect': ['.github/ci/a.test.mjs', '.github/ct/b.test.mjs', '.github/fixtures/readers/c.test.mjs'],
    'ci.yml node-v6': ['runtime/acceptance/a.test.mjs', 'runtime/adapter/b.test.mjs'],
    'ci.yml product-entry': Array.from({ length: 27 }, (_, i) => `tests/entry-${i}.test.mjs`),
    'ci.yml workbench': ['tests/other.test.mjs'],
    'ci.yml compat': ['runtime/adapter/package-root.test.mjs', 'runtime/adapter/portable-entry.test.mjs'],
    'ci.yml journeys': ['runtime/journeys/a.test.mjs'],
    'ct.yml acceptance': ['runtime/acceptance/a.test.mjs', 'runtime/adapter/b.test.mjs'],
    'ct.yml journeys': ['runtime/journeys/a.test.mjs'],
    'ct.yml flake': ['runtime/acceptance/precheck-store.test.mjs', 'runtime/acceptance/store.test.mjs'],
    'release.yml guard': ['tools/release/release-tools.test.mjs', 'tools/release/old-caller-contract.test.mjs'],
  };
  const JOURNEYS = ['ci.yml journeys', 'ct.yml journeys'];
  const WITH_SUMMARY = [...JOURNEYS, 'ct.yml acceptance', 'ct.yml flake'];
  const stepOf = (at) => RUNS_SUITES.find((one) => one.at === at).step;
  const READERS = /^for name in (.+); do$/m.exec(stepOf('ci.yml workbench').run)[1].split(' ');

  const play = (at, { suite = GOOD, runner = measure(FIVE) } = {}) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'job-step-')));
    const put = (name, text) => {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), text);
    };
    for (const name of ['.github/ci/tap-verdict.mjs', '.github/ci/repo-path.mjs', '.github/ct/summarize.mjs']) {
      put(name, readFileSync(new URL(`../../${name}`, import.meta.url)));
    }
    put('.github/ci/product-entry.txt', SUITES['ci.yml product-entry'].map((name) => `${name}\n`).join(''));
    put('.github/fixtures/readers/stage.mjs', `for (const name of ${JSON.stringify(READERS)}) console.log(name + '=/' + name);\n`);
    put('runtime/journeys/run.mjs', runner);
    SUITES[at].forEach((name, i, all) => put(name, i === all.length - 1 ? suite : GOOD));
    put('temp/step.sh', stepOf(at).run);
    const temp = (name) => join(root, 'temp', name);
    const got = start('bash', ['--noprofile', '--norc', '-eo', 'pipefail', temp('step.sh')], {
      cwd: root,
      env: { ...process.env, ...Object.fromEntries(READERS.map((name) => [name, `/${name}`])), NODE_TEST_CONTEXT: undefined,
        REPEATS: '2', GITHUB_WORKSPACE: root, RUNNER_TEMP: join(root, 'temp'), GITHUB_STEP_SUMMARY: temp('summary.md'),
        GITHUB_ENV: temp('env'), GITHUB_OUTPUT: temp('output'), GITHUB_PATH: temp('path') },
    });
    const summary = existsSync(temp('summary.md')) ? readFileSync(temp('summary.md'), 'utf8') : '';
    rmSync(root, { recursive: true, force: true });
    return { status: got.status, out: `${got.stdout}${got.stderr}`, summary };
  };

  it('every one of them is played here', () => {
    assert.deepEqual(Object.keys(SUITES), RUNS_SUITES.map(({ at }) => at).filter((at) => at !== MAINS));
  });

  for (const at of Object.keys(SUITES)) {
    it(`${at}: green when every case passed`, () => {
      const { status, out, summary } = play(at);
      assert.equal(status, 0, out);
      assert.match(out, new RegExp(`^the test run is whole: ${2 * SUITES[at].length} cases, all passed$`, 'm'));
      assert.equal(summary.startsWith('| '), WITH_SUMMARY.includes(at), summary);
    });

    it(`${at}: red for one skipped case, with its name, and the summary is written all the same`, () => {
      const { status, out, summary } = play(at, { suite: SKIPPED });
      assert.notEqual(status, 0, out);
      assert.match(out, /^::error::the test run is not whole: .*\b1 skipped\b/m);
      assert.match(out, /^left out: ok \d+ - left out # SKIP/m);
      assert.equal(summary.startsWith('| '), WITH_SUMMARY.includes(at), summary);
      // What a suite says is text, wherever it is printed.
      assert.doesNotMatch(out, /^\s*::error::not a command/m);
    });
  }

  it('ct.yml acceptance: a failed case is red and counted in the summary', () => {
    const { status, out, summary } = play('ct.yml acceptance', { suite: FAILING });
    assert.notEqual(status, 0, out);
    assert.match(summary, /^\| acceptance \| 4 \| 1 \| 0 \|/m);
  });

  for (const at of JOURNEYS) {
    it(`${at}: five cases out of reach are named as such, a sixth or a blocked one is red`, () => {
      assert.match(play(at).summary, /^\| runtime\/journeys\/run\.mjs \| 0 \| pass \|.* 5 \|$/m);
      const six = play(at, { runner: measure([...FIVE, 'not reachable']) });
      assert.notEqual(six.status, 0, six.out);
      assert.match(six.summary, /6 cases are out of reach, and only 5 may be/);
      const blocked = play(at, { runner: measure([...FIVE, 'blocked']) });
      assert.notEqual(blocked.status, 0, blocked.out);
      assert.match(blocked.summary, /1 case\(s\) blocked/);
    });

    it(`${at}: a runner that measured nothing is red, and the summary says so`, () => {
      const { status, out, summary } = play(at, { runner: 'process.exit(2);\n' });
      assert.notEqual(status, 0, out);
      assert.match(summary, /^\| runtime\/journeys\/run\.mjs \| 2 \| BLOCKED/m);
    });
  }

  // A row out of reach holds an assertion as well: the one that its gap is still there. So the assertions
  // are not the journeys, and CT counts the two in tables of their own.
  const CT_JOURNEYS = 'ct.yml journeys';
  const RUN = 'runtime/journeys/run.mjs';
  const MEASURE = ['journey measure', 'exit', 'verdict', 'passed', 'not reachable'];
  const ASSERTIONS = ['TAP assertions', 'passed', 'failed', 'skipped', 'cancelled', 'todo'];
  const holding = (count) => `${ENDS}import test from 'node:test';\n`
    + `for (let i = 0; i < ${count}; i += 1) test('case ' + i, () => {});\n`;
  /** The cells of every table. In Markdown only an empty line ends one, and the rule is as wide as the head. */
  const tablesOf = (summary) => summary.trim().split(/\n{2,}/).map((table) => {
    const [head, rule = [], ...rows] = table.split('\n').map((line) => line.slice(2, -2).split(' | '));
    assert.equal(rule.length, head.length, summary);
    assert.ok(rule.every((cell) => /^:?-+:?$/.test(cell)), summary);
    return [head, ...rows];
  });

  for (const passed of [0, 2, 85]) {
    it(`${CT_JOURNEYS}: ${passed} journeys passed, 5 are out of reach, and ${passed + 5} assertions held`, () => {
      const { status, out, summary } = play(CT_JOURNEYS, {
        suite: holding(passed + 5),
        runner: measure([...Array(passed).fill('pass'), ...Array(5).fill('not reachable')]),
      });
      assert.equal(status, 0, out);
      assert.deepEqual(tablesOf(summary), [
        [MEASURE, [RUN, '0', 'pass', `${passed}`, '5']],
        [ASSERTIONS, ['journeys', `${passed + 5}`, '0', '0', '0', '0']],
      ]);
    });
  }

  for (const [what, runner, ...row] of [
    ['a blocked journey', measure([...FIVE, 'blocked']),
      '1', 'FAIL — 1 case(s) blocked for an absent file did not run', '2', '5'],
    ['a sixth out of reach', measure([...FIVE, 'not reachable']),
      '1', 'FAIL — 6 cases are out of reach, and only 5 may be', '2', '6'],
    ['a failed journey', `${measure([...FIVE, 'fail'])}process.exitCode = 1;\n`,
      '1', 'FAIL — an expected case did not run, or a case is not in cases.tsv', '2', '5'],
    ['no table at all', 'process.exit(2);\n',
      '2', 'BLOCKED — zero cases ran, or there is no engine. Blocked is NOT a pass', '-', '-'],
  ]) {
    it(`${CT_JOURNEYS}: ${what} is not counted as passed, and ends the step before the assertions`, () => {
      const { status, out, summary } = play(CT_JOURNEYS, { runner });
      assert.equal(`${status}`, row[0], out);
      assert.deepEqual(tablesOf(summary), [[MEASURE, [RUN, ...row]]]);
    });
  }

  it(`${CT_JOURNEYS}: a pass is what the result column says, not a word in the reason`, () => {
    const { summary } = play(CT_JOURNEYS, { runner: measure(['pass', 'not reachable\tpass']) });
    assert.deepEqual(tablesOf(summary)[0], [MEASURE, [RUN, '0', 'pass', '1', '1']]);
  });

  for (const [what, suite, ...counts] of [
    ['a failed', FAILING, '2', '1', '0', '0', '0'],
    ['a skipped', SKIPPED, '2', '0', '1', '0', '0'],
    ['a todo', `${GOOD}test('later', { todo: true }, () => {});\n`, '2', '0', '0', '0', '1'],
  ]) {
    it(`${CT_JOURNEYS}: ${what} assertion has its own column and makes the job red`, () => {
      const { status, out, summary } = play(CT_JOURNEYS, { suite });
      assert.notEqual(status, 0, out);
      assert.deepEqual(tablesOf(summary), [[MEASURE, [RUN, '0', 'pass', '2', '5']], [ASSERTIONS, ['journeys', ...counts]]]);
    });
  }

  // ci.yml counts what the runner lists: every case once, whatever came of it, and neither the heading nor
  // an empty line.
  const CI_JOURNEYS = 'ci.yml journeys';
  const LISTED = ['journey measure', 'exit', 'verdict', 'cases', 'not reachable'];
  for (const [what, runner, ...row] of [
    ['85 passed and 5 out of reach', measure([...Array(85).fill('pass'), ...Array(5).fill('not reachable')]),
      '0', 'pass', '90', '5'],
    ['one of them blocked', measure([...FIVE, 'blocked']),
      '1', 'FAIL — 1 case(s) blocked for an absent file did not run', '8', '5'],
    ['one of them failed', `${measure([...FIVE, 'fail'])}process.exitCode = 1;\n`,
      '1', 'FAIL — an expected case did not run, or a case is not in cases.tsv', '8', '5'],
    ['empty lines between them', measure(FIVE).replaceAll('\\n', '\\n\\n'),
      '0', 'pass', '7', '5'],
    ['a heading and nothing below it', `${measure([])}process.exitCode = 2;\n`,
      '2', 'BLOCKED — zero cases ran, or there is no engine. Blocked is NOT a pass', '0', '0'],
    ['no table at all', 'process.exit(2);\n',
      '2', 'BLOCKED — zero cases ran, or there is no engine. Blocked is NOT a pass', '-', '-'],
  ]) {
    it(`${CI_JOURNEYS}: the summary counts the cases, with ${what}`, () => {
      const { status, out, summary } = play(CI_JOURNEYS, { runner });
      assert.equal(status === 0, row[0] === '0', out);
      assert.deepEqual(tablesOf(summary), [[LISTED, [RUN, ...row]]]);
    });
  }
});

// THE RUNNER ITSELF, over a throwaway tree. It only looks whether the engine is there, so an empty file will
// do. A case that Node marks as skipped or still to do was not measured, whatever stands before the mark.
describe('the journey runner takes no marked case for a measured one', () => {
  const RUNNER = readFileSync(new URL('../../runtime/journeys/run.mjs', import.meta.url));
  const LOST = 'runtime/lost.mjs';
  const ABSENT = /^cannot run: runtime\/lost\.mjs absent$/;
  const GAP = { expected: 'not reachable', reason: 'nothing here can reach it' };
  const SKIPS = "test('asked', { skip: true }, () => {});\n";
  const LATER = "test('asked', { todo: true }, () => {});\n";

  /** One case that holds, and beside it the one that is asked about. */
  const ask = (text, { expected = 'measured', reason = '', needs = '', claimed = false } = {}) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'journey-run-')));
    const put = (name, content) => {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), content);
    };
    put('runtime/target/release/aigentry-runtime', '');
    put('runtime/journeys/run.mjs', RUNNER);
    put('runtime/journeys/a.test.mjs', `${ENDS}import test from 'node:test';\ntest('holds', () => {});\n${text}`);
    put('runtime/journeys/cases.tsv', 'case\tfile\texpected\treason when not reachable\tneeds\n'
      + `holds\ta.test.mjs\tmeasured\t\t\nasked\ta.test.mjs\t${expected}\t${reason}\t${needs}\n`);
    if (claimed) put('runtime/journeys/content.tsv', `path\tstate\twhy\n${LOST}\tpresent\tit is not\n`);
    const table = join(root, 'journeys.tsv');
    const got = start(process.execPath, [join(root, 'runtime/journeys/run.mjs'), table],
      { cwd: root, env: { ...process.env, NODE_TEST_CONTEXT: undefined, AIGENTRY_JOURNEY_TREE: undefined } });
    const lines = existsSync(table) ? readFileSync(table, 'utf8').split('\n') : [];
    rmSync(root, { recursive: true, force: true });
    return { status: got.status, out: `${got.stdout}${got.stderr}`, lines };
  };

  for (const [what, text, row, state, reason, exit] of [
    ['a gap that is still there', "test('asked', () => {});\n", GAP, 'not reachable', /^nothing here can reach it$/, 0],
    ['a skipped case', SKIPS, {}, 'fail', /\bSKIP\b/, 1],
    ['a case still to do that held', LATER, {}, 'fail', /\bTODO\b/, 1],
    ['a case still to do that failed', LATER.replace('{}', "{ throw new Error('no'); }"), {}, 'fail', /\bTODO\b/, 1],
    ['a skipped gap', SKIPS, GAP, 'fail', /\bSKIP\b/, 1],
    ['a gap still to do', LATER, GAP, 'fail', /\bTODO\b/, 1],
    ['a skipped case without the file it needs', SKIPS, { needs: LOST }, 'blocked', ABSENT, 0],
    ['a skipped case without a file the tree claims', SKIPS, { needs: LOST, claimed: true }, 'blocked', ABSENT, 1],
  ]) {
    it(`${what}: ${state}, and the runner ends with ${exit}`, () => {
      const { status, out, lines } = ask(text, row);
      assert.equal(status, exit, out);
      const [, holds, asked = '', ...rest] = lines;
      assert.equal(holds, 'holds\ta.test.mjs\tpass\t', out);
      assert.deepEqual(rest, [''], out);
      const cells = asked.split('\t');
      assert.deepEqual([...cells.slice(0, 3), cells.length], ['asked', 'a.test.mjs', state, 4], out);
      assert.match(cells[3], reason);
      const one = (name) => `${Number(state === name)} ${name}`;
      assert.ok(out.includes(`\n2 cases: 1 pass, ${one('fail')}, ${one('blocked')}, ${one('not reachable')}\n`), out);
    });
  }
});

describe('the verdict over one run of node --test', () => {
  const TOOL = new URL('./tap-verdict.mjs', import.meta.url);
  const HEAD = "import test, { describe, it } from 'node:test';\ntest('one', () => {});\n";
  const totals = (change = {}) => Object.entries({ tests: 2, suites: 0, pass: 2, fail: 0, cancelled: 0, skipped: 0, todo: 0, ...change })
    .filter(([, count]) => count !== undefined).map(([name, count]) => `# ${name} ${count}`).join('\n');
  const faults = (status, tap) => verdict(status, tap).faults;
  /** What Node really prints about a file. */
  const judge = (text) => {
    const dir = mkdtempSync(join(tmpdir(), 'tap-verdict-'));
    writeFileSync(join(dir, 'a.test.mjs'), `${ENDS}${text}`);
    const got = start(process.execPath, ['--test', '--test-reporter=tap', join(dir, 'a.test.mjs')],
      { cwd: dir, env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
    rmSync(dir, { recursive: true, force: true });
    return { ...verdict(String(got.status), got.stdout), tap: got.stdout };
  };

  it('accepts a whole run, also one whose names and messages speak of skipping', () => {
    const got = judge(`${HEAD}test('a name with # SKIP and # TODO in it', (t) => t.diagnostic('skipped 3'));\n`
      + "describe('a group', () => { it('two', () => {}); });\n");
    assert.deepEqual(got.faults, [], got.tap);
    assert.equal(got.cases, 3, got.tap);
    assert.deepEqual(got.leftOut, []);
  });

  for (const [what, text, says] of [
    ['a skipped case', "test('x', { skip: true }, () => {});", /1 skipped/],
    ['a case that skips itself', "test('x', (t) => t.skip('later'));", /1 skipped/],
    ['a skipped case inside another', "test('x', async (t) => { await t.test('y', { skip: true }, () => {}); });", /1 skipped/],
    ['a skipped group, which is in no total', "describe('x', { skip: true }, () => { it('y', () => {}); });", /1 left out/],
    ['a case that is still to do, although it passed', "test('x', { todo: true }, () => {});", /1 todo/],
    ['a case that never ends', "test('x', { timeout: 100 }, () => new Promise(() => {}));", /ended with status 1/],
    ['a failed case', "test('x', () => { throw new Error('no'); });", /ended with status 1.*1 fail/],
  ]) {
    it(`refuses ${what}`, () => {
      const got = judge(`${HEAD}${text}\n`);
      assert.match(got.faults.join(', '), says, got.tap);
    });
  }

  it('refuses a file without a case, which Node counts as a case that passed', () => {
    const got = judge('// nothing here\n');
    assert.match(got.faults.join(', '), /1 left out by a mark or an empty file/, got.tap);
  });

  it('refuses a log that is empty or cut off, a run without a case, and a status that is none', () => {
    assert.deepEqual(faults('0', totals()), []);
    assert.match(faults('0', '').join(), /no totals/);
    for (const name of ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo']) {
      assert.match(faults('0', totals({ [name]: undefined })).join(), /no totals/, name);
    }
    assert.match(faults('0', totals({ tests: 0, pass: 0 })).join(), /no case ran/);
    assert.match(faults('0', totals({ pass: 1 })).join(), /1 of 2 cases passed/);
    for (const name of ['fail', 'cancelled', 'skipped', 'todo']) assert.deepEqual(faults('0', totals({ [name]: 1 })), [`1 ${name}`]);
    for (const status of ['1', '7', '', 'x', '00']) assert.equal(faults(status, totals()).length, 1, status);
  });

  it('believes the last total of a name, which is Node\'s own', () => {
    assert.deepEqual(faults('0', `${totals()}\n${totals({ skipped: 1 })}`), ['1 skipped']);
    assert.deepEqual(faults('0', `# skipped 1\n${totals()}`), []);
  });

  it('reads the checkout and the temp folder of the runner, and nothing else', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'tap-verdict-')));
    for (const dir of ['checkout', 'temp', 'other']) {
      mkdirSync(join(root, dir));
      writeFileSync(join(root, dir, 'run.tap'), `${totals()}\n`);
    }
    const ask = (...args) => start(process.execPath, [fileURLToPath(TOOL), ...args], { cwd: join(root, 'checkout'),
      env: { ...process.env, GITHUB_WORKSPACE: join(root, 'checkout'), RUNNER_TEMP: join(root, 'temp') } }).status;
    assert.equal(ask('0', 'run.tap'), 0);
    assert.equal(ask('0', join(root, 'temp', 'run.tap')), 0);
    assert.equal(ask('1', 'run.tap'), 1);
    assert.equal(ask('0', join(root, 'other', 'run.tap')), 3);
    assert.equal(ask('0', 'no-such.tap'), 3);
    for (const args of [[], ['0'], ['', 'run.tap'], ['0', 'run.tap', 'more']]) assert.equal(ask(...args), 2, args.join(' '));
    rmSync(root, { recursive: true, force: true });
  });
});

describe('the roster of Rust test binaries only grows', () => {
  it('it names at least the 75 that were measured, and its own header says how many', () => {
    const text = readFileSync(new URL('./rust-binaries.tsv', import.meta.url), 'utf8');
    const rows = text.split('\n').filter((l) => l.trim() && !/^(#|target\t)/.test(l));
    assert.ok(rows.length >= 75, `${rows.length}`);
    assert.equal(Number(/^# targets: (\d+) /m.exec(text)[1]), rows.length);
  });
});

// THE PIN TABLE IS A RECORD OF THE WORKFLOWS, and a record nothing compares goes stale.
describe('ACTION-PINS.tsv says what the three workflows use', () => {
  const FILES = [['ci', CI], ['ct', CT], ['release', read('release.yml')]];
  const rows = readFileSync(new URL('../ACTION-PINS.tsv', import.meta.url), 'utf8').split('\n')
    .filter((l) => l.trim() && !l.startsWith('#') && !l.startsWith('action\t')).map((l) => l.split('\t'));

  it('every count is the number of uses, file by file', () => {
    for (const [action, , , commit, counts] of rows) {
      const used = FILES.map(([name, text]) => [name, text.split(`uses: ${action}@${commit}`).length - 1]);
      const said = `${used.map(([name, n]) => `${name} ${n}`).join(' + ')} = ${used.reduce((sum, [, n]) => sum + n, 0)}`;
      assert.equal(counts.replace(/ \(.*$/, ''), said, action);
    }
  });

  it("and every other use is main's own, by its major tag", () => {
    const pinned = rows.map(([action, , , commit]) => `${action}@${commit}`);
    for (const [name, text] of FILES) {
      const rest = [...text.matchAll(/uses: (actions\/\S+)/g)].map((m) => m[1]).filter((u) => !pinned.includes(u)).sort();
      assert.deepEqual(rest, name !== 'ci' ? [] : ['actions/checkout@v4', 'actions/checkout@v4',
        'actions/setup-node@v4', 'actions/setup-node@v4'], name);
    }
  });
});

// THREE WORKBENCH SUITES COMPARE THIS TREE WITH FOUR OLDER RELEASES, which are rebuilt at run time.
// Without the folders those cases have nothing to read, so the job must not reach them.
describe('the workbench suites read archived releases that are there and checked', () => {
  const TOOL = '.github/fixtures/readers/stage.mjs';
  const VARIABLES = ['AIGENTRY_TEST_READY46', 'AIGENTRY_TEST_READY47', 'AIGENTRY_TEST_READY49', 'AIGENTRY_TEST_FALLBACK'];
  const job = readJobs(CI).find((j) => j.name === 'workbench');
  const build = job.steps.findIndex((s) => s.run.trim() === `node ${TOOL} "$RUNNER_TEMP/readers" >> "$GITHUB_ENV"`);
  const suites = job.steps.findIndex((s) => runsTests(s));

  it('every job that runs the suites of tests/ is this one', () => {
    const jobs = BOTH.flatMap(([file, text]) => readJobs(text)
      .filter((j) => j.steps.some((s) => s.run.includes('=(tests/*.test.mjs)'))).map((j) => `${file} ${j.name}`));
    assert.deepEqual(jobs, ['ci.yml workbench']);
    const elsewhere = readFileSync(new URL('./product-entry.txt', import.meta.url), 'utf8').split('\n');
    for (const suite of ['release-module-closure', 'reversible-update', 'reader-roundtrip']) {
      assert.equal(elsewhere.includes(`tests/${suite}.test.mjs`), false, suite);
    }
  });

  it('they are rebuilt before the suites, and a failure there stops the job', () => {
    assert.ok(build !== -1 && build < suites, `rebuilt at step ${build + 1}, suites at ${suites + 1}`);
    // The shell the job names runs with -e, so the status of the tool is the status of its step.
    const body = CI.slice(CI.indexOf('\n  workbench:\n'), CI.indexOf('\n  compat:\n'));
    assert.match(body, /\n {4}defaults:\n {6}run:\n {8}shell: bash\n/);
    for (const step of [job.steps[build], job.steps[suites]]) {
      for (const key of ['if', 'continue-on-error', 'shell']) assert.equal(step[key], undefined, `${step.name}: ${key}`);
    }
  });

  it('they are checked again in the step of the suites, which needs all four by name', () => {
    const lines = job.steps[suites].run.trim().split('\n');
    const check = lines.indexOf(`node ${TOOL} --check "$RUNNER_TEMP/readers" > "$RUNNER_TEMP/readers.env"`);
    assert.notEqual(check, -1);
    assert.equal(lines[check + 1], `for name in ${VARIABLES.join(' ')}; do`);
    assert.equal(lines[check + 2], 'grep -qxF "$name=${!name:-}" "$RUNNER_TEMP/readers.env" || { echo "$name does not name its archived reader"; exit 1; }');
    assert.equal(lines[check + 3], 'done');
    assert.equal(lines[check + 4], 'status=0');
    assert.match(lines[check + 5], /^node --test /);
    assert.match(lines[check + 6], /^node \.github\/ci\/tap-verdict\.mjs /);
    assert.equal(lines.length, check + 7);
    assert.equal(lines.some((line) => /\bset \+/.test(line)), false);
  });

  it('the table requires the list and every file it is rebuilt from', () => {
    const row = readExpectations(readFileSync(new URL('./expected-content.tsv', import.meta.url), 'utf8'))
      .find((r) => r.piece === 'archived-readers');
    assert.equal(row.state, 'landed');
    assert.equal(row.marker, '.github/fixtures/readers/releases.tsv');
    assert.equal(row.dir, '.github/fixtures/readers/sources');
    const digests = readFileSync(new URL('../fixtures/readers/releases.tsv', import.meta.url), 'utf8').match(/\b[0-9a-f]{64}\b/g);
    assert.equal(row.minFiles, new Set(digests).size);
  });
});

// WHAT A WHOLE RUN PRINTS, made up from the numbers in evidence.mjs: the names of the cases of one
// suite, and the line four of the suites add on Windows.
const STORE = 'store-characterization.test.mjs';
const LEGACY = 'legacy.test.mjs';
const times = (count, name) => Array.from({ length: count }, (_, i) => name(i));
const namesOf = (suite, platform) => {
  const count = CASES[suite][platform === 'win32' ? 1 : 0];
  if (platform !== 'win32' || !EVIDENCE[suite]) return times(count, (i) => `case ${i}`);
  const { name, native, modelled } = EVIDENCE[suite];
  return [
    ...times(modelled.cases, (i) => `case ${i} [POSIX model]`),
    ...times(native.cases, (i) => `WIN-NATIVE ${name}: ${i}`),
    `WIN-LEDGER ${name}: all ran`,
    ...times(count - modelled.cases - native.cases - 1, (i) => `plain ${i}`),
  ];
};
const eventOf = (suite, change = {}) => {
  const { name, native, modelled } = EVIDENCE[suite];
  return { schema: 1, suite: name, complete: true, native, modelled, directoryFlushes: { refused: 2, accepted: 0 }, ...change };
};
const say = (value) => `compat-windows-evidence ${JSON.stringify(value)}`;
const eventsOf = (suite, platform) => (platform === 'win32' && EVIDENCE[suite] ? [say(eventOf(suite))] : []);

// THE RUNNER'S EXIT STATUS IS THE VERDICT OF FOUR JOBS. What it must refuse is held here, over a
// throwaway copy whose suites have the real names and numbers and nothing else: no fixture, no
// engine, no network.
describe('the compat runner accepts a whole run and nothing less', () => {
  const COMPAT = new URL('../../runtime/compat/', import.meta.url);
  const SUITES = Object.keys(CASES);
  const rowOf = (suite) => `${suite}\tsuite\t-\t`;
  const names = (suite) => namesOf(suite, process.platform);
  const file = (cases, more = '', events = []) => `${ENDS}import test from 'node:test';\n`
    + `for (const name of ${JSON.stringify(cases)}) test(name, () => {});\n`
    + `for (const line of ${JSON.stringify(events)}) console.log(line);\n${more}\n`;

  /** A whole run, but for `files` (null takes a suite away) and `rows`. */
  const run = (files = {}, rows = SUITES.map(rowOf)) => {
    const dir = mkdtempSync(join(tmpdir(), 'compat-runner-'));
    const put = (at, text) => {
      mkdirSync(dirname(join(dir, at)), { recursive: true });
      writeFileSync(join(dir, at), text);
    };
    put('compat/suites.tsv', `${['path\tkind\trequires\tnote', ...rows].join('\n')}\n`);
    for (const f of ['run.mjs', 'suites.mjs', 'evidence.mjs', 'support/windows-evidence.tsv']) put(`compat/${f}`, readFileSync(new URL(f, COMPAT)));
    const whole = Object.fromEntries(SUITES.map((suite) => [suite, file(names(suite), '', eventsOf(suite, process.platform))]));
    for (const [name, text] of Object.entries({ ...whole, ...files })) if (text !== null) put(`compat/${name}`, text);
    for (const sub of ['hub', 'work']) mkdirSync(join(dir, 'root', sub), { recursive: true });
    // Inside a test file Node refuses to start a second test run, unless this variable is gone.
    const got = start(process.execPath, [join(dir, 'compat', 'run.mjs'), join(dir, 'root')],
      { env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
    rmSync(dir, { recursive: true, force: true });
    return got;
  };

  it('accepts a run in which every suite has its number of cases, and prints the totals of all', () => {
    const got = run();
    assert.equal(got.status, 0, got.stderr);
    const all = ALL_CASES[process.platform === 'win32' ? 1 : 0];
    // The summary reads the first line of a name at the left margin.
    assert.equal(/^# tests (\d+)$/m.exec(got.stdout)[1], String(all));
    assert.equal(/^# pass (\d+)$/m.exec(got.stdout)[1], String(all));
    for (const suite of SUITES) assert.match(got.stdout, new RegExp(`^ok \\d+ - ${suite}$`, 'm'));
  });

  it('refuses a run without one of the suites, although its row is gone with it', () => {
    const got = run({ 'recovery.test.mjs': null }, SUITES.filter((suite) => suite !== 'recovery.test.mjs').map(rowOf));
    assert.equal(got.status, 3, got.stderr);
    assert.match(got.stderr, /recovery\.test\.mjs: it ran 0 times/);
    assert.match(got.stderr, /not a whole run: /);
  });

  it('refuses a suite that is one case short, although every case it ran passed', () => {
    const got = run({ [LEGACY]: file(names(LEGACY).slice(1)) });
    assert.equal(got.status, 3, got.stderr);
    assert.match(got.stderr, /legacy\.test\.mjs: 32 cases and 32 passed, a whole run has 33/);
  });

  it('refuses a case that went from one suite to another, although the total is right', () => {
    const got = run({ [LEGACY]: file(names(LEGACY).slice(1)), 'portability.test.mjs': file([...names('portability.test.mjs'), 'one more']) });
    assert.equal(got.status, 3, got.stderr);
    assert.match(got.stderr, /legacy\.test\.mjs: 32 cases/);
    assert.match(got.stderr, /portability\.test\.mjs: 8 cases/);
    assert.doesNotMatch(got.stderr, /cases in all/);
  });

  it('refuses a skipped case, also beside the full number of passes, and names it', () => {
    for (const cases of [names(LEGACY).slice(1), names(LEGACY)]) {
      const got = run({ [LEGACY]: file(cases, "test('left out', { skip: 'no fixture' }, () => {});") });
      assert.equal(got.status, 3, got.stderr);
      assert.match(got.stderr, /legacy\.test\.mjs: 1 skipped/);
      assert.match(got.stderr, /did not run: legacy\.test\.mjs: .*left out/);
    }
  });

  it('refuses a failing case with the status of the test run', () => {
    const got = run({ [LEGACY]: file(names(LEGACY).slice(1), "test('broken', () => { throw new Error('no'); });") });
    assert.equal(got.status, 1, got.stderr);
    assert.match(got.stderr, /FAILED legacy\.test\.mjs/);
    assert.match(got.stdout, /^not ok \d+ - legacy\.test\.mjs$/m);
  });

  it('refuses a suite whose root is not there', () => {
    const got = run({}, SUITES.map((suite) => (suite === LEGACY ? `${suite}\tsuite\tAIGENTRY_NO_SUCH_ROOT:x\tno root` : rowOf(suite))));
    assert.equal(got.status, 3, got.stderr);
    assert.match(got.stderr, /BLOCKED legacy\.test\.mjs/);
  });

  it('refuses a declared suite that is gone, and a nested one nobody declared', () => {
    const gone = run({ [LEGACY]: null });
    assert.equal(gone.status, 4, gone.stderr);
    assert.match(gone.stderr, /MISSING legacy\.test\.mjs/);
    const extra = run({ 'deep/c.test.mjs': file(['a case']) });
    assert.equal(extra.status, 4, extra.stderr);
    assert.match(extra.stderr, /UNDECLARED deep\/c\.test\.mjs/);
  });

  it('refuses the evidence of Windows where it does not belong, although every case passed', () => {
    const got = run({ [LEGACY]: file([...names(LEGACY).slice(1), 'WIN-NATIVE store: said here']) });
    assert.equal(got.status, 3, got.stderr);
    assert.match(got.stderr, /legacy\.test\.mjs: (a line only Windows may print: .*WIN-NATIVE store|1 passed WIN-NATIVE cases)/);
  });
});

// THE NUMBERS. What a run prints and what the repository lists can lose the same check in the same
// commit and still agree, so evidence.mjs holds every number by itself and these cases hold it to
// the ones it was accepted with.
describe('the numbers of a whole run stand by themselves', () => {
  const COMPAT = new URL('../../runtime/compat/', import.meta.url);
  const source = readFileSync(new URL('evidence.mjs', COMPAT), 'utf8');

  it('there are 334 cases on macOS and Linux and 360 on Windows, and they add up', () => {
    assert.deepEqual(ALL_CASES, [334, 360]);
    for (const column of [0, 1]) {
      assert.equal(Object.values(CASES).reduce((sum, counts) => sum + counts[column], 0), ALL_CASES[column]);
    }
    assert.deepEqual(CASES['http/u21-admission.test.mjs'], [16, 16]);
  });

  it('no suite has fewer than it was accepted with', () => {
    const ACCEPTED = { [LEGACY]: 33, 'portability.test.mjs': 7, 'recovery.test.mjs': 5, [STORE]: 123,
      'surfaces.test.mjs': 17, 'telepty-compat.test.mjs': 36, 'telepty-plan-cli.test.mjs': 13, 'http/handler.test.mjs': 44,
      'http/u21-admission.test.mjs': 16, 'mcp/aigentry-mcp.test.mjs': 13, 'sdk/exports.test.mjs': 9, 'sdk/logger.test.mjs': 9,
      'stdio/mcp-stdio.test.mjs': 9 };
    for (const [suite, least] of Object.entries(ACCEPTED)) assert.ok(CASES[suite]?.[0] >= least, suite);
  });

  it('Windows has more by its native cases, a model case and a ledger, in four suites', () => {
    for (const [suite, [posix, windows]] of Object.entries(CASES)) {
      assert.equal(windows - posix, EVIDENCE[suite] ? EVIDENCE[suite].native.cases + 2 : 0, suite);
    }
    const least = { store: [5, 17, 124, 14], http: [5, 17, 39, 3], surfaces: [4, 14, 5, 2], recovery: [4, 14, 6, 3] };
    assert.deepEqual(Object.values(EVIDENCE).map(({ name }) => name).sort(), Object.keys(least).sort());
    for (const { name, native, modelled } of Object.values(EVIDENCE)) {
      const counts = [native.cases, native.checks, modelled.cases, modelled.checks];
      assert.ok(counts.every((count, i) => count >= least[name][i]), `${name}: ${counts}`);
    }
  });

  it('they are written there and read from nowhere', () => {
    assert.deepEqual([...source.matchAll(/\bfrom '([^']+)'/g)].map(([, from]) => from), ['node:util']);
    assert.doesNotMatch(source, /\bimport\s*\(|\brequire\s*\(|\bprocess\./);
  });

  it('the table of suites names the same ones, all of a kind that runs, and each is there', () => {
    const rows = readFileSync(new URL('suites.tsv', COMPAT), 'utf8').trim().split('\n').slice(1).map((l) => l.split('\t'));
    assert.deepEqual(rows.map(([suite]) => suite).sort(), Object.keys(CASES).sort());
    assert.deepEqual(rows.filter(([, kind]) => kind !== 'suite'), []);
    for (const [suite] of rows) assert.ok(existsSync(new URL(suite, COMPAT)), suite);
  });

  it('the committed list of Windows checks adds up to them', () => {
    const found = listed(readFileSync(new URL('support/windows-evidence.tsv', COMPAT), 'utf8'));
    assert.deepEqual(found, Object.fromEntries(Object.values(EVIDENCE).map(({ name, native, modelled }) => [name, { native, modelled }])));
  });
});

// WINDOWS RUNS THE CAPTURED CODE OVER A POSIX MODEL, and a plain count of passes would hide that.
// The suites print what Windows itself answered; these cases hold the runner to reading it, over
// text, because no Windows host runs this file.
describe('a run is whole only with the evidence of its platform', () => {
  const tapOf = (names, events) => ['TAP version 13', ...names.map((name, i) => `ok ${i + 1} - ${name}`),
    ...events.map((line) => `    # ${line}`), `1..${names.length}`,
    ...Object.entries({ tests: names.length, suites: 0, pass: names.length, fail: 0, cancelled: 0, skipped: 0, todo: 0 })
      .map(([name, count]) => `# ${name} ${count}`)].join('\n');
  const whole = (platform) => Object.keys(CASES).map((suite) => ({ suite, tap: tapOf(namesOf(suite, platform), eventsOf(suite, platform)) }));
  const WINDOWS = whole('win32');
  const listOf = (change = {}) => ['suite\tevidence\tunit\tid\tcount\ta pass shows',
    ...Object.values({ ...EVIDENCE, ...change }).filter(Boolean).flatMap(({ name, ...both }) => ['native', 'modelled'].flatMap((evidence) =>
      ['case', 'check'].map((unit) => [name, evidence, unit, 'x', both[evidence][`${unit}s`], ''].join('\t'))))].join('\n');
  const ask = (results, { platform = 'win32', list = listOf() } = {}) => judge({ platform, results, list }).problems;
  const swap = (results, suite, tap) => results.map((one) => (one.suite === suite ? { suite, tap } : one));
  /** The whole Windows run with one line of the store suite replaced. */
  const instead = (find, ...by) => {
    const lines = WINDOWS.find(({ suite }) => suite === STORE).tap.split('\n');
    const at = lines.findIndex((line) => line.includes(find));
    assert.notEqual(at, -1, find);
    return swap(WINDOWS, STORE, [...lines.slice(0, at), ...by, ...lines.slice(at + 1)].join('\n'));
  };
  const line = (change) => `    # ${say(eventOf(STORE, change))}`;
  const event = (...by) => instead('compat-windows-evidence', ...by);

  it('accepts all of it, and reports what Windows answered apart from the model', () => {
    const { problems, summary } = judge({ platform: 'win32', results: WINDOWS, list: listOf() });
    assert.deepEqual(problems, []);
    assert.equal(summary, 'Windows itself: 18 cases, 62 checks. POSIX model: 174 cases, 22 checks');
    for (const platform of ['darwin', 'linux']) {
      assert.deepEqual(judge({ platform, results: whole(platform) }), { problems: [], summary: '' });
    }
  });

  it('refuses the numbers of one platform on the other, a run without evidence and a run without its list', () => {
    assert.ok(ask(whole('linux')).length >= 4);
    assert.ok(ask(WINDOWS, { platform: 'linux' }).length >= 4);
    assert.equal(ask(WINDOWS, { list: '' }).length, 4);
    assert.ok(ask([]).length >= Object.keys(CASES).length);
  });

  // The two holes a check without numbers of its own has: everything that could object is gone.
  it('refuses a check that is gone from the event and from the list alike', () => {
    for (const [evidence, unit] of [['native', 'checks'], ['modelled', 'checks']]) {
      const fewer = { ...EVIDENCE[STORE][evidence], [unit]: EVIDENCE[STORE][evidence][unit] - 1 };
      const problems = ask(event(line({ [evidence]: fewer })), { list: listOf({ [STORE]: { ...EVIDENCE[STORE], [evidence]: fewer } }) });
      assert.equal(problems.length, 2, problems.join('\n'));
    }
  });

  it('refuses a native case that is gone from the event, the list, the names and the totals alike', () => {
    const native = { ...EVIDENCE[STORE].native, cases: EVIDENCE[STORE].native.cases - 1 };
    const names = namesOf(STORE, 'win32').filter((name) => name !== 'WIN-NATIVE store: 0');
    const results = swap(WINDOWS, STORE, tapOf(names, [say(eventOf(STORE, { native }))]));
    const problems = ask(results, { list: listOf({ [STORE]: { ...EVIDENCE[STORE], native } }) }).join('\n');
    assert.match(problems, /store-characterization\.test\.mjs: 129 cases and 129 passed, a whole run has 130/);
    assert.match(problems, /359 cases in all, a whole run has 360/);
    assert.match(problems, /4 passed WIN-NATIVE cases, a whole run has 5/);
  });

  it('refuses a run without a suite, whose rows are gone from the list as well, and one that ran twice', () => {
    for (const platform of ['win32', 'darwin', 'linux']) {
      for (const suite of Object.keys(CASES)) {
        const without = whole(platform).filter((one) => one.suite !== suite);
        assert.match(ask(without, { platform, list: listOf({ [suite]: undefined }) }).join('\n'), new RegExp(`${suite}: it ran 0 times`), platform);
        const twice = [...whole(platform), whole(platform).find((one) => one.suite === suite)];
        assert.match(ask(twice, { platform }).join('\n'), new RegExp(`${suite}: it ran 2 times`), platform);
      }
    }
  });

  it('refuses one case fewer or more in any suite, and one that changed its suite', () => {
    for (const platform of ['win32', 'darwin', 'linux']) {
      const other = (suite) => (suite === LEGACY ? 'portability.test.mjs' : LEGACY);
      for (const suite of Object.keys(CASES)) {
        const names = namesOf(suite, platform);
        const less = swap(whole(platform), suite, tapOf(names.slice(0, -1), eventsOf(suite, platform)));
        const more = swap(whole(platform), suite, tapOf([...names, 'one more'], eventsOf(suite, platform)));
        const moved = swap(less, other(suite), tapOf([...namesOf(other(suite), platform), 'one more'], []));
        for (const results of [less, more, moved]) assert.ok(ask(results, { platform }).some((problem) => problem.startsWith(`${suite}: `)), `${platform} ${suite}`);
      }
    }
  });

  it('refuses a suite nobody wrote a number for, and totals that are not zero or not there', () => {
    assert.ok(ask([...WINDOWS, { suite: 'new.test.mjs', tap: tapOf(['a case'], []) }]).some((problem) => /new\.test\.mjs: .*no number/.test(problem)));
    for (const name of ['fail', 'cancelled', 'skipped', 'todo']) {
      assert.deepEqual(ask(instead(`# ${name} 0`, `# ${name} 1`)), [`${STORE}: 1 ${name}`]);
      assert.deepEqual(ask(instead(`# ${name} 0`)), [`${STORE}: NaN ${name}`]);
    }
    for (const name of ['tests', 'pass']) assert.ok(ask(instead(`# ${name} 130`)).length > 0, name);
  });

  const { native, modelled } = EVIDENCE[STORE];
  for (const [what, results] of [
    ['a suite without its line', event()],
    ['a line printed twice', event(line(), line())],
    ['a line nobody can read', event('# compat-windows-evidence {"suite":"store"')],
    ['a line that is no object', event(`# ${say(null)}`)],
    ['a line for another suite', event(line({ suite: 'http' }))],
    ['a line in a suite that has none', swap(WINDOWS, LEGACY, tapOf(namesOf(LEGACY, 'win32'), [say(eventOf(STORE))]))],
    ['another schema', event(line({ schema: 2 }))],
    ['a ledger that is not complete', event(line({ complete: false }))],
    ['a word in place of complete', event(line({ complete: 'true' }))],
    ['one native case too few', event(line({ native: { ...native, cases: native.cases - 1 } }))],
    ['one native check too many', event(line({ native: { ...native, checks: native.checks + 1 } }))],
    ['one modelled check too few', event(line({ modelled: { ...modelled, checks: modelled.checks - 1 } }))],
    ['model cases counted as native', event(line({ native: modelled, modelled: native }))],
    ['a directory flush that was accepted', event(line({ directoryFlushes: { refused: 2, accepted: 1 } }))],
    ['no directory flush at all', event(line({ directoryFlushes: { refused: 0, accepted: 0 } }))],
    ['no word about flushes', event(line({ directoryFlushes: undefined }))],
    ['a model case that did not run', instead('case 0 [POSIX model]')],
    ['a model case that was skipped', instead('case 0 [POSIX model]', 'ok 1 - case 0 [POSIX model] # SKIP')],
    ['a model case that failed', instead('case 0 [POSIX model]', 'not ok 1 - case 0 [POSIX model]')],
    ['a native case that did not run', instead('WIN-NATIVE store: 0')],
    ['a native case that failed', instead('WIN-NATIVE store: 0', 'not ok 1 - WIN-NATIVE store: 0')],
    ['a ledger that did not run', instead('WIN-LEDGER store')],
  ]) {
    it(`refuses ${what}`, () => assert.notDeepEqual(ask(results), []));
  }

  it('asks nothing of macOS and Linux but the numbers, and that none of it is there', () => {
    for (const platform of ['darwin', 'linux']) {
      for (const text of ['# compat-platform-model {}', 'ok 1 - a case [POSIX model]', 'ok 1 - WIN-NATIVE store: x',
        'ok 1 - WIN-MODEL store: x', 'ok 1 - WIN-LEDGER store: x', `    # ${say(eventOf(STORE))}`]) {
        const results = whole(platform).map((one) => (one.suite === STORE ? { ...one, tap: `${text}\n${one.tap}` } : one));
        assert.equal(ask(results, { platform, list: '' }).length, 1, `${platform}: ${text}`);
      }
    }
  });
});
