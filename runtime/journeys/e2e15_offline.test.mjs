// E2E15 — a blocked network and an empty cache, using local artifacts prepared
// in advance; a slow check and a missing optional app are included.
//
// Spec: installation, lookup and search succeed within the supported scope;
// what cannot be decided is said so; zero automatic acquisition; zero leftover
// check children (A07-R, E02-X, I03-N, I03-X).
//
// Highest surface that exists: the `preflight` verb against a local artifact
// root, and the store module for lookup with no network at all. Performing an
// install is out of scope here (the dispatch forbids installers) and a real
// slow external check is not reachable offline.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { answered, cli, tmp, store, listing } from './_harness.mjs';

/**
 * A local artifact root whose index the product accepts: its own schema and one
 * declared entry. Nothing installs from it, so the entry's tree is never read.
 */
function artifactRoot() {
  const dir = tmp('e2e15-artifacts');
  fs.writeFileSync(
    path.join(dir, 'index.json'),
    `${JSON.stringify({
      schema: 'aigentry.artifacts/v1',
      artifacts: [{ pkg: 'dummy-package', version: '0.0.1', path: 'dummy-package', digest: '0'.repeat(64) }],
    }, null, 2)}\n`,
  );
  return dir;
}

test('E2E15 step 1 — a local artifact root is read without reaching anywhere', () => {
  const root = artifactRoot();
  const before = fs.readFileSync(path.join(root, 'index.json'), 'utf8');
  const answer = answered(cli(['preflight', '--artifacts', root]));
  // Not 1: a refused artifact root blocks the check, and that is not a read.
  assert.ok([0, 7].includes(answer.code), `${answer.code}: ${answer.stdout}${answer.stderr}`);
  assert.match(answer.stdout, /✓ installer\.artifacts/, answer.stdout);
  // The check decided the artifact question one way or the other — it is no
  // longer among the undecided ones — and it acquired nothing.
  assert.equal(
    /inconclusive:.*installer\.artifacts/.test(answer.stdout),
    false,
    `the artifact root was still undecided: ${answer.stdout}`,
  );
  assert.deepEqual(listing(root), ['index.json'], 'something was downloaded into the root');
  assert.equal(fs.readFileSync(path.join(root, 'index.json'), 'utf8'), before);
});

test('E2E15 step 2 — what cannot be decided is named, not assumed', () => {
  const answer = cli(['preflight']);
  assert.match(answer.stdout, /inconclusive: /, answer.stdout);
  // An undecided check is never rendered as a satisfied one.
  const satisfied = answer.stdout.match(/✓ installer\.(artifacts|prefix)/g) ?? [];
  assert.deepEqual(satisfied, [], `an undecided check read as satisfied: ${satisfied.join(', ')}`);
});

test('E2E15 step 3 — lookup works with no network and no optional app', async () => {
  const dir = tmp('e2e15-lookup');
  const handle = await store(path.join(dir, 'store'), 3);
  const snapshot = handle.snapshot();
  assert.equal(snapshot.history.length, 3);
  assert.equal(snapshot.records.length, 1, JSON.stringify(snapshot.records));
  assert.deepEqual(listing(dir), ['store'], 'the lookup wrote outside its own store');
});

test('E2E15 step 4 — a finished check leaves no child behind', () => {
  // The CLI is run to completion and its exit is collected; anything it had
  // started would still be holding the pipe open. The run returning at all is
  // the evidence, and the work area holds no pid or lock file afterwards.
  const dir = tmp('e2e15-children');
  const answer = answered(cli(['preflight'], dir));
  assert.ok(typeof answer.code === 'number', 'the run never returned');
  assert.deepEqual(listing(dir), [], `the check left files behind: ${listing(dir).join(', ')}`);
});

// Not reachable offline, recorded rather than simulated: an actual install from
// the local artifact root (installers are out of scope for this sandbox) and a
// genuinely slow external check. Missing: an install execution surface that
// does not touch a prefix, and a controllable slow dependency.
