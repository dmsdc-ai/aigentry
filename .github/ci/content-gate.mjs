#!/usr/bin/env node
// The content gate. the revised detect design found four ways revision 3's `detect` design could
// hide a failure; the controller's revision answers each, and this file is where the logic
// lives — NOT in workflow expressions, which cannot be tested.
//
//  (a) EXPECTATIONS ARE COMMITTED, not inferred: .github/ci/expected-content.tsv, one row per
//      content piece, `landed` or `awaiting` with an expiry date.
//  (b) A FLAG IS A REAL MARKER WITH CONTENT: a named file that must be non-empty, plus a
//      minimum file count for its directory. An existence-only flag flipped true on an empty
//      directory; this one cannot.
//  (c) The `gate` job runs with `if: always()`, needs every other job, and fails unless
//      detect SUCCEEDED, every `landed` piece's job concluded success (a SKIPPED job fails the
//      gate — a skipped required check otherwise counts as successful) and every `awaiting`
//      row is before its expiry. That one job is the single required check.
//  (d) A piece found present while its row still says `awaiting` fails with "update
//      expected-content.tsv", so a row cannot rot.
//  (e) On a tag, the release guard job (it arrives with revision 7) recomputes every flag
//      from the checkout itself — a run
//      cannot read another run's flags — and refuses while any row is awaiting.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { EXIT_OUTSIDE_REPO, repoRoot, resolveInRepo } from './repo-path.mjs';

const COLUMNS = ['piece', 'marker', 'min_bytes', 'dir', 'min_files', 'jobs', 'state', 'expiry', 'owner', 'note'];

export function readExpectations(tsv) {
  const rows = [];
  for (const line of tsv.split('\n')) {
    if (!line.trim() || line.startsWith('#') || line.startsWith('piece\t')) continue;
    const cells = line.split('\t');
    const row = {};
    COLUMNS.forEach((name, i) => {
      row[name] = cells[i] === undefined ? '' : cells[i];
    });
    if (row.state !== 'landed' && row.state !== 'awaiting') {
      throw new Error(`expected-content.tsv: ${row.piece}: state must be landed or awaiting, got ${row.state}`);
    }
    rows.push({
      piece: row.piece,
      marker: row.marker,
      minBytes: Number(row.min_bytes || 0),
      dir: row.dir === '-' ? null : row.dir,
      minFiles: Number(row.min_files || 0),
      jobs: row.jobs === '-' ? [] : row.jobs.split(',').filter(Boolean),
      state: row.state,
      expiry: row.expiry && row.expiry !== '-' ? row.expiry : null,
      owner: row.owner,
      note: row.note,
    });
  }
  return rows;
}

// `fs` is injected so the cases can describe a tree without touching a real one; the command
// line below passes the real reader.
export const realFs = (root = '.') => ({
  statFile: (p) => {
    const full = `${root}/${p}`;
    if (!existsSync(full)) return null;
    const st = statSync(full);
    return st.isFile() ? { bytes: st.size } : null;
  },
  countFiles: (p) => {
    const full = `${root}/${p}`;
    if (!existsSync(full) || !statSync(full).isDirectory()) return null;
    let n = 0;
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) walk(`${dir}/${entry.name}`);
        else n += 1;
      }
    };
    walk(full);
    return n;
  },
});

