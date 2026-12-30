// U21 — the engine's `http-request` admission verdict, compared against the
// recorded HTTP contract (`compat/http/handler.test.mjs`, `HTTP.md`).
//
// Requested by `u21http2-tester-request.md`. U21 adds no file under
// `runtime/compat/http/`; it lives beside the recorded contract instead.
//
// Scope, up front:
//   * NOTHING LISTENS. No socket, no port, no listener is bound or assumed.
//     `journeys1.tsv:84` records that there is no listener in this tree, so
//     nothing here claims listener behaviour; E2E14 s5 and the live half of
//     E2E09 stay `not reachable` in `journeys/cases.tsv`.
//   * The op is reached with `requestBatch` against the release binary, because
//     `ALLOWED_OPS` in `adapter/cli.mjs` does not carry `http-request`.
//   * No header value, token or body text is asserted or printed: every case
//     states facts and reads back a verdict.
//   * THE ROUTE IS REQUIRED: a build that does not answer the current
//     `http-request` shape fails here. No case is ever skipped.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { requestBatch } from '../../adapter/client.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, '..', '..', 'target', 'release',
  process.platform === 'win32' ? 'aigentry-runtime.exe' : 'aigentry-runtime');

const digest = async (file) => createHash('sha256')
  .update(await fsp.readFile(file)).digest('hex');

const ART = {
  path: BIN, platform: process.platform, arch: process.arch, sha256: await digest(BIN)
};

/** One frame in, one settlement out. `id` is unique per call, as v1 requires. */
let seq = 0;
async function op(payload) {
  const id = `u21-${++seq}`;
  const { settlements } = await requestBatch({
    artifact: ART, cwd: os.tmpdir(), requests: [{ version: 1, id, op: 'http-request', payload }]
  });
  assert.equal(settlements.length, 1, 'one frame must settle exactly once');
  return settlements[0];
}

/** The settled answer as an object, or the engine's error category. */
const answer = (s) => (s.status === 'ok' ? JSON.parse(s.resultText) : { engineError: s.error });

/** The request as the adapter observed it: what the caller wrote, not proof. */
const observed = (over = {}) => ({
  method: 'POST',
  authority: '127.0.0.1:8787',
  origin: 'http://127.0.0.1:8787',
  headers: { 'x-aigentry-change': 'c1' },
  path: '/api/change',
  body_shape: 'change',
  ...over
});

/**
 * Facts for one request. Every key the kernel must observe is stated
 * explicitly: after the U21-1 fix an omitted `binding.head`, `binding.base` or
 * `binding.published` is itself an answer, so a default here would hide the
 * very thing cases 6a to 6e measure.
 *
 * The listener binding is a stated dummy: none of its addresses is opened.
 */
const facts = (over = {}) => ({
  listener_binding: {
    lease_generation: 4, local_addr: '127.0.0.1:8787', accepted_peer_addr: '127.0.0.1:52001'
  },
  held_lease_generation: 4,
  bound_local_addr: '127.0.0.1:8787',
  observed: observed(),
  binding: { change_id: 'c1', body_digest: 'd1', published: [], base: 'r0', head: 'r0' },
  ...over
});

/** The one change the store already holds in cases 3, 4a, 4b and 6d. */
const PUBLISHED = [{ change_id: 'c1', body_digest: 'd1', base: 'r0', slot: 7 }];

/** No answer may carry a header value, a token or body text (item 5). */
const SECRETS = ['127.0.0.1:8787', '127.0.0.1:52001', 'evil.example', 'c1', 'c2', 'd1', 'd2',
  'r0', 'r1', 'r3', 'one'];
function carriesNoPayload(got, allow = []) {
  const text = JSON.stringify(got);
  for (const s of SECRETS) {
    if (allow.includes(s)) continue;
    assert.ok(!text.includes(s), `the answer repeated an input value: ${s}`);
  }
}

/**
 * The eleven recorded expectations. `expect` is compared key by key, so an
 * answer that adds keys is allowed and an answer that changes one is not.
 * `absent` names keys that must not appear at all.
 */
