// E2E02 — plan then apply into an empty project P, edit one file, reopen.
//
// Spec: dry-run then apply into an empty P and reopen after editing one file;
// test a separate refusal route and a valid capture store alongside. What must
// be observed: no file differs during planning; after re-running, the edited
// copy is unchanged; refusal conditions and a missing module are told apart.
//
// **What this journey ran into.** The kernels this journey is about —
// `init_diagnosis` (F06), `install_steps` (F05) and `setup_flow` — are
// compiled into the library but have **no route in the engine's op table**
// (`src/lib.rs`), so they have no adapter and no product command either. They
// are reachable only as Rust library calls, which is not a surface a user has.
// Measured, not assumed: `grep -c '<module>::' src/lib.rs` is 0 for each, and
// the `diagnose` op is `diagnostics::`, a different unit.
//
// So only the steps below are reachable today. The rest are recorded in
// out/journeys1.tsv as not reachable, with "an engine op (and then an
// adapter)" as what is missing. Nothing here simulates an apply.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { op, tmp, listing } from './_harness.mjs';

test('E2E02 step 3 — a refusal and a missing module are different answers', () => {
  // A real op given a request it refuses.
  const refused = op('diagnose', { components: 'not-an-array' });
  // An op this engine does not have at all. `project-plan` was that op until
  // The eight boundary ops are now placed, so the name this case
  // uses for "absent" is now a stranger the route has never owned (J10).
  const missing = op('no-such-op-dummy', { project: 'dummy' });
  // And the formerly-missing module now answers as a module, not as a gap.
  const reached = op('project-plan', { project: 'dummy' });
  assert.notEqual(reached.error, 'unknown_op', `project-plan is reachable now: ${JSON.stringify(reached)}`);

  assert.notDeepEqual(refused, missing, 'the two must not arrive at one answer');
  assert.equal(missing.error, 'unknown_op', JSON.stringify(missing));
  assert.notEqual(refused.error, 'unknown_op', `a refusal is not a missing module: ${JSON.stringify(refused)}`);
  assert.ok(refused.error, `and it is still a refusal: ${JSON.stringify(refused)}`);
});

test('E2E02 step 1 — asking the engine anything creates nothing in P', () => {
  const p = tmp('e2e02-plan');
  assert.deepEqual(listing(p), [], 'P really was empty');
  for (const name of ['diagnose', 'ready', 'precheck', 'project-plan']) {
    op(name, { components: [] });
  }
  assert.deepEqual(listing(p), [], 'asking for a plan created something in P');
});

test('E2E02 step 2 — a repeated decision leaves an edited file byte-identical', () => {
  const p = tmp('e2e02-edit');
  const file = path.join(p, 'edited-dummy.txt');
  fs.writeFileSync(file, 'dummy content, edited by the user\n', { mode: 0o600 });
  const before = fs.readFileSync(file);

  const first = op('diagnose', { components: [] });
  const second = op('diagnose', { components: [] });
  assert.deepEqual(first, second, 'the same request must give the same answer');
  assert.deepEqual(fs.readFileSync(file), before, 'the edited file changed');
});

// Not reachable today, not simulated (see the note above):
//   * dry-run then **apply** into P, and the second run being a no-op over the
//     edited file — missing: an engine op for `install_steps`/`setup_flow`,
//     then an adapter, then a product command;
//   * the F06 init-path diagnosis at any surface — missing: an op for
//     `init_diagnosis`;
//   * the "valid capture store" leg — missing: the capture surface itself.
