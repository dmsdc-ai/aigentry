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
import { readFileSync } from 'node:fs';
import { readJobs, buildsEngine, runsTests, sameRecipeClaims, setsTempRoot, needsEngine } from './workflow-read.mjs';
import { readExpectations } from './content-gate.mjs';

const read = (f) => readFileSync(new URL(`../workflows/${f}`, import.meta.url), 'utf8');
const CI = read('ci.yml');
const CT = read('ct.yml');
const BOTH = [['ci.yml', CI], ['ct.yml', CT]];

describe('the parser reads the workflow as jobs and ordered steps', () => {
  it('finds the jobs ci.yml declares, in file order', () => {
    const names = readJobs(CI).map((j) => j.name);
    assert.ok(names.includes('rust'), names.join(', '));
    assert.ok(names.includes('node-v6'));
    assert.ok(names.includes('gate'));
  });

  it('reads a job env block as keys', () => {
    const node = readJobs(CI).find((j) => j.name === 'node-v6');
    assert.deepEqual(Object.keys(node.env), ['AIGENTRY_SAFE_SCRATCH']);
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

  it('and the predicate selects node-v6, which names no engine variable', () => {
    const node = readJobs(CI).find((j) => j.name === 'node-v6');
    assert.deepEqual(Object.keys(node.env), ['AIGENTRY_SAFE_SCRATCH']);
    // Asked of the job WITHOUT its build steps, so the answer comes from what the job reads,
    // not from the build the rule is there to require in the first place.
    const stripped = { name: node.name, env: node.env, steps: node.steps.filter((s) => !buildsEngine({ steps: [s] })) };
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
// with a precheck demanding five fixture roots; two of them (pty, ptymcp) have never been in
// the tree, and their publication is an open question for their owner. The precheck exited 1,
// so NO CASE RAN on any leg, and the log upload — which sits after it — found no ct-logs
// directory and reported "No files were found with the provided path". A leg that runs nothing
// and uploads nothing is the least informative red there is.
//
// runtime/compat/run.mjs already does the right thing: it requires hub and work only, names
// the suites whose fixture is withheld, excludes them, says they did not run and are not
// counted as passing, and refuses to report success if zero cases ran. The job uses it.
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
