// What a whole run of the compat suites is, in numbers, and the check of one run against them.
//
// Every number here is written by hand. None is read from suites.tsv, from
// support/windows-evidence.tsv or from what a suite prints: a check that is dropped together with
// its row in the list leaves those agreeing with each other, and only a number kept apart from
// them can object. A case that is added changes its number here, and the total; never lower one.
//
// Reads the text it is given. Runs nothing and opens nothing.
import { isDeepStrictEqual } from 'node:util';

// suite: [cases on macOS and Linux, cases on Windows], with every fixture supplied. All of them
// pass. A file that stops early prints fewer cases and no failure, and a suite that skips on an
// error stays green while it checks nothing; both have happened here.
export const CASES = {
  'legacy.test.mjs': [33, 33],
  'portability.test.mjs': [7, 7],
  'recovery.test.mjs': [5, 11],
  'store-characterization.test.mjs': [123, 130],
  'surfaces.test.mjs': [17, 23],
  'telepty-compat.test.mjs': [36, 36],
  'telepty-plan-cli.test.mjs': [13, 13],
  'http/handler.test.mjs': [44, 51],
  'http/u21-admission.test.mjs': [16, 16],
  'mcp/aigentry-mcp.test.mjs': [13, 13],
  'sdk/exports.test.mjs': [9, 9],
  'sdk/logger.test.mjs': [9, 9],
  'stdio/mcp-stdio.test.mjs': [9, 9],
};
// Their sums, written out as well: a row lost above is then an error and not a smaller total.
export const ALL_CASES = [334, 360];

// macOS and Linux run the captured code as it is. Windows cannot, so there four suites run it over
// a POSIX model (support/) and print what Windows itself answered apart from what the model did.
export const EVIDENCE = {
  'store-characterization.test.mjs':
    { name: 'store', native: { cases: 5, checks: 17 }, modelled: { cases: 124, checks: 14 } },
  'http/handler.test.mjs':
    { name: 'http', native: { cases: 5, checks: 17 }, modelled: { cases: 39, checks: 3 } },
  'surfaces.test.mjs':
    { name: 'surfaces', native: { cases: 4, checks: 14 }, modelled: { cases: 5, checks: 2 } },
  'recovery.test.mjs':
    { name: 'recovery', native: { cases: 4, checks: 14 }, modelled: { cases: 6, checks: 3 } },
};

const EVENT = /^\s*# compat-windows-evidence (.*)$/gm;
const ONLY_ON_WINDOWS = /compat-windows-evidence|compat-platform-model|\[POSIX model\]|WIN-(NATIVE|MODEL|LEDGER) /;
// A line that goes on with `# SKIP` or `# TODO` is no pass on the model and does not match.
const MODELLED = /^\s*ok \d+ - .* \[POSIX model\]$/gm;
const NATIVE = /^\s*ok \d+ - WIN-NATIVE /gm;
const LEDGER = /^\s*ok \d+ - WIN-LEDGER /gm;

const TOTALS = ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'];

/**
 * The totals `node --test` prints under one file. The last line of a name is the runner's own; a
 * suite may print one like it before. One that is not there is NaN, which equals no number.
 */
export function totalsOf(tap) {
  return Object.fromEntries(TOTALS.map((name) =>
    [name, Number([...tap.matchAll(new RegExp(`^# ${name} (\\d+)$`, 'gm'))].at(-1)?.[1] ?? NaN)]));
}

/** What support/windows-evidence.tsv adds up to: name -> native | modelled -> { cases, checks }. */
export function listed(list) {
  const suites = {};
  for (const line of list.split(/\r?\n/).slice(1).filter(Boolean)) {
    const [name, evidence, unit, , count] = line.split('\t');
    suites[name] ??= { native: { cases: 0, checks: 0 }, modelled: { cases: 0, checks: 0 } };
    suites[name][evidence] ??= {};
    suites[name][evidence][`${unit}s`] = (suites[name][evidence][`${unit}s`] ?? 0) + Number(count);
  }
  return suites;
}