const CASES = [
  ['1 — a recorded valid /api/change POST is dispatched',
    facts(),
    { outcome: 'admitted', admitted: true, step_reached: 'dispatched', would_reach_writer: true,
      conflict_retained: false, status: 200, reasons: [] },
    ['duplicate_of']],
  ['2a — a foreign Host is refused 421',
    facts({ observed: observed({ authority: 'evil.example' }) }),
    { outcome: 'refused', admitted: false, step_reached: 'connection_boundary', would_reach_writer: false,
      conflict_retained: false, status: 421, reasons: ['http_request/host_not_allowed'] },
    ['duplicate_of']],
  ['2b — no Host at all is refused 400, same refusal name',
    facts({ observed: observed({ authority: '' }) }),
    { outcome: 'refused', admitted: false, step_reached: 'connection_boundary', would_reach_writer: false,
      conflict_retained: false, status: 400, reasons: ['http_request/host_not_allowed'] },
    ['duplicate_of']],
  ['2c — a cross-site Origin is refused 403',
    facts({ observed: observed({ origin: 'http://evil.example' }) }),
    { outcome: 'refused', admitted: false, step_reached: 'path_origin_format', would_reach_writer: false,
      conflict_retained: false, status: 403, reasons: ['http_request/origin_not_allowed'] },
    ['duplicate_of']],
  ['2d — a mismatched change header is refused 400',
    facts({ observed: observed({ headers: { 'x-aigentry-change': '' } }) }),
    { outcome: 'refused', admitted: false, step_reached: 'path_origin_format', would_reach_writer: false,
      conflict_retained: false, status: 400, reasons: ['http_request/change_header_invalid'] },
    ['duplicate_of']],
  ['2e — a method the path does not take is refused 405',
    facts({ observed: observed({ method: 'DELETE' }) }),
    { outcome: 'refused', admitted: false, step_reached: 'path_origin_format', would_reach_writer: false,
      conflict_retained: false, status: 405, reasons: ['http_request/method_not_allowed'] },
    ['duplicate_of']],
];

CASES.push(
  ['3 — B07-N: same id, same digest, against a published slot is one record',
    facts({ binding: { change_id: 'c1', body_digest: 'd1', published: PUBLISHED, base: 'r0', head: 'r1' } }),
    { outcome: 'duplicate', duplicate_of: 7, admitted: true, would_reach_writer: false,
      conflict_retained: false, reasons: [] }, []],
  ['4a — B07-B: the same id with a different digest is a replay conflict',
    facts({ binding: { change_id: 'c1', body_digest: 'd2', published: PUBLISHED, base: 'r0', head: 'r1' } }),
    { outcome: 'replay_conflict', status: 409, admitted: false, would_reach_writer: false,
      conflict_retained: false, reasons: [] }, ['duplicate_of']],
  ['4b — B07-B: a different id on a base behind head is preserved, not refused',
    facts({
      observed: observed({ headers: { 'x-aigentry-change': 'c2' } }),
      binding: { change_id: 'c2', body_digest: 'd1', published: PUBLISHED, base: 'r0', head: 'r3' }
    }),
    { outcome: 'conflict_preserved', status: 200, admitted: true, would_reach_writer: true,
      conflict_retained: true, reasons: [] }, ['duplicate_of']],
  ['6a — U21-1: an unobserved head is never a clean admission',
    facts({ binding: { change_id: 'c1', body_digest: 'd1', published: [], base: 'r0' } }),
    { outcome: 'conflict_preserved', step_reached: 'dispatched', would_reach_writer: false,
      conflict_retained: true, reasons: ['http_request/head_not_observed'] }, ['duplicate_of']],
  // An empty store does not stand in for a base. A raw body without one is another
  // matter: the HTTP layer refuses it with 400 before any of these facts exist.
  ['6b — U21-1: an unstated base is never a clean admission',
    facts({ binding: { change_id: 'c1', body_digest: 'd1', published: [], head: 'r0' } }),
    { section: 'B07', outcome: 'conflict_preserved', admitted: true, step_reached: 'dispatched', status: 200,
      would_reach_writer: false, admission_is_not_authority: true, conflict_retained: true,
      retracts_change: false, reasons: ['http_request/base_not_stated'] }, ['reaches_writer', 'duplicate_of']],
  ['6c — U21-1: an unlisted published set is never a clean admission',
    facts({ binding: { change_id: 'c1', body_digest: 'd1', base: 'r0', head: 'r0' } }),
    { outcome: 'conflict_preserved', step_reached: 'dispatched', would_reach_writer: false,
      conflict_retained: true, reasons: ['http_request/published_not_observed'] }, ['duplicate_of']],
  // The other half of 6b: the same gap where the store already holds a change.
  ['6d — U21-1: an unstated base against a published change is never a clean admission',
    facts({
      observed: observed({ headers: { 'x-aigentry-change': 'c2' } }),
      binding: { change_id: 'c2', body_digest: 'd2', published: PUBLISHED, head: 'r0' }
    }),
    { outcome: 'conflict_preserved', step_reached: 'dispatched', would_reach_writer: false,
      conflict_retained: true, reasons: ['http_request/base_not_stated'] }, ['duplicate_of']],
  // Leaving out the head as well must not give a cleaner answer than 6a or 6b.
  ['6e — U21-1: a base and a head both left out are never a clean admission',
    facts({ binding: { change_id: 'c1', body_digest: 'd1', published: [] } }),
    { section: 'B07', outcome: 'conflict_preserved', admitted: true, step_reached: 'dispatched', status: 200,
      would_reach_writer: false, admission_is_not_authority: true, conflict_retained: true,
      retracts_change: false, reasons: ['http_request/base_not_stated'] }, ['reaches_writer', 'duplicate_of']],
);

