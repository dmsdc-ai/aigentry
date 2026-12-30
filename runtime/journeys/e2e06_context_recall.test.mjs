// E2E06 — synthetic memory over projects P/Q and tasks T1/T2/T3, with allowed
// and excluded documents; after a restart, compare recall, search and omitted
// fields.
//
// Spec: the contract-distinguishing value of the session and of the update
// time, the difference between a missing field and an empty array, the allowed
// scope, and the protected format (E01-N, E03-B, E04-CH, E05-X, E07-X).
//
// Highest surface that exists: the `context` op through the engine (the
// `context.mjs` adapter wraps the same op). Pure decision, so a restart is
// modelled as asking again with the same facts — which is exactly what a
// restarted caller does.

import test from 'node:test';
import assert from 'node:assert/strict';
import { op } from './_harness.mjs';

const item = (id, extra = {}) => ({
  id,
  project: 'project-p',
  owner: 'owner-dummy',
  estimated_tokens: 10,
  generation: 1,
  ...extra,
});

function select(extra = {}) {
  return op('context', {
    project: 'project-p',
    owner: 'owner-dummy',
    task: 'dummy task terms',
    current_generation: 1,
    items: [item('item-1'), item('item-2')],
    ...extra,
  });
}

test('E2E06 step 1 — recall answers within the allowed scope only', () => {
  const answer = select();
  assert.ok(answer.result, JSON.stringify(answer));
  const text = JSON.stringify(answer.result);
  // An item from another project is not in this project's scope.
  const foreign = select({
    items: [item('item-1'), item('item-foreign', { project: 'project-q' })],
  });
  assert.ok(foreign.result, JSON.stringify(foreign));
  // "Recalled" is the `included` list. The out-of-scope item must not be in it
  // — and it must appear in `excluded` with its reason, because a silent
  // omission and a scoped-out item are different things.
  const included = JSON.stringify(foreign.result.included ?? []);
  assert.equal(
    included.includes('item-foreign'),
    false,
    `an out-of-scope item was recalled: ${included}`,
  );
  assert.match(
    JSON.stringify(foreign.result.excluded ?? []),
    /item-foreign.*other_project/,
    JSON.stringify(foreign.result.excluded),
  );
  assert.equal(foreign.result.external_requests, 0, 'recall made an external request');
  assert.ok(text.length > 0, text);
});

test('E2E06 step 2 — a missing field and an empty array are different', () => {
  const empty = select({ items: [] });
  const missing = op('context', {
    project: 'project-p',
    owner: 'owner-dummy',
    task: 'dummy task terms',
    current_generation: 1,
  });
  assert.ok(empty.result, JSON.stringify(empty));
  assert.equal(missing.error, 'items_must_be_array', JSON.stringify(missing));
  // "Nobody sent any items" is an answerable request; "there is no items field"
  // is a shape error. They must not collapse into one another.
  assert.notDeepEqual(empty, missing, 'an empty array answered as a missing field');
});

test('E2E06 step 3 — a stale generation is refused, not silently served', () => {
  const current = select({ request_generation: 1 });
  const stale = select({ request_generation: 0 });
  assert.ok(current.result, JSON.stringify(current));
  assert.equal(stale.error, 'stale_request', JSON.stringify(stale));
});

test('E2E06 step 4 — a revoked or out-of-generation item is excluded with a reason', () => {
  // Each item states every access fact and differs from the live one in a single
  // fact. A fact left unstated would exclude it first, under another name.
  const permitted = { visibility: 'permitted', revoked: false };
  const answer = select({
    budget_tokens: 100,
    items: [
      item('item-live', permitted),
      item('item-revoked', { ...permitted, revoked: true }),
      item('item-old', { ...permitted, generation: 0 }),
    ],
  });
  assert.ok(answer.result, JSON.stringify(answer));
  // The live item is recalled, so the other two are not out for a shared cause.
  assert.deepEqual(answer.result.included.map((row) => row.id), ['item-live'],
    JSON.stringify(answer.result));
  // An exclusion says why; it is not a silent omission.
  assert.deepEqual(answer.result.excluded, [
    { id: 'item-revoked', reason: 'revoked' },
    { id: 'item-old', reason: 'stale_generation' },
  ]);
});

test('E2E06 step 5 — an item with no estimate is refused, never counted as zero', () => {
  // The estimate is required once a budget is stated — without one the answer
  // is `budget_unknown` and nothing is counted at all, which is the other half
  // of the same rule and is asserted first.
  const noBudget = select();
  assert.equal(noBudget.result.status, 'budget_unknown', JSON.stringify(noBudget.result));
  assert.deepEqual(noBudget.result.included, [], 'items were included with no budget');

  const answer = select({
    budget_tokens: 100,
    // Live in every other respect — owned, in scope, current generation, and
    // observed as permitted and not revoked — so it reaches the estimate check
    // instead of being scoped out before it. A fact left unstated is itself a
    // ground for exclusion.
    items: [
      item('item-1', { visibility: 'permitted', revoked: false }),
      {
        id: 'item-nocost',
        project: 'project-p',
        owner: 'owner-dummy',
        generation: 1,
        visibility: 'permitted',
        revoked: false,
      },
    ],
  });
  assert.equal(answer.error, 'item_estimate_required', JSON.stringify(answer));
});

test('E2E06 step 6 — a restarted caller asking again gets the same answer', () => {
  const first = select();
  const second = select();
  assert.deepEqual(first, second, 'the same facts gave two different recalls');
});

// Not reachable today, not simulated:
//   * search as a user surface (the spec's 검색 leg) — missing: a product
//     command or adapter for search; the op selects from items the caller
//     already holds and does not search a store;
//   * a genuine restart with persisted memory — missing: the memory store
//     surface; the op is pure and holds nothing across calls.