// REVISION 5b (the review of revision 5). The declared matrix legs of the jobs named in
// .github/ci/expected-legs.tsv, compared with that committed list. `needs.<job>.result` is the
// JOB aggregate, so deleting windows-latest from a matrix leaves the job concluding `success`
// with an image untested; this reads the leg SET out of the workflow file itself. What it
// proves is that the legs are still DECLARED — that each declared leg passed is what the
// aggregate already says, since a failed leg fails its job.
//
// A deliberately small parser, not a YAML library: this repository ships no dependency, and
// what is needed is two lines per job (`os:` and `node:` inside `matrix:`).
// `which` is the workflow file this list is being read against — 'ci.yml' or 'ct.yml'. Rows
// name their workflow in a fourth column (measured on the first hosted run of the CT bundles:
// the list was CI-only, so three CT jobs were pinned nowhere and could only be reported as
// "leg not declared"). A row with no workflow column is a CI row, which is what every row was
// before this column existed.
export function checkLegs({ workflow, expected, which = 'ci.yml' }) {
  const problems = [];
  const lines = String(workflow).split('\n');
  const declared = new Map();
  let job = null;
  let inMatrix = false;
  for (const line of lines) {
    const jobLine = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (jobLine) {
      job = jobLine[1];
      inMatrix = false;
      continue;
    }
    if (/^\s+matrix:\s*$/.test(line)) {
      inMatrix = true;
      continue;
    }
    if (inMatrix) {
      // A comment or a blank line inside matrix: does not end it. ci.yml's node-v6 matrix has
      // three comment lines before `node:`, and treating them as the end of the block reported
      // a declared dimension as missing.
      if (!line.trim() || /^\s*#/.test(line)) continue;
      const dim = /^\s+([A-Za-z0-9_-]+):\s*\[(.*)\]\s*$/.exec(line);
      if (dim) {
        const values = dim[2]
          .split(',')
          .map((v) => v.trim().replace(/^['"]|['"]$/g, ''))
          .filter(Boolean);
        declared.set(`${job}\u0000${dim[1]}`, values);
        continue;
      }
      // `include:` lists and anything else inside matrix: are not read here; only the two
      // dimensions the committed list names are pinned.
      if (/^\s{0,8}\S/.test(line) && !/^\s+[A-Za-z0-9_-]+:/.test(line)) inMatrix = false;
    }
  }
  for (const line of String(expected).split('\n')) {
    if (!line.trim() || line.startsWith('#') || line.startsWith('job\t')) continue;
    const [name, dimension, values, forWorkflow] = line.split('\t').map((c) => (c || '').trim());
    if ((forWorkflow || 'ci.yml') !== which) continue;
    const want = values.split(',').map((v) => v.trim()).filter(Boolean);
    const got = declared.get(`${name}\u0000${dimension}`);
    if (!got) {
      problems.push(`expected-legs.tsv names ${name}.${dimension}, which ${which} does not declare at all: the job or the matrix dimension was renamed or removed`);
      continue;
    }
    for (const leg of want) {
      if (!got.includes(leg)) {
        problems.push(`${name}: matrix ${dimension} no longer declares the leg ${leg} (declared: ${got.join(', ')}); a deleted leg leaves the job green with that leg untested`);
      }
    }
    for (const leg of got) {
      if (!want.includes(leg)) {
        problems.push(`${name}: matrix ${dimension} declares ${leg}, which expected-legs.tsv does not name; commit the leg or remove it, so the list cannot rot`);
      }
    }
  }
  return problems;
}

export function scan({ expected, fs }) {
  const rows = typeof expected === 'string' ? readExpectations(expected) : expected;
  const flags = {};
  const reasons = {};
  // REVISION 5b (the review of revision 5). THREE states, not a boolean: `absent` (no marker at all),
  // `partial` (the marker is there but its own committed thresholds are unmet) and `present`.
  // Revision 5 collapsed the first two into `false`, so landing run.mjs plus 10 of 17 nested
  // cases left the row awaiting, the job skipped and the gate green — half-landed content
  // looked exactly like content that never landed.
  const states = {};
  for (const row of rows) {
    const stat = fs.statFile(row.marker);
    if (!stat) {
      flags[row.piece] = false;
      states[row.piece] = 'absent';
      reasons[row.piece] = `marker is absent: ${row.marker}`;
      continue;
    }
    if (stat.bytes < row.minBytes) {
      flags[row.piece] = false;
      states[row.piece] = 'partial';
      reasons[row.piece] = `${row.marker} is ${stat.bytes} bytes, below the committed ${row.minBytes}`;
      continue;
    }
    if (row.dir) {
      const files = fs.countFiles(row.dir);
      if (files === null) {
        flags[row.piece] = false;
        // The marker is there and the directory is not: that is half-landed, not absent.
        states[row.piece] = 'partial';
        reasons[row.piece] = `${row.dir} is not a directory`;
        continue;
      }
      if (files < row.minFiles) {
        flags[row.piece] = false;
        states[row.piece] = 'partial';
        reasons[row.piece] = `${row.dir} holds ${files} files, fewer than the ${row.minFiles} committed`;
        continue;
      }
    }
    flags[row.piece] = true;
    states[row.piece] = 'present';
    reasons[row.piece] = 'present';
  }
  return { flags, states, reasons, rows };
}

// Job conclusions, as GitHub spells them. Only `success` is a success: `skipped`, `cancelled`,
// `failure` and an absent value are each a failure of the gate, which is the whole point —
// GitHub itself treats a skipped required check as successful.
const SUCCESS = 'success';

// REVISION 5c. The jobs that depend on no content row are required unconditionally,
// and revision 5b checked them with an inline `node -e` in the workflow — untestable, and it
// printed one line for every outcome. On the run for the apps commit both macOS legs of main's
// `test` job were CANCELLED with zero steps run ("The job was not acquired by Runner of type
// hosted"): hosted capacity, nothing to do with the tree. "required job test concluded
// cancelled" reads exactly like a failing test, and says nothing about what to do.
//
// So a job that never ran is still a FAILURE — it proves nothing, and GitHub counts a skipped
// required check as successful — but it is reported as "not run", separately from a red one,
// with the one instruction that clears it, printed once.
export function requiredJobs({ jobs, unconditional }) {
  const resultOf = (v) => (v && typeof v === 'object' ? v.result || '' : v || '');
  const problems = [];
  const notRun = [];
  const failed = [];
  for (const job of unconditional) {
    const result = resultOf(jobs[job]);
    if (result === SUCCESS) continue;
    if (result === 'failure') failed.push(job);
    else notRun.push([job, result || 'no result at all']);
  }
  for (const job of failed) {
    problems.push(`required job ${job} concluded failure`);
  }
  for (const [job, result] of notRun) {
    problems.push(`not run: ${job} (${result}) — a required job that never ran is not a pass and is not a red test; nothing was measured.`);
  }
  if (notRun.length) {
    problems.push('Re-run jobs that did not run with the "re-run failed jobs" button on this run; if it was hosted capacity the second attempt acquires a runner and nothing in the tree needs changing.');
  }
  return { ok: problems.length === 0, problems, notRun: notRun.map(([j]) => j), failed };
}

// The declared legs per job, out of .github/ci/expected-legs.tsv (`job<TAB>dimension<TAB>values`).
// Returns null when no file was given, so a gate without the file makes no accusation about a
// leg it cannot see. Several dimensions for one job are unioned: `rust` has only `os`, but
// `test` has `os` and `node`, and an entry may name a value of either.
export function parseLegSets(text) {
  if (!String(text).trim()) return null;
  const out = {};
  for (const line of String(text).split('\n')) {
    if (!line.trim() || line.startsWith('#') || line.startsWith('job\t')) continue;
    const [job, , values] = line.split('\t').map((c) => (c || '').trim());
    if (!job || !values) continue;
    out[job] = (out[job] || []).concat(values.split(',').map((v) => v.trim()).filter(Boolean));
  }
  return out;
}

// WHICH WORKFLOW A RUN BELONGS TO. The rows name the jobs of ci.yml and of ct.yml, and a run
// holds the conclusions of its own workflow's jobs only. Read without that distinction, every
// run was refused for the jobs of the other one. So the caller names the workflow.
//
// WHAT A RUN OWES IS WRITTEN HERE and read from nowhere else. A job that is missing from the
// conclusions, or deleted from the workflow file, is still owed: this set is compared with what
// both files declare, in both directions, so a job comes or goes only together with this list.
export const WORKFLOW_JOBS = Object.freeze({
  'ci.yml': Object.freeze(['detect', 'test', 'readme', 'rust', 'node-v6', 'product-entry', 'workbench', 'compat', 'compat-nested', 'journeys', 'gate']),
  'ct.yml': Object.freeze(['detect', 'acceptance', 'journeys', 'compat-all', 'compat-nested', 'flake', 'gate']),
});

// How a caller may name a workflow. Spelled out, so a path that merely ends in ci.yml is none.
const WORKFLOW_ARGS = Object.freeze({
  ci: 'ci.yml',
  ct: 'ct.yml',
  '.github/workflows/ci.yml': 'ci.yml',
  '.github/workflows/ct.yml': 'ct.yml',
});

// The job that asks. It cannot wait for itself, so no run holds a conclusion for it.
const GATE_JOB = 'gate';
const CONCLUSIONS = Object.freeze([SUCCESS, 'failure', 'cancelled', 'skipped']);

// The jobs one workflow file declares, in file order. A line at the job indent that is not a
// plain job key is an error here: skipping it would hide a job nobody asks about.
export function declaredJobs(text) {
  const names = [];
  let sections = 0;
  let inside = false;
  for (const line of String(text).split('\n')) {
    if (/^[^\s#]/.test(line)) {
      if (/^jobs:/.test(line)) sections += 1;
      inside = /^jobs:\s*$/.test(line);
      continue;
    }
    if (!inside || !/^ {2}[^\s#]/.test(line)) continue;
    const key = /^ {2}([A-Za-z0-9_-]+):\s*(?:#.*)?$/.exec(line);
    if (!key) throw new Error(`not a job key at the job indent: ${line.trim()}`);
    if (names.includes(key[1])) throw new Error(`job ${key[1]} is declared twice`);
    names.push(key[1]);
  }
  if (sections !== 1 || names.length === 0) throw new Error('it holds no single jobs: section with jobs in it');
  return names;
}

// Everything that must hold before a run may be judged for one workflow only.
function workflowProblems({ workflow, workflows, rows, jobs, conclusionOf }) {
  const problems = [];
  for (const [name, written] of Object.entries(WORKFLOW_JOBS)) {
    let declared;
    try {
      declared = declaredJobs(workflows[name]);
    } catch (error) {
      problems.push(`the jobs of ${name} cannot be read (${error.message}), so nothing proves they are still declared`);
      continue;
    }
    for (const job of written) {
      if (!declared.includes(job)) problems.push(`${name} no longer declares job ${job}, which WORKFLOW_JOBS requires: a deleted job is not a passed one`);
    }
    for (const job of declared) {
      if (!written.includes(job)) problems.push(`${name} declares job ${job}, which WORKFLOW_JOBS does not name: add it there, so its conclusion is asked for`);
    }
  }
  for (const row of rows) {
    for (const job of row.jobs) {
      if (!workflowOf(job)) problems.push(`${row.piece} names job ${job}, which no workflow owns, so no run would ever be asked about it`);
    }
  }
  const owned = WORKFLOW_JOBS[workflow];
  for (const job of owned) {
    if (job !== GATE_JOB && !Object.hasOwn(jobs, job)) problems.push(`${workflow} owns job ${job}, but this run holds no conclusion for it`);
  }
  for (const [job, value] of Object.entries(jobs)) {
    if (job === GATE_JOB || !owned.includes(job)) {
      problems.push(`this run holds a conclusion for job ${job}, which ${workflow} does not own`);
    } else if (!CONCLUSIONS.includes(conclusionOf(value))) {
      problems.push(`${workflow}: the conclusion of job ${job} is none of ${CONCLUSIONS.join(', ')}: ${JSON.stringify(value)}`);
    }
  }
  return problems;
}

const workflowOf = (job) => Object.keys(WORKFLOW_JOBS).find((name) => WORKFLOW_JOBS[name].includes(job));

// `workflow` (a key of WORKFLOW_JOBS) and `workflows` (the text of each of those files) go
// together. Without them every job of every row is owed by this one run, as it always was.
export function gate({ expected, flags, reasons = {}, states = {}, jobs, today, floorPieces = 1, knownRed = '', legs = '', workflow, workflows = {} }) {
  const rows = typeof expected === 'string' ? readExpectations(expected) : expected;
  const problems = [];
  const lines = ['| piece | expected | present | job |', '| --- | --- | :---: | --- |'];
  // `toJSON(needs)` hands each job as `{ result }`; the workflow flattens it to a string first.
  // Both shapes are accepted so a case can pass the raw one and the gate cannot be fooled by
  // an object that is truthy but not `success`.
  const conclusionOf = (v) => (v && typeof v === 'object' ? v.result || '' : v || '');
  const jobResult = (name) => conclusionOf(jobs[name]);

  if (workflow !== undefined) {
    if (!Object.hasOwn(WORKFLOW_JOBS, workflow)) throw new Error(`content gate: WORKFLOW_JOBS does not know the workflow ${workflow}`);
    if (jobs === null || typeof jobs !== 'object' || Array.isArray(jobs)) {
      return { ok: false, problems: [`${workflow}: the job conclusions are not an object of jobs, so nothing was measured`], table: lines.join('\n'), rows };
    }
    problems.push(...workflowProblems({ workflow, workflows, rows, jobs, conclusionOf }));
  }
  const owed = (job) => workflow === undefined || WORKFLOW_JOBS[workflow].includes(job);

  const detect = jobResult('detect');
  if (detect !== SUCCESS) {
    // The third way a failure hid: if detect errored, every dependant skipped and the run was
    // green. The gate asserts detect's own conclusion before it reads a single flag.
    problems.push(`detect concluded ${detect || '(nothing)'}, so no flag in this run can be trusted`);
  }
  if (rows.length < floorPieces) {
    problems.push('expected-content.tsv names no content piece at all');
  }

  for (const row of rows) {
    const present = flags[row.piece] === true;
    const answered = row.jobs.map((j) => (owed(j) ? `${j}=${jobResult(j) || '(nothing)'}` : `${j}: asked in ${workflowOf(j) || 'no workflow'}`)).join(' ') || '(no job)';
    const expectation = row.state === 'landed' ? 'landed' : `awaiting until ${row.expiry || '(no expiry)'}`;
    lines.push(`| ${row.piece} | ${expectation} | ${present ? 'yes' : 'no'} | ${answered} |`);

    // A marker that is there with its thresholds unmet FAILS, whatever the row says. Half
    // of a piece is not a state the gate may pass over: the job skipped on a false flag, so
    // nothing measured the half that did land.
    if (states[row.piece] === 'partial') {
      problems.push(`${row.piece} is PARTIALLY present: ${reasons[row.piece] || 'a threshold is unmet'}. Half-landed content is a failure, never awaiting — land the rest, or lower the committed threshold deliberately in the same commit.`);
    }

    if (row.state === 'landed') {
      if (!present) {
        problems.push(`${row.piece} is landed but is not present in the checkout: ${reasons[row.piece] || 'no reason recorded'}`);
      }
      for (const job of row.jobs.filter(owed)) {
        const conclusion = jobResult(job);
        if (conclusion !== SUCCESS) {
          problems.push(`${row.piece} is landed but job ${job} concluded ${conclusion || '(nothing)'}; a skipped or missing job is not a pass`);
        }
      }
      continue;
    }
    // awaiting
    if (present) {
      // MEASURED ON THE FIRST HOSTED RUN OF THE COMPAT LEGS. This line used to give one
      // instruction — set the state to landed — and a controller can have the opposite reason:
      // the content is here and its consumers cannot run until a named commit arrives, so the
      // row is HELD awaiting on purpose. The verdict is unchanged either way (the run is red
      // and the leg still runs, because the flags come from the tree, not from this column);
      // what changes is that the line no longer tells a reader to undo a decision. The row's
      // own note says which of the two it is.
      problems.push(`${row.piece} is present in the checkout but its row says awaiting: either it has landed and the row must say so, or it is being held awaiting a named condition — the row's note says which, and until it says landed the gate does not require its job. Note: ${row.note || '(none)'}`);
    }
    if (!row.expiry) {
      problems.push(`${row.piece} is awaiting with no expiry date, so nothing would ever make this row expire`);
    } else if (today > row.expiry) {
      problems.push(`${row.piece} has been awaiting since before today (${today}), past its committed expiry ${row.expiry}; owner: ${row.owner}`);
    }
  }
  // REVISION 5e. An entry is keyed by JOB; the signal is the job aggregate, which reports
  // failure without naming a leg. A red on another leg of the same job is indistinguishable
  // from the known one here, so every known-red line carries this caveat.
  const AGGREGATE_CAVEAT = 'The job aggregate does not name a leg: this covers at least the known leg; other legs of this job may also be red — open the job.';
  // THE KNOWN-RED REGISTER. It changes the WORDING of a red run, never its verdict: a job
  // named here is still a failure, and saying "known" about it without saying "still red" is
  // exactly the masking the dispatch forbids. It also cannot rot — an entry for a job that has
  // gone green is itself a problem, and one past its expiry is reported as overdue.
  //
  // REVISION 5c (item 3c, the rehearsal of revision 5b). Two holes the rehearsal measured. (1) A red job that NO
  // entry names made this function exit 0 saying "every expectation holds"; the run went red
  // only because the workflow's own last step happens to list `rust`, which is no protection
  // for any job that is not on that list. A red job is now reported here, as UNKNOWN. (2) The
  // `leg` column was never compared with the legs the workflow declares, so an entry could
  // name a leg that does not exist and read as cover for a leg that does.
  const legSets = parseLegSets(legs);
  const named = new Set();
  for (const line of String(knownRed).split('\n')) {
    if (!line.trim() || line.startsWith('#') || line.startsWith('job\t')) continue;
    const [job, leg, owner, expiry, reason, stateCol] = line.split('\t').map((c) => (c || '').trim());
    // MEASURED ON THE FIRST HOSTED LINUX RUN. That run was cancelled with one binary still
    // running, so the leg has no end-to-end numbers. `red` is a claim about a leg somebody
    // has understood; this one has not been measured to the end, and the two must not read
    // alike. An entry written before the column existed means `red`; anything else is a typo
    // and fails rather than falling back to a default.
    const legState = stateCol || 'red';
    const conclusion = jobResult(job);
    // FOUND BY REPLAYING THE CT GATE. An entry is keyed by job, and CT has no `rust` job at
    // all: the entry matched a job that is not in this workflow and refused every CT run for
    // a leg CT never had. The register speaks about the jobs of the run it is reading. A
    // LANDED row whose job never ran is a different thing and still fails, above.
    if (!Object.prototype.hasOwnProperty.call(jobs || {}, job)) {
      // REVIEW OF REVISION 5i. Skipping here was right for CT, but it made a typo'd entry
      // silently inert. The declared leg sets name every job that is pinned anywhere, so an
      // entry for a job NO workflow declares is a failure; one for a declared job this
      // particular run does not have is simply not applied.
      if (legSets && !legSets[job]) {
        problems.push(`known-red.tsv names ${job}, but no workflow declares a job of that name (declared: ${Object.keys(legSets).join(', ') || 'none'}): an entry nothing can ever match names nothing`);
      }
      continue;
    }
    if (conclusion === SUCCESS) {
      problems.push(`known-red.tsv still names ${job} (${leg}) as red, but ${job} concluded success: remove the entry in the commit that fixed it`);
      continue;
    }
    // REVIEW NOTE OF THE PREVIOUS REVISION. `named` is what suppresses the red-and-UNKNOWN
    // line below, and only a `red` entry earns that: it is a leg somebody owns. An
    // `unmeasured` entry says the opposite — nobody knows what this job's legs did — so it
    // must not stand in for an unaccounted red on another leg of the same job.
    if (legState === 'red') named.add(job);
    if (legSets) {
      const declared = legSets[job];
      if (!declared) {
        problems.push(`known-red.tsv names ${job}, but ${job} declares no legs in expected-legs.tsv: an entry for a job nothing pins cannot be checked`);
      } else if (!declared.includes(leg)) {
        problems.push(`known-red.tsv says ${job} leg ${leg}, but ${leg} is not a declared leg of ${job} (declared: ${declared.join(', ')}): the entry covers a leg that does not exist`);
      }
    }
    if (legState !== 'red' && legState !== 'unmeasured') {
      problems.push(`known-red.tsv gives ${job} leg ${leg} the state ${legState}, which is not one of red, unmeasured: an entry nobody can read is not a record`);
      continue;
    }
    if (legState === 'unmeasured') {
      const overdue = expiry && today > expiry ? ` This is past ${expiry}: a leg nobody has measured to the end is overdue, not accepted.` : '';
      problems.push(`${job} leg ${leg} is NOT YET MEASURED TO THE END: ${reason} (owner: ${owner}, expiry: ${expiry || '(none)'}). Not green and not a known red — no complete numbers exist for this leg yet.${overdue} ${AGGREGATE_CAVEAT}`);
      continue;
    }
    if (expiry && today > expiry) {
      problems.push(`${job} leg ${leg} is STILL RED and past its expiry ${expiry}: ${reason} (owner: ${owner}). A known red is overdue, not accepted. ${AGGREGATE_CAVEAT}`);
    } else {
      problems.push(`${job} leg ${leg} is red and KNOWN: ${reason} (owner: ${owner}, expiry: ${expiry || '(none)'}). Named, not excused — this run is red. ${AGGREGATE_CAVEAT}`);
    }
  }
  for (const [job, value] of Object.entries(jobs || {})) {
    if (conclusionOf(value) !== 'failure' || named.has(job)) continue;
    const declared = legSets && legSets[job];
    const where = declared ? `one of ${declared.join(', ')}` : 'leg not declared in expected-legs.tsv';
    problems.push(`red and UNKNOWN: ${job} / ${where} — the job aggregate does not say which leg. No known-red.tsv entry covers it, so this is a failure nobody has accounted for: fix it, or add an entry with an owner and an expiry.`);
  }
  return { ok: problems.length === 0, problems, table: lines.join('\n'), rows };
}

// ---- the command line ---------------------------------------------------------------
// `scan <tsv> [root]`   detect's step, and the release guard job when it arrives with
//                       revision 7: recompute every flag from the
//                       checkout and print key=value lines for $GITHUB_OUTPUT.
// `gate <tsv> <jobs.json> [root] [workflow]`  the final always()-running job: the single required check.
//                       The THIRD argument is the tree root the markers are re-scanned from,
//                       NOT a date: `today` comes from $GATE_TODAY and otherwise from the
//                       clock. (Revision 5b, the review of revision 5: the old comment said `[today]`,
//                       which would have had an operator pass a date where a root is read.)
//                       The FOURTH names the workflow this run belongs to: `ci`, `ct` or the
//                       path of its file. A called workflow passes its own name as well; the
//                       environment names the caller there.
// `awaiting <tsv>`      prints the pieces still awaiting, one per line (the guard reads it to
//                       refuse a TAG while any row is awaiting — reviewer's (e)).
// REVISION 5g. Every path this CLI is handed goes through the repository rule: resolved
// against `root` (the working directory by default) and refused, with exit code 3 and one
// sentence, if it lands outside it. ci.yml passes repository-relative paths only.
export function cli(argv, root = repoRoot()) {
  const [mode, tsvPath, second, third] = argv;
  if (!mode || !tsvPath) {
    console.error('usage: content-gate.mjs scan|gate|awaiting|legs|required <file> [...]');
    return 2;
  }
  // The job conclusions are written by the workflow into RUNNER_TEMP, so that one directory
  // is named for that one argument. Everything else is the checkout and nothing but.
  const inRepo = (arg, kind, alsoAllow) => {
    const r = resolveInRepo(arg, root, { kind, alsoAllow });
    if (!r.ok) console.error(`content-gate: ${r.reason}`);
    return r;
  };

  // `required <needs.json> <job>...`  the gate's last step: the jobs that depend on no content
  // row. Its second argument is toJSON(needs), not the TSV, so it is handled before the read.
  if (mode === 'required') {
    const needs = inRepo(tsvPath, 'file', process.env.RUNNER_TEMP);
    if (!needs.ok) return EXIT_OUTSIDE_REPO;
    const jobs = JSON.parse(readFileSync(needs.path, 'utf8'));
    const unconditional = argv.slice(2);
    if (!unconditional.length) {
      console.error('content-gate.mjs required: name at least one job');
      return 2;
    }
    const v = requiredJobs({ jobs, unconditional });
    const resultOf = (j) => (jobs[j] && typeof jobs[j] === 'object' ? jobs[j].result : jobs[j]) || '(absent)';
    console.log(unconditional.map((j) => `${j}=${resultOf(j)}`).join(' '));
    for (const problem of v.problems) console.log(`::error::${problem}`);
    return v.ok ? 0 : 1;
  }

  const table = inRepo(tsvPath, 'file');
  if (!table.ok) return EXIT_OUTSIDE_REPO;
  const expected = readFileSync(table.path, 'utf8');
  const emit = (text) => {
    console.log(text);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n');
  };

  if (mode === 'scan') {
    const checkout = inRepo(second || '.', 'directory');
    if (!checkout.ok) return EXIT_OUTSIDE_REPO;
    const { flags, reasons, rows } = scan({ expected, fs: realFs(checkout.path) });
    const out = rows.map((r) => `${r.piece}=${flags[r.piece]}`).join('\n');
    console.log(out);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, out + '\n');
    emit(
      ['| piece | present | why |', '| --- | :---: | --- |']
        .concat(rows.map((r) => `| ${r.piece} | ${flags[r.piece] ? 'yes' : 'no'} | ${reasons[r.piece]} |`))
        .join('\n')
    );
    return 0;
  }

  if (mode === 'awaiting') {
    const waiting = readExpectations(expected).filter((r) => r.state === 'awaiting');
    for (const r of waiting) console.log(`${r.piece}\t${r.expiry || '(no expiry)'}\t${r.owner}`);
    return 0;
  }

  if (mode === 'legs') {
    // `legs <expected-legs.tsv> <workflow.yml>`: the declared matrix legs, pinned by name.
    const wf = inRepo(second, 'file');
    if (!wf.ok) return EXIT_OUTSIDE_REPO;
    // Which workflow this is, by its own name, so the rows about the OTHER one are not read
    // as missing from this one.
    const which = wf.path.split('/').pop();
    const problems = checkLegs({ workflow: readFileSync(wf.path, 'utf8'), expected, which });
    for (const p of problems) console.log(`::error::matrix legs: ${p}`);
    console.log(problems.length ? 'matrix legs: REFUSED' : 'matrix legs: every committed leg is still declared');
    return problems.length ? 1 : 0;
  }

  if (mode === 'gate') {
    // An empty or misspelled name is a mistake in the call. It must not read as "none given".
    const named = argv.slice(4);
    if (named.length > 1 || (named.length === 1 && !Object.hasOwn(WORKFLOW_ARGS, named[0]))) {
      console.error(`content-gate.mjs gate: name one workflow, as ${Object.keys(WORKFLOW_ARGS).join(' | ')}`);
      return 2;
    }
    const workflow = WORKFLOW_ARGS[named[0]];
    // The job conclusions come from one JSON file the workflow writes from `needs`, so this
    // script reads data and not workflow expressions.
    const needs = inRepo(second, 'file', process.env.RUNNER_TEMP);
    if (!needs.ok) return EXIT_OUTSIDE_REPO;
    const jobs = JSON.parse(readFileSync(needs.path, 'utf8'));
    const checkout = inRepo(third || '.', 'directory');
    if (!checkout.ok) return EXIT_OUTSIDE_REPO;
    const where = checkout.path;
    const { flags, reasons, states } = scan({ expected, fs: realFs(where) });
    const today = process.env.GATE_TODAY || new Date().toISOString().slice(0, 10);
    // The known-red register is OPTIONAL and committed. Absent means nothing is known-red.
    let knownRed = '';
    try {
      knownRed = readFileSync(`${where}/.github/ci/known-red.tsv`, 'utf8');
    } catch {
      knownRed = '';
    }
    // REVISION 5c (item 3c): the declared leg sets, so a register entry naming a leg that does
    // not exist is caught. Also optional — without it, no accusation is made about a leg.
    let legs = '';
    try {
      legs = readFileSync(`${where}/.github/ci/expected-legs.tsv`, 'utf8');
    } catch {
      legs = '';
    }
    const workflows = {};
    for (const name of workflow ? Object.keys(WORKFLOW_JOBS) : []) {
      const file = inRepo(`${where}/.github/workflows/${name}`, 'file');
      if (!file.ok) return EXIT_OUTSIDE_REPO;
      workflows[name] = readFileSync(file.path, 'utf8');
    }
    const verdict = gate({ expected, flags, reasons, states, jobs, today, knownRed, legs, workflow, workflows });
    emit(verdict.table);
    for (const p of verdict.problems) {
      console.log(`::error::content gate: ${p}`);
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n::error:: ${p}\n`);
    }
    console.log(verdict.ok ? `content gate: every expectation${workflow ? ` ${workflow} answers for` : ''} holds` : 'content gate: REFUSED');
    return verdict.ok ? 0 : 1;
  }
  console.error(`content-gate.mjs: unknown mode ${mode}`);
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(cli(process.argv.slice(2)));
}