/** Compare only the stated keys; an extra key is allowed, a changed one is not. */
function agrees(got, expect, absent) {
  for (const [k, v] of Object.entries(expect)) {
    assert.deepEqual(got[k], v, `${k}: expected ${JSON.stringify(v)}, got ${JSON.stringify(got[k])}`);
  }
  for (const k of absent) {
    assert.ok(!Object.hasOwn(got, k), `the answer must not carry ${k}`);
  }
}

// ── The route is required ──────────────────────────────────────────────────
// A build without the current `http-request` arm fails here with the engine's
// own error, and fails every admission case below.
test('the http-request op is reachable (precondition, not a verdict)', async () => {
  const probe = await op(facts());
  assert.equal(probe.status, 'ok',
    `http-request must be routed; the engine answers ${JSON.stringify(probe.error)}`);
  // A request that states its own authorisation is refused for the field
  // existing, whatever its value and whatever else is missing.
  for (const payload of [facts({ authorised: true }), { authorised: false }]) {
    const refused = await op(payload);
    assert.notEqual(refused.status, 'ok', 'a stated authorisation must be refused');
    assert.match(String(JSON.stringify(refused.error)), /"http_request\/authorisation_in_request"/);
  }
});

for (const [name, payload, expect, absent] of CASES) {
  test(name, async () => {
    const got = answer(await op(payload));
    // On every answer: a classification, not an authority, and nothing retracted.
    agrees(got, { ...expect, admission_is_not_authority: true, retracts_change: false },
      [...absent, 'reaches_writer']);
    carriesNoPayload(got);
  });
}

// ── The expectations must be able to fail ─────────────────────────────────
// This case asks the engine nothing: it feeds the comparator a deliberately
// wrong answer for every key of every recorded case and requires a rejection.
test('every recorded expectation rejects a wrong answer', () => {
  for (const [name, , expect, absent] of CASES) {
    for (const [key, value] of Object.entries(expect)) {
      const wrong = { ...expect };
      wrong[key] = typeof value === 'boolean' ? !value
        : typeof value === 'number' ? value + 1 : `${value}-wrong`;
      assert.throws(() => agrees(wrong, expect, absent), /expected/,
        `${name}: a changed ${key} must be rejected`);
    }
    if (absent.length > 0) {
      assert.throws(() => agrees({ ...expect, [absent[0]]: 1 }, expect, absent),
        /must not carry/, `${name}: a forbidden key must be rejected`);
    }
  }
  assert.throws(() => carriesNoPayload({ echo: 'evil.example' }), /repeated an input value/);
});
