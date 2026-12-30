// Cases for the gate's fourth argument: a run is judged for the jobs its own workflow owns.
//
// The rows name jobs of ci.yml and of ct.yml, and a run holds the conclusions of one of them.
// Everything here is read from the committed rows and the committed workflow files. The rows
// are taken as landed, whatever state they are in today, because a landed row is what makes a
// job owed. Every refusal below changes one thing of a run that passes.
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// As a namespace: a gate without these exports then fails case by case, not at load.
import * as contentGate from './content-gate.mjs';
import { readJobs } from './workflow-read.mjs';

const { cli, declaredJobs, gate, readExpectations, WORKFLOW_JOBS } = contentGate;

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
const FILES = { 'ci.yml': read('../workflows/ci.yml'), 'ct.yml': read('../workflows/ct.yml') };
const BOTH = Object.keys(FILES);
const other = (which) => BOTH.find((name) => name !== which);

const LANDED = readExpectations(read('./expected-content.tsv')).map((r) => ({ ...r, state: 'landed', expiry: null }));
const PRESENT = Object.fromEntries(LANDED.map((r) => [r.piece, true]));
const NAMED_BY_A_ROW = new Set(LANDED.flatMap((r) => r.jobs));
const TODAY = '2026-12-30';

// The jobs a run holds conclusions for: what the `gate` job of that file really waits for.
const needsOfGate = (text) => {
  const job = text.slice(text.indexOf('\n  gate:\n'));
  const inline = /\n {4}needs: \[([^\]]+)\]/.exec(job);
  if (inline) return inline[1].split(',').map((name) => name.trim());
  return /\n {4}needs:\n((?: {6}- .+\n)+)/.exec(job)[1].trim().split('\n').map((line) => line.replace(/^\s*- /, '').trim());
};
const green = (which) => Object.fromEntries(needsOfGate(FILES[which]).map((job) => [job, 'success']));
const lacking = (object, key) => Object.fromEntries(Object.entries(object).filter(([name]) => name !== key));

const judge = (which, change = {}) => gate({
  expected: LANDED, flags: PRESENT, today: TODAY, jobs: green(which), workflow: which, workflows: FILES, ...change,
});
const passes = (verdict) => assert.equal(verdict.ok, true, verdict.problems.join('\n'));
const refuses = (verdict, wording) => {
  assert.equal(verdict.ok, false, `accepted, but must be refused for: ${wording}`);
  assert.ok(verdict.problems.some((problem) => wording.test(problem)), `${wording} is not among:\n${verdict.problems.join('\n')}`);
};

// One workflow file with one job cut out of it, everything else as committed.
const withoutJob = (text, job) => {
  const lines = text.split('\n');
  const from = lines.indexOf(`  ${job}:`);
  assert.notEqual(from, -1, `${job} is not in the file this case cuts it from`);
  let to = from + 1;
  while (to < lines.length && !/^ {2}[A-Za-z0-9_-]+:\s*$/.test(lines[to])) to += 1;
  return [...lines.slice(0, from), ...lines.slice(to)].join('\n');
};

describe('a run is judged for the jobs its own workflow owns', () => {
  for (const which of BOTH) {
    it(`${which}: every job it waits for succeeded and all content landed, so it passes`, () => {
      passes(judge(which));
    });

    it(`${which}: the same run in the raw toJSON(needs) shape passes too`, () => {
      const raw = Object.fromEntries(Object.keys(green(which)).map((job) => [job, { result: 'success', outputs: {} }]));
      passes(judge(which, { jobs: raw }));
    });

    it(`${which}: the table says which workflow answers for the jobs that are not judged here`, () => {
      const { table } = judge(which);
      for (const job of NAMED_BY_A_ROW) {
        const own = needsOfGate(FILES[which]).includes(job);
        assert.ok(table.includes(own ? `${job}=success` : `${job}: asked in ${other(which)}`), `${job} in\n${table}`);
      }
    });
  }

  // THE DEFECT, kept as a case. A call that names no workflow still owes every job of every
  // row, so a run in which nothing is wrong is refused for the other workflow's jobs.
  const FOREIGN = {
    'ci.yml': ['acceptance', 'compat-all', 'flake'],
    'ct.yml': ['compat', 'node-v6', 'product-entry', 'workbench'],
  };
  for (const which of BOTH) {
    it(`${which}: with no workflow named the same run is refused, for exactly the foreign jobs`, () => {
      const verdict = gate({ expected: LANDED, flags: PRESENT, today: TODAY, jobs: green(which) });
      assert.equal(verdict.ok, false);
      const asked = verdict.problems.map((problem) => /is landed but job (\S+) concluded \(nothing\)/.exec(problem)?.[1]);
      assert.deepEqual(asked.sort(), FOREIGN[which]);
    });
  }
});

