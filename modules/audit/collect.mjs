/**
 * Which required cases actually ran, per target.
 *
 * The question is reachability of required cases, and nothing else. It is not a
 * gate: it never answers whether the product works, whether CI passed, or
 * whether a real environment was checked — those are three separate questions
 * and conflating them is how a green board stops meaning anything.
 *
 * Everything here is read from files. A caller's claim that something passed is
 * not evidence and is refused by the verb before this module is reached. A
 * result the reader cannot understand is `unconfirmed`, never a pass: the whole
 * value of the answer is that "nobody can say" is one of its outcomes, kept
 * distinct from "ran and failed" and from "did not run".
 *
 * The join key is the contract revision plus the scenario id. A results file of
 * another revision is not a near-match: it is a different contract, and joining
 * across it would silently credit one contract's run to another's requirement.
 */

import fsp from 'node:fs/promises';
import path from 'node:path';

/** Outcomes a row may state. Anything else is "nobody said". */
const DEFINITE = Object.freeze(['passed', 'failed']);
const STATED = Object.freeze([...DEFINITE, 'excluded', 'skipped']);

/**
 * The only row fields that ever leave this module.
 *
 * An allow-list, not a redaction pass: a results file is written by CI and may
 * carry tokens, bearer headers, deploy keys or an environment name next to the
 * outcome. Copying a row and deleting the dangerous keys would leak whatever
 * key nobody thought of, so nothing is copied that is not named here.
 */
const ROW_FIELDS = Object.freeze(['target', 'id', 'outcome', 'attempt', 'shard']);

/**
 * `inconclusive` separates two things the same reason name can describe: a
 * file the verb was told to read and could not (nobody can say what ran — the
 * inconclusive answer), and an input that is present but unusable, such as an
 * empty required list (a refusal of the request). An empty required list must
 * never be the quiet path to a clean exit, so it is the second kind.
 */
export class AuditRefusal extends Error {
  constructor(reason, { inconclusive = false } = {}) {
    super(reason);
    this.name = 'AuditRefusal';
    this.reason = reason;
    this.inconclusive = inconclusive;
  }
}

const refuse = (reason) => { throw new AuditRefusal(reason); };
const cannotRead = (reason) => { throw new AuditRefusal(reason, { inconclusive: true }); };

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const idOf = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

/**
 * The required-case list: the contract revision and the scenario ids.
 *
 * An empty list is refused rather than answered. With no required cases every
 * required case trivially ran, which is the cheapest false pass available and
 * the reason this file exists at all.
 */
export async function readRequired(file) {
  let text;
  try {
    text = await fsp.readFile(file, 'utf8');
  } catch {
    cannotRead('audit/required_not_observed');
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    cannotRead('audit/required_not_observed');
  }
  if (!isObject(doc) || !Array.isArray(doc.cases)) refuse('audit/required_not_observed');
  // Present and empty: a refusal, not an inconclusive answer, and never a pass.
  if (doc.cases.length === 0) refuse('audit/required_not_observed');

  const revision = idOf(doc.contract_revision);
  if (revision === null) refuse('audit/join_key_absent');

  const cases = doc.cases.map((entry) => {
    if (!isObject(entry)) refuse('audit/join_key_absent');
    const id = idOf(entry.id);
    if (id === null) refuse('audit/join_key_absent');
    // Only the required list may say a case need not run on a target, and it
    // must say so explicitly: anything other than exactly `true` is not that.
    return Object.freeze({
      id, target: idOf(entry.target), excludable: entry.excludable === true,
    });
  });
  if (cases.some((c) => c.target === null)) refuse('audit/target_not_stated');
  return Object.freeze({ revision, cases: Object.freeze(cases) });
}

/**
 * The runner's own output. JSON as written by the report step, or TAP as
 * `node --test` prints it.
 *
 * `truncated` is its own fact. A document that stops in the middle is not
 * evidence that the cases it happens to mention are the whole run — a cancelled
 * job and a lost runner both look exactly like this — so the caller turns it
 * into `unconfirmed` rather than reporting what it has.
 */
export async function readResults(file) {
  let text;
  try {
    text = await fsp.readFile(file, 'utf8');
  } catch {
    cannotRead('audit/results_not_observed');
  }
  return text.trimStart().startsWith('{') || text.trimStart().startsWith('[')
    ? readJsonResults(text)
    : readTapResults(text);
}

function readJsonResults(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    // Unparsable JSON that began as JSON is a cut-off document, not a format
    // this reader does not know: nothing in it can be believed.
    return Object.freeze({
      revision: null, runners: null, rows: [], truncated: true, stated: false,
    });
  }
  if (!isObject(doc)) refuse('audit/results_not_observed');
  const rows = Array.isArray(doc.rows) ? doc.rows.filter(isObject).map(takeRow) : [];
  return Object.freeze({
    revision: idOf(doc.contract_revision),
    runners: Array.isArray(doc.runners)
      ? Object.freeze(doc.runners.filter(isObject).map((r) => idOf(r.target)).filter(Boolean))
      : null,
    rows: Object.freeze(rows),
    truncated: doc.truncated === true,
    stated: true,
  });
}

/** Only the named fields, so nothing a results file carries can ride along. */
function takeRow(raw) {
  const row = {};
  for (const field of ROW_FIELDS) {
    if (raw[field] !== undefined) row[field] = raw[field];
  }
  row.target = idOf(row.target);
  row.id = idOf(row.id);
  row.outcome = STATED.includes(row.outcome) ? row.outcome : null;
  return Object.freeze(row);
}

