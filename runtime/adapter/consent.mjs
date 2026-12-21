// U43 — F03's consent decision, carried out to a user.
//
// One walk over the requirements a caller observed, **one** call to the
// `consent-plan` op, and one rendering. The decision itself is the kernel's
// (`runtime/src/consent_plan.rs:1-7`, "a pure decision kernel … performs no
// installation, asks nobody, reads no environment, spawns nothing"); this file
// adds no judgement of its own and must not restate the kernel's rules.
//
// What it does **not** do, by construction: install anything, resolve a tool,
// read an environment variable, open a socket, or spawn anything other than the
// engine the fixed route already spawns. No per-OS install command is ever
// printed as something to run (`F.md:47`).

import fsp from 'node:fs/promises';

import { requestBatch } from './client.mjs';

/**
 * The requirements this adapter will carry a question about. **Provisional,
 * and the only place these names live.** An observation about anything else is
 * refused by name: nothing outside this list is assumed satisfied, and nothing
 * outside it is silently dropped either.
 */
export const KNOWN_REQUIREMENTS = Object.freeze(['gh', 'git', 'node', 'package-manager']);

/**
 * Exit code per overall outcome. **Provisional**, and named here only; the
 * numbers are `lib/registry.js:123`'s own (`OK` 0, `FAILED` 1, `USAGE` 2,
 * `REFUSED` 4, `INCONCLUSIVE` 7).
 *
 * `undetermined` is deliberately **not** 0: an answer nobody observed must not
 * leave a script believing consent was given.
 */
export const EXIT_FOR = Object.freeze({
  may_proceed: 0,
  refused: 4,
  must_ask: 4,
  undetermined: 7,
  usage: 2,
  failed: 1
});

/** The op this adapter calls, and the one id it uses. Provisional. */
const OP = 'consent-plan';
const REQUEST_ID = 'consent-1';
const VERSION = 1;

/**
 * Walk the observed requirements once and report what the kernel says.
 *
 * @param {object} o
 * @param {Array} o.observations  what the caller observed, one row per step
 * @param {{write:Function}} o.stdout
 * @param {{write:Function}} [o.stderr]
 * @param {Function} [o.run]      engine runner, injected in tests
 * @param {object} [o.artifact]   the fixed local engine, as the route builds it
 * @param {string} [o.cwd]
 * @returns {Promise<number>} exit code
 */
export async function consentWalk({
  observations, stdout, stderr = stdout, run, artifact, cwd, recordPath,
  interactive = true
}) {
  // F03-R: the prior answer is read from the **stored record**, on every
  // invocation, so nothing this process remembers can turn a cancelled
  // question into an answer. An unreadable or absent record is *no answer
  // observed* — never "nobody asked", and never an approval.
  const record = await readRecord(recordPath);
  const steps = [];
  for (const row of observations ?? []) {
    if (!KNOWN_REQUIREMENTS.includes(row?.requirement)) {
      stderr.write(`  consent: unknown requirement ${String(row?.requirement)}\n`
        + '  Nothing was assumed satisfied for it.\n');
      return EXIT_FOR.usage;
    }
    steps.push(stepFacts(row, record));
  }

  const { settlements } = await requestBatch({
    artifact, cwd,
    requests: [{ version: VERSION, id: REQUEST_ID, op: OP, payload: { steps } }],
    ...(run === undefined ? {} : { run })
  });

  const settled = settlements[0];
  if (settled?.status !== 'ok') {
    stderr.write(`  consent: the engine settled nothing usable (${settled?.error ?? settled?.status})\n`);
    return EXIT_FOR.failed;
  }
  const answer = JSON.parse(settled.resultText);
  return render(answer, stdout, observations ?? [], interactive);
}

/**
 * One observation, in the op's own payload shape
 * (`consent_plan_op.rs:106-130`). Absent facts are sent as absent — the kernel
 * has a value for "not observed" and this adapter must not fill one in.
 */
function stepFacts(row, record = {}) {
  const facts = {
    step: row.step,
    requires: { name: row.requirement, version: row.version }
  };
  if (row.shown !== undefined) facts.shown = row.shown;
  const stored = record[`${row.requirement}@${row.version}`];
  if (row.answered !== undefined) {
    facts.answered = answered(row);
  } else if (stored?.reply !== undefined) {
    // Carried exactly as stored — a `cancelled` reply goes to the kernel as a
    // cancel, which is what makes F03-R's "a fresh choice is needed" the
    // kernel's answer rather than this adapter's opinion.
    facts.answered = {
      reply: stored.reply,
      about: stored.about ?? { name: row.requirement, version: row.version }
    };
  }
  return facts;
}