describe('the written job set and the two files say the same', () => {
  for (const which of BOTH) {
    it(`${which}: declares exactly the jobs written for it, and its gate waits for all of them`, () => {
      const written = [...WORKFLOW_JOBS[which]].sort();
      assert.deepEqual(declaredJobs(FILES[which]).sort(), written);
      assert.deepEqual([...needsOfGate(FILES[which]), 'gate'].sort(), written);
    });
  }

  it('is frozen, so nothing that is imported can shrink it', () => {
    assert.throws(() => { WORKFLOW_JOBS['ci.yml'] = []; }, TypeError);
    for (const which of BOTH) assert.throws(() => WORKFLOW_JOBS[which].pop(), TypeError);
  });

  it('leaves no job of any row without a workflow that asks for it', () => {
    const owned = new Set(Object.values(WORKFLOW_JOBS).flat());
    assert.deepEqual([...NAMED_BY_A_ROW].filter((job) => !owned.has(job)), []);
  });

  it('leaves no job unasked: a row names it, or the workflow requires it by its nature', () => {
    for (const which of BOTH) {
      const step = /content-gate\.mjs required "\$RUNNER_TEMP\/needs\.json" (.+)/.exec(FILES[which])[1].trim().split(/\s+/);
      const unasked = needsOfGate(FILES[which]).filter((job) => !NAMED_BY_A_ROW.has(job) && !step.includes(job));
      assert.deepEqual(unasked, [], which);
    }
  });

  it('asks both workflows for the jobs both declare', () => {
    const shared = WORKFLOW_JOBS['ci.yml'].filter((job) => WORKFLOW_JOBS['ct.yml'].includes(job) && NAMED_BY_A_ROW.has(job));
    assert.deepEqual([...shared].sort(), ['compat-nested', 'journeys']);
    for (const job of shared) {
      for (const which of BOTH) refuses(judge(which, { jobs: { ...green(which), [job]: 'skipped' } }), new RegExp(`job ${job} concluded skipped`));
    }
  });
});

// A BRANCH RULE KNOWS A CHECK BY THE NAME IT SHOWS. Both files showed `gate`, so a rule could not
// tell a finished CI from a CT that still ran. The ids stay as they are: `needs`, the rows and the
// gate itself go by them.
describe('the two required checks can be told apart', () => {
  const gateOf = (text) => readJobs(text).find((job) => job.name === 'gate').displayName;

  it('each gate keeps its id and shows a name of its own', () => {
    assert.deepEqual(BOTH.map((which) => gateOf(FILES[which])), ['CI gate', 'CT gate']);
  });

  it('every other job shows its id, which is the name it was known by', () => {
    for (const which of BOTH) {
      for (const job of readJobs(FILES[which])) if (job.name !== 'gate') assert.equal(job.displayName, job.name, which);
    }
  });

  it('the reader finds the id of every job, whatever name it shows', () => {
    for (const which of BOTH) assert.deepEqual(readJobs(FILES[which]).map((job) => job.name).sort(), [...WORKFLOW_JOBS[which]].sort(), which);
  });

  it('a gate that loses its name shows the id again, in both files alike', () => {
    const plain = (text) => text.replace(/^ {4}name: C[IT] gate\n/m, '');
    assert.deepEqual(BOTH.map((which) => gateOf(plain(FILES[which]))), ['gate', 'gate']);
  });

  it('a name is read with and without quotes, and never taken from a step', () => {
    const seen = (line) => {
      const [job] = readJobs(`jobs:\n  a-job:\n${line}    runs-on: ubuntu-latest\n    steps:\n      - name: a step\n        run: true\n`);
      return [job.name, job.displayName, job.steps[0].name];
    };
    for (const line of ['    name: Shown\n', "    name: 'Shown'\n", '    name: "Shown"\n']) assert.deepEqual(seen(line), ['a-job', 'Shown', 'a step'], line);
    assert.deepEqual(seen(''), ['a-job', 'a-job', 'a step']);
  });
});

