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

// Every job of one workflow file, in file order:
// { name, displayName, env, steps: [{ name, run, uses }] }.
// `name` is the job's id, which `needs`, the committed tables and every case go by. `displayName`
// is what GitHub shows and what a branch rule selects: the job's own `name:`, or else its id.
// The WORKFLOW-level `env:` block — top level, keys at two spaces — which every job inherits
// without naming it. The review of the previous revision measured it as the first of two ways
// past the temp-root check, so the reader hands it to every job it returns.
// REFUSED, NOT GUESSED (the review of the previous revision). An `env:` written in a shape
// this reader does not implement used to come back as an empty object, which reads exactly
// like "this job sets nothing" — the one answer that must never be a guess. Every such shape
// now throws, naming itself, so the suite fails loudly instead of checking nothing.
function refuseEnvShape(line, where) {
  const inline = /^\s*env:\s*(\S.*)$/.exec(line);
  if (inline) {
    throw new Error(`workflow-read: ${where} uses a flow style env (${inline[1].trim()}), which this reader does not implement: teach it here with a case, do not let it read as an empty block`);
  }
}

export function workflowEnv(text) {
  const out = {};
  let inside = false;
  for (const line of String(text).split('\n')) {
    if (/^env:/.test(line)) {
      refuseEnvShape(line, 'the workflow-level env');
      inside = true;
      continue;
    }
    if (/^[A-Za-z]/.test(line)) { inside = false; continue; }
    if (!inside) continue;
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const e = /^ {2}([A-Za-z0-9_]+):\s*(.*)$/.exec(line);
    if (e) { out[e[1]] = e[2]; continue; }
    if (/^ +[A-Za-z0-9_]+:/.test(line)) {
      throw new Error(`workflow-read: the workflow-level env block has a key at an indent this reader does not implement (${JSON.stringify(line)}): teach it here with a case, do not let it read as an empty block`);
    }
  }
  return out;
}

export function readJobs(text) {
  const lines = String(text).split('\n');
  const inherited = workflowEnv(text);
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
        job = { name: m[1], displayName: m[1], env: {}, steps: [], inherited };
        jobs.push(job);
        section = null;
        continue;
      }
    }
    if (!job) continue;
    if (/^ {4}env:/.test(line)) { refuseEnvShape(line, `the env of job ${job ? job.name : '(unknown)'}`); closeStep(); section = 'env'; continue; }
    if (/^ {4}steps:\s*$/.test(line)) { closeStep(); section = 'steps'; continue; }
    const jk = /^ {4}([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (jk) {
      closeStep();
      section = null;
      if (jk[1] === 'name') job.displayName = jk[2].replace(/^['"]|['"]$/g, '') || job.name;
      else if (jk[2] !== '') job[jk[1]] = jk[2];
      continue;
    }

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

// Every place a job can be handed a PRIVATE temp root, as a list of sentences. A hung test
// that walks the shared temp directory finishes at once under an empty one, and the job goes
// green with the defect intact — so the check has to look everywhere the variable can be set,
// not only in a step's `run`. The review of revision 5k measured the gap: the job-level `env:`
// block, which every step inherits, was invisible to it.
const TEMP_VARS = ['TMPDIR', 'TMP', 'TEMP', 'RUNNER_TEMP'];

export function setsTempRoot(job) {
  const found = [];
  for (const name of TEMP_VARS) {
    if (Object.prototype.hasOwnProperty.call(job.env || {}, name)) {
      found.push(`the job env block sets ${name}`);
    }
    if (Object.prototype.hasOwnProperty.call(job.inherited || {}, name)) {
      found.push(`the workflow env block sets ${name}, which this job inherits`);
    }
    for (const step of job.steps || []) {
      const where = step.name || step.uses || 'a step';
      if (new RegExp(`(^|\\n)\\s*${name}:`).test(step.env || '')) found.push(`the env block of "${where}" sets ${name}`);
      // The review measured the previous pattern: `echo "TMPDIR=$RUNNER_TEMP/e" >> $GITHUB_ENV`
      // slipped past it, because the opening quote is none of newline, semicolon, && or space,
      // and a value written to the environment file reaches every later step. Anything that is
      // not part of a longer identifier now counts as the start of an assignment.
      if (new RegExp(`(^|[^A-Za-z0-9_])${name}=`).test(step.run || '')) found.push(`"${where}" sets ${name} in its run`);
    }
  }
  return found;
}

// A job NEEDS the engine when it runs tests and does something that only makes sense with the
// engine present: runs `cargo test` in the crate, names the one path the Node route reads, or
// declares the variable that points at it. Keying on the variable alone (the review of
// revision 5k) left node-v6 out, which runs the suites that resolve the engine and declares
// nothing.
export function needsEngine(job) {
  if (!(job.steps || []).some(runsTests)) return false;
  if (Object.prototype.hasOwnProperty.call(job.env || {}, 'AIGENTRY_RUNTIME_BIN')) return true;
  // Building a release engine is itself the statement that the job needs one: workbench,
  // journeys and product-entry build it and never name the path again.
  if (buildsEngine(job)) return true;
  return (job.steps || []).some((s) => /\bcargo test\b/.test(s.run || '')
    || /target\/release\/aigentry-runtime/.test(`${s.run || ''}${s.with || ''}`));
}
