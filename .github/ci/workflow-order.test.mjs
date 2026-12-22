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
import { readJobs, buildsEngine, runsTests, sameRecipeClaims } from './workflow-read.mjs';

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

  it('and every job that runs tests needing the engine builds it at all', () => {
    for (const [file, text] of BOTH) {
      for (const job of readJobs(text)) {
        const needs = job.steps.some((s) => runsTests(s));
        const says = Object.keys(job.env).includes('AIGENTRY_RUNTIME_BIN') || job.name === 'rust';
        if (!needs || !says) continue;
        assert.ok(buildsEngine(job), `${file}: ${job.name} runs tests that read the engine and never builds it`);
      }
    }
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
  it('and nothing hands the test step a private temp directory, which would hide the defect', () => {
    for (const s of rust.steps) {
      assert.equal(/\bTMPDIR=|\bTMPDIR:/.test(s.run || ''), false, `${s.name} sets TMPDIR`);
    }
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

  it('and a job whose build is moved after its tests is caught', () => {
    const rust = readJobs(CI).find((j) => j.name === 'rust');
    const steps = rust.steps.slice();
    const build = steps.findIndex((s) => buildsEngine({ steps: [s] }));
    const [moved] = steps.splice(build, 1);
    steps.push(moved);
    const test = steps.findIndex((s) => runsTests(s));
    assert.ok(steps.findIndex((s) => buildsEngine({ steps: [s] })) > test,
      'the reversal the first hosted run measured is not even detectable');
  });
});
