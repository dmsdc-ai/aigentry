// E2E11 — a VM that already holds a package, edited documents, a test daemon
// and sessions runs a reinstall and an upgrade as two separate executions.
//
// Spec: process identity, sessions, settings and untracked material survive;
// only the source-managed files are refreshed per plan (F04-N, H05-R, B08-R,
// G02-N).
//
// Highest surface that exists: the `preflight` verb, which is the read-only
// half of the journey. No install or update is executed here — the dispatch
// forbids installers — and the two kernels that would plan one
// (`install_steps`, `setup_flow`) have no route, which the gap case measures.
// A real daemon and a real second execution are not reachable offline.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { answered, op, cli, tmp, TREE, RUNTIME } from './_harness.mjs';

/** A cheap fingerprint of every source-managed file the verb could touch. */
function fingerprint() {
  const seen = [];
  const walk = (dir, depth) => {
    if (depth > 3) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : 1,
    )) {
      if (entry.name === 'target' || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else seen.push(`${path.relative(TREE, full)}:${fs.statSync(full).size}`);
    }
  };
  for (const root of ['bin', 'modules', 'shared']) walk(path.join(TREE, root), 0);
  return seen.join('\n');
}

test('E2E11 step 1 — the read-only check changes nothing it reports on', () => {
  const before = fingerprint();
  const answer = cli(['preflight']);
  const after = fingerprint();
  assert.equal(after, before, 'preflight edited a source-managed file');
  assert.match(answer.stdout, /read-only/, answer.stdout + answer.stderr);
});

test('E2E11 step 2 — an undecided check is inconclusive, never a pass', () => {
  // With no prefix and no artifact root, two checks cannot be decided. They
  // must be named as inconclusive rather than counted as satisfied.
  const answer = cli(['preflight']);
  assert.match(answer.stdout, /inconclusive: .*installer\.(artifacts|prefix)/, answer.stdout);
  assert.equal(
    /✓ installer\.prefix/.test(answer.stdout),
    false,
    'an undecided prefix check reported as satisfied',
  );
});

test('E2E11 step 3 — untracked material in the work area is never in scope', () => {
  const dir = tmp('e2e11-untracked');
  const keep = path.join(dir, 'edited-dummy.md');
  fs.writeFileSync(keep, 'dummy edit\n');
  const stamp = fs.statSync(keep).mtimeMs;
  const answer = answered(cli(['preflight'], dir));
  assert.ok([0, 1, 7].includes(answer.code), `preflight exited ${answer.code}`);
  assert.equal(fs.readFileSync(keep, 'utf8'), 'dummy edit\n', 'an untracked file was rewritten');
  assert.equal(fs.statSync(keep).mtimeMs, stamp, 'an untracked file was touched');
});

test('E2E11 — an install and a setup can be planned, under one name each', () => {
  // **This gap closed in p4j4.** The old pin asserted every spelling answered
  // `unknown_op` and fired when the two ops were placed — the pin working.
  for (const name of ['install-steps', 'setup-flow']) {
    const answer = op(name, {});
    assert.notEqual(answer.error, 'unknown_op', `${name}: ${JSON.stringify(answer)}`);
  }
  for (const name of ['install_steps', 'setup_flow', 'install']) {
    assert.deepEqual(op(name, {}), { error: 'unknown_op' }, `${name} answered something`);
  }
  const lib = fs.readFileSync(path.join(RUNTIME, 'src', 'lib.rs'), 'utf8');
  for (const kernel of ['install_steps', 'setup_flow']) {
    assert.match(lib, new RegExp(`pub mod ${kernel};`), `${kernel} is not in the crate`);
    // The kernel keeps no direct call site: the op module renders it (J10).
    assert.equal(lib.split(`${kernel}::`).length - 1, 0, `${kernel} gained a direct call`);
    assert.ok(lib.includes(`${kernel}_op::dispatch`), `${kernel}_op's arm is gone`);
  }
});