/**
 * The stored consent record, re-read on every call. A missing file is no
 * answer at all; a damaged one is also no answer — never an approval, and the
 * walk goes on so the kernel can report each requirement as undetermined.
 */
async function readRecord(recordPath) {
  if (recordPath === undefined) return {};
  try {
    const parsed = JSON.parse(await fsp.readFile(recordPath, 'utf8'));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** An answer carries the requirement it was given for; the kernel compares. */
function answered(row) {
  if (typeof row.answered === 'string') return row.answered;
  const about = row.answered.about ?? { name: row.requirement, version: row.version };
  return { reply: row.answered.reply, about };
}

/**
 * The user-facing rendering. One line per requirement, then the outcome.
 *
 * `observations` is passed back in so that a mismatched answer can name the
 * requirement it was actually about: the kernel's answer rows carry the
 * requirement asked about and not the answer's own subject, and a user told
 * only "must ask again" cannot see which approval went to the wrong place.
 */
function render(answer, stdout, observations = [], interactive = true) {
  for (const row of answer.requirements ?? []) {
    stdout.write(`  ${row.name}@${row.version}: ${sentence(row, observations)}\n`);
  }
  const worst = outcome(answer);

  // `F.md:49`: 비대화형 선택 단계는 명시값 없으면 보류한다. Nothing is defaulted,
  // nobody is asked, and the step is named as **held** so a non-interactive
  // caller is not left reading an undetermined answer as a quiet success.
  // `F.md:47`: no per-OS install command is printed as something to run — the
  // only thing offered is where the choice can be made.
  if (!interactive && (worst === 'undetermined' || worst === 'must_ask')) {
    stdout.write('  held: a choice is required and this run is non-interactive.\n'
      + '  Nothing was selected, started or installed. Re-run interactively to choose.\n');
  }
  return EXIT_FOR[worst] ?? EXIT_FOR.failed;
}

/** What one requirement's verdict says, in words that are not the kernel's. */
function sentence(row, observations) {
  switch (row.verdict) {
    case 'may_proceed':
      return 'may proceed';
    case 'undetermined':
      return `undetermined — ${row.unobserved ?? 'something'} was not observed`;
    case 'refused':
      return 'refused';
    case 'must_ask':
      return `must ask again — ${askReason(row, observations)}`;
    default:
      return row.verdict;
  }
}

/** Why a question has to be asked again, with the misdirected answer named. */
function askReason(row, observations) {
  const about = subjectOf(row, observations);
  switch (row.ask_reason) {
    case 'another_version':
      return `the answer was about ${about ?? 'another version'}, not ${row.name}@${row.version}`;
    case 'another_requirement':
      return `the answer was about ${about ?? 'another requirement'}, not ${row.name}@${row.version}`;
    case 'cancelled':
      return 'the question was cancelled; a fresh choice is needed';
    case 'not_shown':
      return 'the requirement was never shown';
    case 'nobody_asked':
      return 'nobody was asked';
    default:
      return row.ask_reason ?? 'the answer does not settle it';
  }
}

/** What the caller's own answer for this row was about, if it stated one. */
function subjectOf(row, observations) {
  const match = observations.find((o) => o?.requirement === row.name && o?.version === row.version);
  const about = match?.answered?.about;
  return about?.name === undefined ? undefined : `${about.name}@${about.version}`;
}

/**
 * The outcome of the whole walk, as the **worst** verdict in it.
 *
 * Order matters and is the point of the unit: an undetermined requirement
 * outranks a refusal for the purpose of the exit code, because "nobody looked"
 * is the answer a script is most likely to mistake for consent. `may_proceed`
 * is reached only when every requirement reached it **and** the kernel itself
 * says so — the adapter never computes that from an empty list.
 */
function outcome(answer) {
  const verdicts = (answer.requirements ?? []).map((row) => row.verdict);
  if (verdicts.length === 0) return 'failed';
  for (const worst of ['undetermined', 'must_ask', 'refused']) {
    if (verdicts.includes(worst)) return worst;
  }
  if (verdicts.every((verdict) => verdict === 'may_proceed') && answer.all_may_proceed === true) {
    return 'may_proceed';
  }
  return 'failed';
}
