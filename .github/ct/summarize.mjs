#!/usr/bin/env node
// Place at .github/ct/summarize.mjs. Reads one TAP log, prints a GitHub job-summary table
// row set, and EXITS NON-ZERO when the suite ran zero tests.
// Usage: node .github/ct/summarize.mjs <suite-name> <tap-file>
//
// REVISION 5g. The log path is an argument, so it goes through the repository rule: it is
// resolved against the working directory's real path and refused (exit 3, one sentence) if
// it lands outside it. ct.yml passes repository-relative paths, so no workflow line changes.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { EXIT_OUTSIDE_REPO, repoRoot, resolveInRepo } from '../ci/repo-path.mjs';

export function summarize(argv, root = repoRoot()) {
  const [suite, file] = argv;
  if (!suite || !file) {
    return { code: 2, out: '', err: 'usage: summarize.mjs <suite> <tap-file>\n' };
  }
  const r = resolveInRepo(file, root);
  if (!r.ok) {
    // A missing log used to be its own message; the resolver's sentence already names the
    // path and says it is not there, and it is the same refusal either way.
    return { code: EXIT_OUTSIDE_REPO, out: '', err: `summarize: ${r.reason}\n` };
  }

  const text = readFileSync(r.path, 'utf8');
  const num = (re) => { const m = text.match(re); return m ? Number(m[1]) : null; };
  // node --test TAP footer: "# pass 320" / "# fail 0" / "# skipped 0" / "# tests 374"
  const pass = num(/^# pass (\d+)$/m) ?? 0;
  const fail = num(/^# fail (\d+)$/m) ?? 0;
  const skipped = num(/^# skipped (\d+)$/m) ?? 0;
  const total = num(/^# tests (\d+)$/m) ?? pass + fail + skipped;
  const notReachable = Math.max(total - pass - fail - skipped, 0);

  // A journey case that asserts a known gap passes in TAP while its journey stays out of reach.
  // So this counts assertions there; ct.yml counts the journeys, from the runner's own table.
  const counts = { passed: pass, failed: fail, skipped };
  const [label, columns] = suite === 'journeys'
    ? ['TAP assertions', { ...counts, cancelled: num(/^# cancelled (\d+)$/m) ?? 0, todo: num(/^# todo (\d+)$/m) ?? 0 }]
    : ['suite', { ...counts, 'not reachable': notReachable }];
  const out = [
    `| ${[label, ...Object.keys(columns)].join(' | ')} |`,
    `| --- |${' ---: |'.repeat(Object.keys(columns).length)}`,
    `| ${[suite, ...Object.values(columns)].join(' | ')} |`,
    '',
  ].join('\n');

  if (total === 0) {
    return { code: 1, out, err: `${suite}: zero tests ran — a green run on an empty suite is not evidence\n` };
  }
  return { code: fail > 0 ? 1 : 0, out, err: '' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = summarize(process.argv.slice(2));
  if (r.out) process.stdout.write(r.out);
  if (r.err) process.stderr.write(r.err);
  process.exit(r.code);
}