/**
 * TAP, as a test runner prints it: `ok 3 - <target>/<id>` and the plan `1..N`.
 *
 * A plan that disagrees with the number of rows, or a file whose last line is
 * cut off, is truncated — which is what a killed runner leaves behind.
 */
function readTapResults(text) {
  const lines = text.split('\n');
  const complete = text.endsWith('\n');
  const rows = [];
  let planned = null;
  let revision = null;
  let runners = null;
  for (const line of lines) {
    const plan = /^1\.\.(\d+)\s*$/.exec(line);
    if (plan) { planned = Number(plan[1]); continue; }
    const meta = /^#\s*(contract_revision|runners):\s*(.+?)\s*$/.exec(line);
    if (meta) {
      if (meta[1] === 'contract_revision') revision = idOf(meta[2]);
      else runners = meta[2].split(',').map((s) => idOf(s)).filter(Boolean);
      continue;
    }
    const point = /^(ok|not ok)\s+\d+\s*-\s*(\S+?)\/(\S+)\s*$/.exec(line);
    if (point) {
      rows.push(Object.freeze({
        target: point[2], id: point[3], outcome: point[1] === 'ok' ? 'passed' : 'failed',
      }));
    }
  }
  return Object.freeze({
    revision,
    runners: runners === null ? null : Object.freeze(runners),
    rows: Object.freeze(rows),
    truncated: !complete || (planned !== null && planned !== rows.length),
    stated: true,
  });
}

/** The package this was run against, or that it could not be seen. */
async function fingerprint(packageRoot) {
  try {
    const raw = JSON.parse(await fsp.readFile(path.join(packageRoot, 'package.json'), 'utf8'));
    const name = idOf(raw.name);
    const version = idOf(raw.version);
    return name && version ? `${name}@${version}` : 'not_observed';
  } catch {
    return 'not_observed';
  }
}

/**
 * The seven sets, per target.
 *
 * Targets are kept apart on purpose: a row claiming one target can never enter
 * another's sets, however convenient that would be for a green answer. Retries
 * and shards are both many rows for one (target, id) — every row stays visible,
 * while the sets hold ids, so a case reported by four shards is one case.
 */
export async function collect({ requiredFile, resultsFile, platform, arch, packageRoot }) {
  const required = await readRequired(requiredFile);
  const results = await readResults(resultsFile);

  // The join key is revision + id. A different revision is a different
  // contract, and a missing one is no key at all.
  if (results.stated && !results.truncated) {
    if (results.revision === null || results.revision !== required.revision) {
      refuse('audit/join_key_absent');
    }
  }

  const localTarget = `${platform}-${arch}`;
  const targets = new Set([localTarget]);
  for (const c of required.cases) targets.add(c.target);
  for (const r of results.rows) if (r.target) targets.add(r.target);

  const answer = {};
  for (const target of targets) {
    const mine = required.cases.filter((c) => c.target === target);
    const expected = mine.map((c) => c.id);
    const excludable = new Set(mine.filter((c) => c.excludable).map((c) => c.id));
    const rows = results.rows.filter((r) => r.target === target);
    const registered = results.runners === null ? null : results.runners.includes(target);

    const taken = {};
    for (const r of rows) {
      if (r.id === null) continue;
      // Later attempts are later rows: the last stated outcome is the one the
      // run ended on, and every earlier attempt is still in `rows`.
      if (r.outcome !== null) taken[r.id] = r.outcome;
      else if (!(r.id in taken)) taken[r.id] = null;
    }

    const found = [...new Set(rows.map((r) => r.id).filter(Boolean))];
    const believable = results.truncated === false && registered !== false
      && results.runners !== null;

    const sets = {
      expected,
      found,
      ran: [],
      passed: [],
      failed: [],
      excluded: [],
      unconfirmed: [],
      taken: {},
    };
    for (const id of expected) {
      const outcome = believable ? (taken[id] ?? null) : null;
      sets.taken[id] = outcome;
      if (outcome === null) { sets.unconfirmed.push(id); continue; }
      // `skipped` is the runner saying it did not run the case, which is the
      // same caller-stated outcome the verb refuses on the command line: it
      // can report the fact, not discharge the requirement. An exclusion is
      // honoured only where the required list authorised it for this target;
      // otherwise the case is as unconfirmed as one with no row at all.
      if (outcome === 'excluded' || outcome === 'skipped') {
        (excludable.has(id) && outcome === 'excluded' ? sets.excluded : sets.unconfirmed).push(id);
        continue;
      }
      sets.ran.push(id);
      (outcome === 'passed' ? sets.passed : sets.failed).push(id);
    }
    answer[target] = Object.freeze({
      ...sets,
      registered,
      taken: Object.freeze(sets.taken),
    });
  }

  return Object.freeze({
    contract_revision: required.revision,
    local_target: localTarget,
    package: await fingerprint(packageRoot),
    truncated: results.truncated,
    registration_stated: results.runners !== null,
    targets: Object.freeze(answer),
    rows: results.rows,
  });
}

/**
 * The exit the verb takes. A definite failure outranks an unknown: "a required
 * case failed" is information the user can act on, while `unconfirmed` says
 * only that nobody can say. Exit 0 is impossible while anything is
 * unconfirmed, which is the one rule this ordering may not break.
 */
export function verdictOf(answer) {
  const sets = Object.values(answer.targets);
  if (sets.some((s) => s.failed.length > 0)) return 1;
  if (sets.some((s) => s.unconfirmed.length > 0)) return 7;
  return 0;
}

export { DEFINITE, STATED, ROW_FIELDS };
