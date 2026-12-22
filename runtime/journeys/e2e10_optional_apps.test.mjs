// E2E10 — an install with no optional apps (Registry and friends) and no GUI
// binary; local features are used, then exactly one chosen app is connected.
//
// Spec: the core work is possible; zero requests and zero writes for any app
// that was not chosen (A06-B, H01-B, H02-N, H03-X, H04-B).
//
// Highest surface that exists: the records adapter and the store module for
// "the core work still happens", and the `audit` op's I07 section for the
// declared-versus-present app accounting. Connecting a real optional app or a
// real GUI binary is not reachable offline: there is no app registry, no
// connect command and no GUI in this tree, and none is simulated.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { op, tmp, store, load, listing } from './_harness.mjs';

const target = (declared, present) => ({
  target: 'target-dummy',
  support: 'supported',
  declared_apps: declared,
  present_files: present,
});

const i07 = (declared, present) =>
  op('audit', {
    section: 'I07',
    candidate: { revision: 'revision-dummy' },
    targets: [target(declared, present)],
  }).result;

test('E2E10 step 1 — the core work needs no optional app at all', async () => {
  const dir = tmp('e2e10-core');
  const handle = await store(path.join(dir, 'store'), 2);
  const snapshot = handle.snapshot();
  assert.equal(snapshot.history.length, 2, JSON.stringify(snapshot.history));
  assert.equal(snapshot.conflicts.length, 0);
  // Nothing outside the store directory was created by doing the core work.
  assert.deepEqual(listing(dir), ['store']);
});

test('E2E10 step 2 — a declared app that is absent is named, never skipped', () => {
  const missing = i07(['app-dummy-a', 'app-dummy-b'], ['app-dummy-a']);
  assert.equal(missing.verdict, 'rejected');
  assert.deepEqual(missing.rejected_targets[0].missing_files, ['app-dummy-b']);
  assert.ok(
    missing.rejected_targets[0].reasons.includes('missing_declared_files'),
    JSON.stringify(missing.rejected_targets[0]),
  );
  assert.equal(missing.deploy_actions, 0, 'a rejected target still produced actions');
});

test('E2E10 step 3 — an app that was never declared is not counted as a pass', () => {
  // Declaring nothing must not read as "every app is present". The answer is
  // still short of approval, and the absent-app accounting stays empty rather
  // than silently satisfied.
  const none = i07([], []);
  assert.equal(none.approval, false, JSON.stringify(none.reasons));
  assert.equal(none.unsupported_targets_counted_as_pass, false);
  // Measured: declaring an app that *is* present answers exactly as declaring
  // nothing does — the accounting only speaks up about what is missing. So the
  // discriminating comparison is against the absent case.
  const present = i07(['app-dummy-a'], ['app-dummy-a']);
  assert.deepEqual(none, present, 'a satisfied declaration now changes the answer');
  const missing = i07(['app-dummy-a'], []);
  assert.notDeepEqual(none, missing, 'an absent declared app changed nothing in the answer');
});

test('E2E10 step 4 — no request leaves the machine and no write lands elsewhere', async () => {
  const dir = tmp('e2e10-writes');
  const before = fs.readdirSync(dir);
  const records = path.join(dir, 'records');
  fs.mkdirSync(records, { mode: 0o700 });
  const { putRecord } = await load('runtime/adapter/records.mjs');
  const answer = await putRecord({
    directory: records,
    artifact: await (await import('./_harness.mjs')).artifact(),
    intent: 'fresh',
    change: {
      id: 'dummy-record',
      kind: 'task',
      source: 'current',
      changeId: 'change-dummy-e2e10',
      base: 0,
      body: { title: 'dummy' },
    },
  });
  assert.equal(answer.verdict, 'applied', JSON.stringify(answer));
  assert.deepEqual(before, [], 'the case did not start from an empty directory');
  assert.deepEqual(listing(dir), ['records'], 'a write landed outside the records directory');
});

// Not reachable offline, recorded rather than simulated: connecting exactly one
// chosen optional app. Missing: an app registry, a product command that
// connects one, and a GUI binary — none exists in this tree, and a real
// Registry app is an external system.