describe('a job that did not succeed is never passed over', () => {
  for (const which of BOTH) {
    for (const job of needsOfGate(FILES[which])) {
      it(`${which}: ${job} missing from the conclusions`, () => {
        refuses(judge(which, { jobs: lacking(green(which), job) }), new RegExp(`${which} owns job ${job}, but this run holds no conclusion`));
      });

      // The hole a gate that asks the workflow file alone would have: delete the job from the
      // file as well, and nothing is left that remembers it.
      it(`${which}: ${job} missing from the conclusions AND deleted from the workflow file`, () => {
        const workflows = { ...FILES, [which]: withoutJob(FILES[which], job) };
        const verdict = judge(which, { jobs: lacking(green(which), job), workflows });
        refuses(verdict, new RegExp(`${which} no longer declares job ${job},`));
        refuses(verdict, new RegExp(`${which} owns job ${job}, but this run holds no conclusion`));
      });

      it(`${which}: ${job} missing from the conclusions, the workflow file and every row`, () => {
        const workflows = { ...FILES, [which]: withoutJob(FILES[which], job) };
        const expected = LANDED.map((r) => ({ ...r, jobs: r.jobs.filter((name) => name !== job) }));
        refuses(judge(which, { expected, jobs: lacking(green(which), job), workflows }), new RegExp(`${which} no longer declares job ${job},`));
      });

      it(`${which}: ${job} failed`, () => {
        refuses(judge(which, { jobs: { ...green(which), [job]: 'failure' } }), new RegExp(`\\b${job}\\b`));
      });

      it(`${which}: ${job} with a conclusion nobody can read`, () => {
        for (const value of ['', 'Success', 'neutral', null, true, 1, [], ['success'], {}, { result: null }, { result: ['success'] }]) {
          refuses(judge(which, { jobs: { ...green(which), [job]: value } }), new RegExp(`the conclusion of job ${job} is none of`));
        }
      });
    }

    for (const job of needsOfGate(FILES[which]).filter((name) => NAMED_BY_A_ROW.has(name))) {
      it(`${which}: ${job} skipped or cancelled while its content is landed`, () => {
        for (const value of ['skipped', 'cancelled', { result: 'skipped' }]) {
          refuses(judge(which, { jobs: { ...green(which), [job]: value } }), new RegExp(`is landed but job ${job} concluded (skipped|cancelled)`));
        }
      });
    }
  }
});

describe('a run that does not fit the workflow it names is refused', () => {
  for (const which of BOTH) {
    it(`${which}: the conclusions of the other workflow`, () => {
      refuses(judge(which, { jobs: green(other(which)) }), /which c[it]\.yml does not own/);
    });

    it(`${which}: a conclusion for a job nobody declares, for a foreign job, and for the gate itself`, () => {
      const foreign = needsOfGate(FILES[other(which)]).find((job) => !needsOfGate(FILES[which]).includes(job));
      for (const job of ['no-such-job', foreign, 'gate']) {
        refuses(judge(which, { jobs: { ...green(which), [job]: 'success' } }), new RegExp(`conclusion for job ${job}, which ${which} does not own`));
      }
    });

    it(`${which}: conclusions that are no object of jobs`, () => {
      for (const jobs of [null, [], ['success'], 'success', 1, true, undefined]) {
        refuses(judge(which, { jobs }), /not an object of jobs/);
      }
      refuses(judge(which, { jobs: {} }), /holds no conclusion/);
    });

    it(`${which}: a job deleted from the OTHER workflow file, which would go unasked there`, () => {
      const job = needsOfGate(FILES[other(which)]).at(-1);
      const workflows = { ...FILES, [other(which)]: withoutJob(FILES[other(which)], job) };
      refuses(judge(which, { workflows }), new RegExp(`${other(which)} no longer declares job ${job},`));
    });

    it(`${which}: a job either file declares and nobody wrote down`, () => {
      for (const name of BOTH) {
        const workflows = { ...FILES, [name]: `${FILES[name].trimEnd()}\n  new-job:\n    runs-on: ubuntu-latest\n` };
        refuses(judge(which, { workflows }), new RegExp(`${name} declares job new-job, which WORKFLOW_JOBS does not name`));
      }
    });

    it(`${which}: a workflow file that is missing, empty or malformed`, () => {
      for (const name of BOTH) {
        for (const text of [undefined, '', 'jobs: {}\n', FILES[name].replace('\njobs:', '\nwork:')]) {
          refuses(judge(which, { workflows: { ...FILES, [name]: text } }), new RegExp(`the jobs of ${name} cannot be read`));
        }
      }
      refuses(judge(which, { workflows: undefined }), /cannot be read/);
    });

    it(`${which}: a row that names a job no workflow owns`, () => {
      const expected = LANDED.map((r, i) => (i === 0 ? { ...r, jobs: [...r.jobs, 'renamed-job'] } : r));
      refuses(judge(which, { expected }), /names job renamed-job, which no workflow owns/);
    });
  }

  it('a workflow the gate has no job set for is an error, never the old call', () => {
    for (const workflow of [null, '', 'ci', 'release.yml', '__proto__', 'constructor']) {
      assert.throws(() => judge('ci.yml', { workflow }), /does not know the workflow/);
    }
  });
});

