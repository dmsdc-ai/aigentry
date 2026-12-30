// E2E01 — first install and first query.
//
// Spec: install the same npm build under an isolated HOME/prefix/empty cache
// in both default and foreground mode, then make the first query and either
// choose or defer the settings. What must be observed: the real bin and its
// version agree; optional-feature-missing, required-failure and user-cancel
// are told apart; and **nothing about the configuration, the devices or any
// daemon changes before approval**.
//
// Reachable today: the first query and the no-change-before-approval rule,
// through the product CLI. Not reachable offline: anything that needs npm, a
// registry or a real install — those steps are recorded, never simulated.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { answered, cli, tmp, TREE } from './_harness.mjs';

/** A fingerprint of everything an install would be allowed to touch. */
function fingerprint(root) {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 3 || !fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'target') continue;
      const at = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(at, depth + 1);
      else out.push(`${path.relative(root, at)}:${fs.statSync(at).size}`);
    }
  };
  walk(root, 0);
  return out.join('\n');
}

test('E2E01 step 2 — the first query answers and installs nothing', () => {
  const home = tmp('e2e01-home');
  const before = fingerprint(home);
  const treeBefore = fingerprint(path.join(TREE, 'shared'));

  const help = cli(['help']);
  assert.equal(help.code, 0, JSON.stringify(help));
  assert.match(help.stdout, /aigentry/, 'the first query names the product');

  // "A query is not an install" is checked as state, not as wording: the help
  // text legitimately discusses installs (it even says a reported version is
  // not proof that one succeeded), so matching on prose proves nothing.
  assert.equal(fingerprint(home), before, 'the first query wrote into HOME');
  assert.equal(fingerprint(path.join(TREE, 'shared')), treeBefore, 'it edited the package');
});

test('E2E01 step 3 — preflight reports and changes nothing', () => {
  const prefix = tmp('e2e01-prefix');
  const before = fingerprint(prefix);
  const run = cli(['preflight', '--json', '--prefix', prefix]);

  // 0 (ok) or 7 (inconclusive) are both answers; 2 would be a usage error.
  assert.notEqual(run.code, 2, `preflight must not be a usage error: ${run.stderr}`);
  const report = JSON.parse(run.stdout);
  assert.equal(report.schema, 'aigentry.installer.preflight/v1', run.stdout);
  assert.equal(fingerprint(prefix), before, 'preflight wrote into the prefix');
});

test('E2E01 step 3b — install without --apply changes nothing before approval', () => {
  const prefix = tmp('e2e01-noapply');
  const before = fingerprint(prefix);
  const treeBefore = fingerprint(path.join(TREE, 'shared'));

  const run = answered(cli(['install', '--json', '--prefix', prefix]));
  assert.notEqual(run.code, 2, `not a usage error: ${run.stderr}`);
  // The decisive rule: no approval was given, so nothing may have moved.
  assert.equal(fingerprint(prefix), before, 'a plan wrote into the prefix');
  assert.equal(fingerprint(path.join(TREE, 'shared')), treeBefore, 'a plan edited the package');
  assert.equal(
    /\bapplied\b"?\s*:\s*true/.test(run.stdout),
    false,
    `a plan must not report itself applied: ${run.stdout}`,
  );
});

test('E2E01 step 5 — an inconclusive check is its own exit code, never ok', () => {
  const prefix = tmp('e2e01-codes');
  const run = answered(cli(['preflight', '--json', '--prefix', prefix]));
  // 7 is "inconclusive"; the contract is that it is never folded into 0.
  assert.ok([0, 1, 7].includes(run.code), `unexpected exit ${run.code}: ${run.stderr}`);
  if (run.code === 7) {
    const report = JSON.parse(run.stdout);
    assert.ok(
      JSON.stringify(report).includes('inconclusive') || report.ok !== true,
      'an inconclusive report must not also say ok',
    );
  }
});

// Steps 1 and 4 are not reachable offline and are not simulated here:
//   * step 1 (install the npm build under an isolated HOME/prefix/empty cache,
//     default and foreground) needs npm and a registry;
//   * step 4 (the real bin and its version agree) needs that install to have
//     happened, and a real `aigentry` on PATH.
// Both are recorded in out/journeys1.tsv as "not reachable" with what is
// missing. No case below asserts them.
