// E2E12 — convert an old store to the new layout, make two or more kinds of
// further write and a conflict, then go back with the old reader.
//
// Spec: REC01–REC12 pass, every committed write and every conflict is
// preserved, and the conversion is blocked outright when that is impossible
// (G05-X, G07-N, G09-X).
//
// Highest surface that exists: the `downgrade-decide` op (g7b) for the
// decision, and the store module for the writes and the conflict. Executing a
// conversion is not reachable: no op, adapter or command converts a store, and
// there is no second-layout reader in this tree to re-read one with.

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { op, tmp, store } from './_harness.mjs';
import { facts, reader } from './_facts.mjs';

const decide = (overrides) => op('downgrade-decide', { facts: facts(overrides) });

test('E2E12 step 1 — two kinds of further write and a conflict all survive', async () => {
  const dir = tmp('e2e12-writes');
  const handle = await store(path.join(dir, 'store'), 2);
  // A second kind of write, on its own record.
  handle.apply({
    id: 'dummy-note',
    kind: 'note',
    source: 'current',
    changeId: 'change-dummy-note-1',
    base: 0,
    body: { text: 'dummy note' },
  });
  // A conflict: a second writer at a base the head has already moved past.
  handle.apply({
    id: 'dummy-record',
    kind: 'task',
    source: 'legacy',
    changeId: 'change-dummy-conflict-1',
    base: 1,
    body: { title: 'dummy conflicting' },
  });
  const snapshot = handle.snapshot();
  assert.equal(snapshot.history.length, 4, JSON.stringify(snapshot.history.map((h) => h.changeId)));
  assert.ok(snapshot.conflicts.length >= 1, 'the conflict was not preserved');
  const ids = snapshot.records.map((record) => record.id).sort();
  assert.deepEqual(ids, ['dummy-note', 'dummy-record'], `the writes are ${ids.join(', ')}`);
  const kinds = snapshot.records.map((record) => record.kind).sort();
  assert.deepEqual(kinds, ['note', 'task'], `one kind of write is gone: ${kinds.join(', ')}`);
});

test('E2E12 step 2 — an unproven way back only blocks what is really there', () => {
  const sound = decide({});
  assert.equal(sound.result.decision, 'plan', JSON.stringify(sound));
  // Measured rule: an unproven reverse conversion is not on its own a blocker.
  // It blocks exactly when the store holds something the target cannot read,
  // so the two facts have to be stated together.
  const noWayBack = decide(reader({ reverseConversionProven: false }));
  assert.equal(noWayBack.result.decision, 'plan', JSON.stringify(noWayBack.result));
  const stranger = decide(reader({ layouts: [1] }));
  assert.equal(stranger.result.decision, 'blocked-lossless-impossible', JSON.stringify(stranger.result));
  assert.equal(stranger.result.reason, 'layout-not-read');
});

test('E2E12 step 3 — content the reader cannot read blocks the conversion', () => {
  const base = facts();
  const pairs = [
    ['readsCheckpoints', { checkpointThrough: { observed: true, value: 1 } }, 'checkpoint-not-readable'],
    ['readsDelta', { deltaPresent: { observed: true, value: true } }, 'delta-not-readable'],
    [
      'readsUnknownFields',
      { unknownFieldsPresent: { observed: true, value: true } },
      'unknown-fields-not-readable',
    ],
  ];
  for (const [capability, present, reason] of pairs) {
    const overrides = {
      format: { ...base.format, ...present },
      target: {
        observed: true,
        value: { ...base.target.value, [capability]: false, reverseConversionProven: false },
      },
    };
    const answer = decide(overrides).result;
    assert.equal(answer.decision, 'blocked-lossless-impossible', `${capability}: ${JSON.stringify(answer)}`);
    assert.equal(answer.reason, reason, JSON.stringify(answer));
    // The same content with a proven way back is allowed again: the block is
    // about losing the data, not about the capability flag by itself.
    overrides.target.value.reverseConversionProven = true;
    assert.equal(decide(overrides).result.decision, 'plan', `${capability} stayed blocked`);
  }
});

test('E2E12 step 4 — a plan never switches the active store by itself', () => {
  const answer = decide({}).result;
  assert.equal(answer.switchesActiveStore, false);
  assert.equal(answer.preservedReference !== undefined, true, JSON.stringify(answer));
  assert.ok(Array.isArray(answer.steps) && answer.steps.length > 0, JSON.stringify(answer));
});

// Not reachable offline, recorded rather than simulated: actually performing
// the conversion and re-reading the result with a real old reader. Missing: a
// conversion op or adapter (the decision kernel plans, nothing executes), and a
// second-layout reader to re-open the converted store with.

// ── J8 · a step g7c makes measurable ───────────────────────────────────────
//
// Spec (E2E12): "if it is impossible, the conversion is blocked". A request
// that is merely half-built is not the same thing as a store with nothing in
// it, and until g7c the two were one answer: `{observed: true}` with no value
// was read as a definite absence. Now it is refused, while an explicit null
// still means "looked, and there is nothing".
test('E2E12 step 6 — a half-built fact sheet is refused, not read as an absence', () => {
  const base = facts();
  for (const key of ['target', 'referencePoint', 'preserved', 'writersStopped', 'cancelled']) {
    const truncated = op('downgrade-decide', { facts: { ...base, [key]: { observed: true } } });
    assert.deepEqual(
      truncated,
      { error: 'downgrade/facts-malformed' },
      `a valueless ${key} was decided: ${JSON.stringify(truncated)}`,
    );
    const stated = op('downgrade-decide', {
      facts: { ...base, [key]: { observed: true, value: null } },
    });
    assert.ok(stated.result, `an explicit null ${key} was refused: ${JSON.stringify(stated)}`);
  }
});