describe('the reader of declared jobs refuses what it cannot read', () => {
  it('reads plain job keys, with or without a comment, and nothing outside jobs:', () => {
    assert.deepEqual(declaredJobs('on:\n  push:\njobs:\n  # a note\n  one:\n    steps:\n  two:   # why\n    steps:\nenv:\n  X: 1\n'), ['one', 'two']);
  });

  for (const [what, text] of [
    ['no jobs section', 'on:\n  push:\n'],
    ['an empty jobs section', 'jobs:\n'],
    ['two jobs sections', 'jobs:\n  one:\njobs:\n  two:\n'],
    ['a job declared twice', 'jobs:\n  one:\n  one:\n'],
    ['a job in flow style', 'jobs:\n  one:\n  two: { runs-on: ubuntu-latest }\n'],
    ['a quoted job key', 'jobs:\n  one:\n  "two":\n'],
  ]) {
    it(`throws on ${what}`, () => assert.throws(() => declaredJobs(text), Error));
  }
});

describe('what the gate refused before, it still refuses with a workflow named', () => {
  const awaiting = (expiry) => LANDED.map((r) => ({ ...r, state: 'awaiting', expiry }));
  const absent = (piece) => ({ flags: { ...PRESENT, [piece]: false }, reasons: { [piece]: 'marker is absent' } });

  for (const which of BOTH) {
    it(`${which}: detect did not succeed`, () => {
      refuses(judge(which, { jobs: { ...green(which), detect: 'skipped' } }), /detect concluded skipped, so no flag/);
    });

    it(`${which}: landed content is absent, whichever workflow tests it`, () => {
      for (const { piece } of LANDED) refuses(judge(which, absent(piece)), new RegExp(`${piece} is landed but is not present`));
    });

    it(`${which}: content is half landed`, () => {
      for (const { piece } of LANDED) refuses(judge(which, { states: { [piece]: 'partial' } }), new RegExp(`${piece} is PARTIALLY present`));
    });

    it(`${which}: content is present while its row says awaiting, the wait has expired, or has no end`, () => {
      refuses(judge(which, { expected: awaiting('2099-01-01') }), /its row says awaiting/);
      refuses(judge(which, { expected: awaiting('2026-12-29'), flags: {} }), /past its committed expiry/);
      refuses(judge(which, { expected: awaiting(null), flags: {} }), /no expiry date/);
    });

    it(`${which}: the table names no piece at all`, () => {
      refuses(judge(which, { expected: [] }), /names no content piece at all/);
    });

    it(`${which}: the register still names a job that succeeded`, () => {
      refuses(judge(which, { knownRed: 'journeys\tubuntu-latest\tan owner\t2099-01-01\ta reason\tred' }), /still names journeys/);
    });

    it(`${which}: and a job skipped for content that is awaited is still no failure`, () => {
      const jobs = Object.fromEntries(Object.keys(green(which)).map((job) => [job, NAMED_BY_A_ROW.has(job) ? 'skipped' : 'success']));
      passes(judge(which, { expected: awaiting('2099-01-01'), flags: {}, jobs }));
    });
  }
});