/** What is wrong with the evidence one suite printed on Windows. */
function windowsFaults(suite, tap) {
  const faults = [];
  const wanted = EVIDENCE[suite];
  for (const [what, pattern, count] of [
    ['[POSIX model]', MODELLED, wanted?.modelled.cases ?? 0],
    ['WIN-NATIVE', NATIVE, wanted?.native.cases ?? 0],
    ['WIN-LEDGER', LEDGER, wanted ? 1 : 0],
  ]) {
    const found = [...tap.matchAll(pattern)].length;
    if (found !== count) faults.push(`${found} passed ${what} cases, a whole run has ${count}`);
  }

  const events = [...tap.matchAll(EVENT)];
  if (events.length !== (wanted ? 1 : 0)) {
    faults.push(`${events.length} evidence lines, a whole run has ${wanted ? 1 : 0}`);
    return faults;
  }
  if (!wanted) return faults;
  let event;
  try {
    event = JSON.parse(events[0][1]);
  } catch {
    // Read below as a line that says nothing.
  }
  const { schema, suite: name, complete, native, modelled, directoryFlushes: flushes } = event ?? {};
  if (schema !== 1 || name !== wanted.name || complete !== true) {
    faults.push(`its evidence line is not a complete one of schema 1 for ${wanted.name}: ${events[0][1]}`);
  }
  if (!isDeepStrictEqual({ native, modelled }, { native: wanted.native, modelled: wanted.modelled })) {
    faults.push(`it counted ${JSON.stringify({ native, modelled })}, a whole run has `
      + JSON.stringify({ native: wanted.native, modelled: wanted.modelled }));
  }
  if (!Number.isInteger(flushes?.refused) || flushes.refused < 1 || flushes.accepted !== 0) {
    faults.push(`Windows refuses every directory flush, and there is at least one: ${JSON.stringify(flushes)}`);
  }
  return faults;
}

/**
 * Everything that keeps these results from being a whole run, and on Windows a summary for the
 * reader. `results` holds one { suite, tap } per file that was run by itself; `list` is the text
 * of support/windows-evidence.tsv, which only Windows is asked about.
 */
export function judge({ platform, results, list = '' }) {
  const windows = platform === 'win32';
  const column = windows ? 1 : 0;
  const problems = [];

  for (const suite of Object.keys(CASES)) {
    const runs = results.filter((result) => result.suite === suite).length;
    if (runs !== 1) problems.push(`${suite}: it ran ${runs} times, a whole run has it once`);
  }
  let all = 0;
  for (const { suite, tap } of results) {
    const totals = totalsOf(tap);
    all += totals.tests;
    const wanted = CASES[suite]?.[column];
    if (wanted === undefined) problems.push(`${suite}: evidence.mjs holds no number for it`);
    else if (totals.tests !== wanted || totals.pass !== wanted) {
      problems.push(`${suite}: ${totals.tests} cases and ${totals.pass} passed, a whole run has ${wanted}`);
    }
    for (const name of TOTALS.slice(2)) {
      if (totals[name] !== 0) problems.push(`${suite}: ${totals[name]} ${name}`);
    }
    if (windows) problems.push(...windowsFaults(suite, tap).map((fault) => `${suite}: ${fault}`));
    else {
      const line = tap.split('\n').find((text) => ONLY_ON_WINDOWS.test(text));
      if (line) problems.push(`${suite}: a line only Windows may print: ${line.trim()}`);
    }
  }
  if (all !== ALL_CASES[column]) problems.push(`${all} cases in all, a whole run has ${ALL_CASES[column]}`);
  if (!windows) return { problems, summary: '' };

  const wanted = Object.values(EVIDENCE);
  const found = listed(list);
  for (const { name, native, modelled } of wanted) {
    if (!isDeepStrictEqual(found[name], { native, modelled })) {
      problems.push(`support/windows-evidence.tsv adds up to ${JSON.stringify(found[name])} for ${name}, `
        + `a whole one to ${JSON.stringify({ native, modelled })}`);
    }
  }
  for (const name of Object.keys(found)) {
    if (!wanted.some((one) => one.name === name)) problems.push(`support/windows-evidence.tsv names ${name}, which has no number here`);
  }

  // Two numbers, never their sum: a pass on the model says nothing about Windows.
  const sum = (evidence, unit) => wanted.reduce((n, one) => n + one[evidence][unit], 0);
  const summary = `Windows itself: ${sum('native', 'cases')} cases, ${sum('native', 'checks')} checks. `
    + `POSIX model: ${sum('modelled', 'cases')} cases, ${sum('modelled', 'checks')} checks`;
  return { problems, summary };
}
