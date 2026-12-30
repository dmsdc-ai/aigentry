#!/usr/bin/env node
// Did every case of one `node --test` run pass? The jobs of ci.yml and ct.yml that start suites
// themselves end on this:
//
//   status=0
//   node --test --test-reporter=tap <files> | tee <log> || status=$?
//   node .github/ci/tap-verdict.mjs "$status" <log>
//
// Node ends with 0 when a case is skipped or marked as still to do, and when a file holds no case
// at all. Those jobs were green over cases that never ran. Here every case has to pass, and there
// is no list of exceptions: a case that cannot run on the system of a job is a finding.
//
// Exit status: 0 whole, 1 not whole, 2 usage, 3 a log outside the checkout and RUNNER_TEMP.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { EXIT_OUTSIDE_REPO, repoRoot, resolveInRepo } from './repo-path.mjs';

const TOTALS = ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'];
// Node writes a `#` inside a name as `\#`, so a bare one starts the mark. A skipped describe() is
// in no total, and its cases are not even counted: this mark is all that is left of them.
const LEFT_OUT = /^\s*(?:not )?ok \d+ .*(?<!\\)# (?:SKIP|TODO)\b/;
// Node reports a file under its own name only when the file reported no case.
const EMPTY_FILE = /^ok \d+ - .+\.test\.(?:mjs|cjs|js)$/;

/** What keeps a run from being whole, how many cases it had, and the lines of what was left out. */
export function verdict(status, tap) {
  const lines = tap.split(/\r?\n/);
  const totals = {};
  // The last line of a name is Node's own; a case may print one like it before.
  for (const line of lines) {
    const [, name, count] = /^# (\w+) (\d+)$/.exec(line) ?? [];
    if (TOTALS.includes(name)) totals[name] = Number(count);
  }
  const leftOut = lines.filter((line) => LEFT_OUT.test(line) || EMPTY_FILE.test(line)).map((line) => line.trim());

  const faults = [];
  if (status !== '0') faults.push(`it ended with status ${/^\d+$/.test(status) ? status : 'unknown'}`);
  if (TOTALS.some((name) => totals[name] === undefined)) faults.push('it has no totals, so it did not reach its end');
  else {
    if (totals.tests === 0) faults.push('no case ran');
    if (totals.pass !== totals.tests) faults.push(`${totals.pass} of ${totals.tests} cases passed`);
    for (const name of TOTALS.slice(2)) if (totals[name] !== 0) faults.push(`${totals[name]} ${name}`);
  }
  if (leftOut.length > 0) faults.push(`${leftOut.length} left out by a mark or an empty file`);
  return { faults, cases: totals.tests ?? 0, leftOut };
}

export function cli(argv, root = repoRoot()) {
  const [status, file, ...rest] = argv;
  if (!status || !file || rest.length > 0) {
    console.error('usage: tap-verdict.mjs <status of node --test> <tap log>');
    return 2;
  }
  const log = resolveInRepo(file, root, { alsoAllow: process.env.RUNNER_TEMP });
  if (!log.ok) {
    console.error(`tap-verdict: ${log.reason}`);
    return EXIT_OUTSIDE_REPO;
  }
  const { faults, cases, leftOut } = verdict(status, readFileSync(log.path, 'utf8'));
  // Names come from the suites. Behind these words the runner cannot take one for a command.
  for (const line of leftOut) console.log(`left out: ${line}`);
  if (faults.length > 0) {
    console.log(`::error::the test run is not whole: ${faults.join(', ')}`);
    return 1;
  }
  console.log(`the test run is whole: ${cases} cases, all passed`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = cli(process.argv.slice(2));
}