// ---- the command line, on a small checkout made of the committed rows and workflows --------
describe('the gate command takes the workflow as its fourth argument', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-workflow-'));
  after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (rel, body) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  };
  const cells = (r) => [r.piece, r.marker, r.minBytes, r.dir ?? '-', r.minFiles, r.jobs.join(',') || '-', 'landed', '-', r.owner, r.note];
  put('.github/ci/expected-content.tsv', `${LANDED.map((r) => cells(r).join('\t')).join('\n')}\n`);
  put('.github/ci/expected-legs.tsv', read('./expected-legs.tsv'));
  for (const which of BOTH) put(`.github/workflows/${which}`, FILES[which]);
  for (const row of LANDED) {
    put(row.marker, 'x'.repeat(Math.max(row.minBytes, 1)));
    for (let i = 0; row.dir && i < row.minFiles; i += 1) put(`${row.dir}/filler-${i}`, 'x');
  }

  // The printed lines are kept from the log and from the step summary of a hosted run, where
  // they would read as that run's own errors.
  const call = (jobs, args, env = {}) => {
    put('jobs.json', typeof jobs === 'string' ? jobs : JSON.stringify(jobs));
    const printed = [];
    const { log, error } = console;
    const before = { ...process.env };
    delete process.env.GITHUB_STEP_SUMMARY;
    Object.assign(process.env, env);
    console.log = (line) => printed.push(line);
    console.error = (line) => printed.push(line);
    try {
      const code = cli(['gate', '.github/ci/expected-content.tsv', 'jobs.json', ...args], root);
      return { code, out: printed.join('\n') };
    } finally {
      Object.assign(console, { log, error });
      for (const name of Object.keys(env)) delete process.env[name];
      Object.assign(process.env, before);
    }
  };

  for (const [name, which] of [
    ['ci', 'ci.yml'], ['ct', 'ct.yml'], ['.github/workflows/ci.yml', 'ci.yml'], ['.github/workflows/ct.yml', 'ct.yml'],
  ]) {
    it(`${name}: a green run exits 0 and says whose expectations hold`, () => {
      const { code, out } = call(green(which), ['.', name]);
      assert.equal(code, 0, out);
      assert.ok(out.endsWith(`content gate: every expectation ${which} answers for holds`), out);
    });
  }

  it('a called run is judged by the argument, not by the workflow that called it', () => {
    const release = { GITHUB_WORKFLOW: 'release', GITHUB_REF: 'refs/tags/v0.0.0' };
    assert.equal(call(green('ci.yml'), ['.', 'ci'], release).code, 0);
    assert.equal(call(green('ct.yml'), ['.', 'ct'], release).code, 0);
    assert.equal(call(green('ct.yml'), ['.', 'ci'], release).code, 1);
  });

  it('the call without it behaves as before: refused for the foreign jobs, with or without a root', () => {
    for (const args of [[], ['.']]) {
      const { code, out } = call(green('ct.yml'), args);
      assert.equal(code, 1);
      assert.match(out, /job workbench concluded \(nothing\)/);
      assert.ok(out.endsWith('content gate: REFUSED'), out);
    }
  });

  it('an empty, misspelled, foreign or second name is a usage error, never the old call', () => {
    for (const args of [[''], ['CI'], ['ci.yml'], ['release'], ['./.github/workflows/ci.yml'], ['/tmp/.github/workflows/ci.yml'], ['__proto__'], ['ci', 'ct']]) {
      const { code, out } = call(green('ci.yml'), ['.', ...args]);
      assert.equal(code, 2, `${JSON.stringify(args)}: ${out}`);
      assert.match(out, /name one workflow/);
    }
  });

  it('a run that lost a job in its conclusions and in its workflow file exits 1', () => {
    for (const [which, name, job] of [['ci.yml', 'ci', 'compat'], ['ct.yml', 'ct', 'compat-all']]) {
      put(`.github/workflows/${which}`, withoutJob(FILES[which], job));
      const { code, out } = call(lacking(green(which), job), ['.', name]);
      put(`.github/workflows/${which}`, FILES[which]);
      assert.equal(code, 1, out);
      assert.match(out, new RegExp(`no longer declares job ${job},`));
    }
  });

  it('a workflow file that is not there is refused, whichever workflow is judged', () => {
    for (const which of BOTH) {
      fs.rmSync(path.join(root, '.github/workflows', which));
      const codes = ['ci', 'ct'].map((name) => call(green(`${name}.yml`), ['.', name]).code);
      put(`.github/workflows/${which}`, FILES[which]);
      assert.deepEqual(codes, [3, 3], which);
    }
  });

  it('conclusions that are no JSON, or no object, never pass', () => {
    assert.throws(() => call('{"detect":', ['.', 'ci']), SyntaxError);
    for (const text of ['null', '[]', '"success"', '{}']) assert.equal(call(text, ['.', 'ci']).code, 1, text);
  });
});
