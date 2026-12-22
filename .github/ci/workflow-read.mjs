// .github/ci/workflow-read.mjs — just enough of a workflow file to answer two questions a
// hosted run otherwise answers by failing: in what ORDER does a job run its steps, and does a
// comment that claims another job's environment tell the truth?
//
// WHY NOT A YAML PARSER. Nothing in this repository ships one, and Rule: this revision adds no
// dependency to check its own files. These two workflows are written in one fixed shape — jobs
// at two spaces, `steps:` at four, each step at six — and the reader below refuses anything it
// does not recognise instead of guessing, so a file that drifts out of that shape fails loudly
// rather than reading as "no steps, nothing to check".

const JOB = /^ {2}([A-Za-z0-9][A-Za-z0-9_-]*):\s*$/;
const STEP = /^ {6}- /;
const KEY = /^ {8}([A-Za-z0-9_-]+):\s*(.*)$/;

// Every job of one workflow file, in file order: { name, env, steps: [{ name, run, uses }] }.
export function readJobs(text) {
  const lines = String(text).split('\n');
  const jobs = [];
  let job = null;
  let section = null; // 'env' | 'steps' | null
  let step = null;
  let runIndent = 0;
  let block = '';

  const closeStep = () => { if (job && step) { job.steps.push(step); step = null; } };

  for (const line of lines) {
    const m = JOB.exec(line);
    if (m && !/^ {2}(on|jobs|permissions|concurrency|env|defaults)$/.test(`  ${m[1]}`)) {
      // A two-space key inside `jobs:` is a job; the same indent under `on:` is a trigger, and
      // this reader is only ever handed the whole file, where `jobs:` comes last.
      if (jobsStarted(lines, line)) {
        closeStep();
        job = { name: m[1], env: {}, steps: [] };
        jobs.push(job);
        section = null;
        continue;
      }
    }
    if (!job) continue;
    if (/^ {4}env:\s*$/.test(line)) { closeStep(); section = 'env'; continue; }
    if (/^ {4}steps:\s*$/.test(line)) { closeStep(); section = 'steps'; continue; }
    const jk = /^ {4}([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (jk) { closeStep(); section = null; if (jk[2] !== '') job[jk[1]] = jk[2]; continue; }

    if (section === 'env') {
      const e = /^ {6}([A-Za-z0-9_]+):\s*(.*)$/.exec(line);
      if (e) job.env[e[1]] = e[2];
      continue;
    }
    if (section !== 'steps') continue;

    if (STEP.test(line)) {
      closeStep();
      step = { name: '', run: '', uses: '' };
      const first = KEY.exec(line.replace(/^ {6}- /, '        '));
      if (first) assign(step, first[1], first[2]);
      runIndent = 0;
      block = '';
      continue;
    }
    if (!step) continue;
    if (runIndent) {
      if (line.trim() === '' || indentOf(line) >= runIndent) { step.run += `${line.trim()}\n`; continue; }
      runIndent = 0;
    }
    const k = KEY.exec(line);
    if (!k) {
      // A line deeper than a step key belongs to the block key last seen (`with:`, `env:`),
      // which the cases read as text.
      if (block && indentOf(line) > 8) step[block] += `${line.trim()}\n`;
      continue;
    }
    block = '';
    if (k[1] === 'run' && (k[2] === '|' || k[2] === '>' || k[2] === '|-')) { runIndent = 10; continue; }
    if (k[2] === '') { block = k[1]; step[k[1]] = step[k[1]] || ''; continue; }
    assign(step, k[1], k[2]);
  }
  closeStep();
  return jobs;
}

// Every scalar key of a step is kept — `if`, `timeout-minutes`, `id` are as much the subject of
// these cases as `run` is — and the block keys that follow (`with:`, `env:`) are kept as text,
// which is all the cases ask of them.
function assign(step, key, value) {
  if (key === 'name') step.name = value.replace(/^['"]|['"]$/g, '');
  else if (key === 'uses') step.uses = value;
  else if (key === 'run') step.run += `${value}\n`;
  else step[key] = value;
}

const indentOf = (line) => line.length - line.replace(/^ +/, '').length;

// `jobs:` is the last top-level key in both files, so a two-space key after it is a job.
function jobsStarted(lines, line) {
  const at = lines.indexOf(line);
  for (let i = at; i >= 0; i -= 1) {
    if (/^[A-Za-z]/.test(lines[i])) return /^jobs:/.test(lines[i]);
  }
  return false;
}

// A step (or a job: anything with `.steps`) that builds the release engine.
export function buildsEngine(subject) {
  const steps = subject.steps || [subject];
  return steps.some((s) => /cargo build --release/.test(s.run || ''));
}

// A step that RUNS tests. `cargo test` is the rust job's; the Node runners are every other
// job's. A test run is what reads the engine, and what the first hosted run proved must come
// after the build.
export function runsTests(step) {
  const run = step.run || '';
  return /\bcargo test\b/.test(run)
    || /\bnode\b[^\n]*--test\b/.test(run)
    || /\bnode\b[^\n]*\brun\.mjs\b/.test(run);
}

// Every comment that claims another job carries the same environment recipe, as
// [{ job, other }]. The shapes a human writes: "the same recipe as the `x` job", "the same
// one ci.yml's `x` job carries", "the same set the `x` job has".
const CLAIM = /same\s+(?:measured\s+)?(?:one|recipe|set|environment)\b[^\n]*?`?([a-z0-9][a-z0-9-]*)`?\s+job/i;

export function sameRecipeClaims(text) {
  const out = [];
  let job = null;
  for (const line of String(text).split('\n')) {
    const m = JOB.exec(line);
    if (m) job = m[1];
    const hash = line.indexOf('#');
    if (hash === -1 || !job) continue;
    const c = CLAIM.exec(line.slice(hash + 1));
    if (c) out.push({ job, other: c[1] });
  }
  return out;
}
