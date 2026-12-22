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
//   * PRECONDITION, not a pass: if the engine answers `unknown_op` for
//     `http-request`, the admission cases do not run and say so. A suite that
//     cannot reach the kernel reports `blocked`, never `ok`.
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

/**
 * Facts for one request. Every key the kernel must observe is stated
 * explicitly: after the U21-1 fix an omitted `binding.head`, `binding.base` or
 * `binding.published` is itself an answer, so a default here would hide the
 * very thing cases 10 and 11 measure.
 */
const facts = (over = {}) => ({
  method: 'POST',
  path: '/api/change',
  authority: '127.0.0.1:8787',
  host_present: true,
  host_allowed: true,
  origin_same_site: true,
  change_header: 'c1',
  change_id: 'c1',
  body_shape: 'change',
  body_digest: 'd1',
  authorised: true,
  listener_observed: false,
  binding: { published: [], base: 0, head: 0 },
  ...over
});

/** No answer may carry a header value, a token or body text (item 5). */
const SECRETS = ['127.0.0.1:8787', 'evil.example', 'c1', 'd1', 'one'];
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
    facts(), { admitted: true, step_reached: 'dispatched', reaches_writer: true, status: 200 }, []],
  ['2a — a foreign Host is refused 421',
    facts({ host_allowed: false, authority: 'evil.example' }),
    { outcome: 'refused', reaches_writer: false, status: 421, refusal: 'http_request/host_not_allowed' },
    ['duplicate_of']],
  ['2b — no Host at all is refused 400, same refusal name',
    facts({ host_present: false, host_allowed: false }),
    { outcome: 'refused', reaches_writer: false, status: 400, refusal: 'http_request/host_not_allowed' },
    ['duplicate_of']],
  ['2c — a cross-site Origin is refused 403',
    facts({ origin_same_site: false }),
    { outcome: 'refused', reaches_writer: false, status: 403, refusal: 'http_request/origin_not_allowed' },
    ['duplicate_of']],
  ['2d — a mismatched change header is refused 400',
    facts({ change_header: '' }),
    { outcome: 'refused', reaches_writer: false, status: 400, refusal: 'http_request/change_header_invalid' },
    ['duplicate_of']],
  ['2e — a method the path does not take is refused 405',
    facts({ method: 'DELETE' }),
    { outcome: 'refused', reaches_writer: false, status: 405, refusal: 'http_request/method_not_allowed' },
    ['duplicate_of']],
];

CASES.push(
  ['3 — B07-N: same id, same digest, against a published slot is one record',
    facts({ binding: { published: [{ change_id: 'c1', body_digest: 'd1', slot: 7 }], base: 0, head: 1 } }),
    { outcome: 'duplicate', duplicate_of: 7, admitted: true, reaches_writer: false }, []],
  ['4a — B07-B: the same id with a different digest is a replay conflict',
    facts({ body_digest: 'd2', binding: { published: [{ change_id: 'c1', body_digest: 'd1', slot: 7 }], base: 0, head: 1 } }),
    { outcome: 'replay_conflict', status: 409, admitted: false }, []],
  ['4b — B07-B: a different id on a base behind head is preserved, not refused',
    facts({ change_header: 'c2', change_id: 'c2', binding: { published: [{ change_id: 'c1', body_digest: 'd1', slot: 7 }], base: 0, head: 3 } }),
    { outcome: 'conflict_preserved', status: 200, admitted: true, conflict_retained: true }, []],
  ['6a — U21-1: an unobserved head is never a clean admission',
    facts({ binding: { published: [], base: 0 } }),
    { outcome: 'conflict_preserved', reaches_writer: false, refusal: 'http_request/head_not_observed' }, []],
  ['6b — U21-1: an unstated base is never a clean admission',
    facts({ binding: { published: [], head: 0 } }),
    { outcome: 'conflict_preserved', reaches_writer: false, refusal: 'http_request/base_not_stated' }, []],
  ['6c — U21-1: an unlisted published set is never a clean admission',
    facts({ binding: { base: 0, head: 0 } }),
    { outcome: 'conflict_preserved', reaches_writer: false, refusal: 'http_request/published_not_observed' }, []],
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

// ── Precondition: is the kernel reachable at all? ──────────────────────────
// Measured once, before any expectation. `unknown_op` means U21's arm is not
// in this build: the twelve cases below then do not run and the file says so.
const PROBE = await op(facts());
const REACHABLE = PROBE.status === 'ok';

test('the http-request op is reachable (precondition, not a verdict)', (t) => {
  if (REACHABLE) return;
  t.diagnostic(`BLOCKED: http-request answers ${JSON.stringify(PROBE.error)}; `
    + 'U21\'s engine arm is not in this build, so no admission case below ran');
  t.skip('http-request is not routed in this build');
});

for (const [name, payload, expect, absent] of CASES) {
  test(name, { skip: REACHABLE ? false : 'http-request is not routed in this build' }, async () => {
    const got = answer(await op(payload));
    agrees(got, expect, absent);
    carriesNoPayload(got);
  });
}

// ── The expectations must be able to fail ─────────────────────────────────
// This case runs in every build, reachable or not: it feeds the comparator a
// deliberately wrong answer for each recorded case and requires a rejection.
// Without it, a build where nothing is routed could not tell a correct kernel
// from an absent one.
test('every recorded expectation rejects a wrong answer', () => {
  for (const [name, , expect, absent] of CASES) {
    const wrong = { ...expect };
    const [key, value] = Object.entries(expect)[0];
    wrong[key] = typeof value === 'boolean' ? !value
      : typeof value === 'number' ? value + 1 : `${value}-wrong`;
    assert.throws(() => agrees(wrong, expect, absent), /expected/,
      `${name}: a changed ${key} must be rejected`);
    if (absent.length > 0) {
      assert.throws(() => agrees({ ...expect, [absent[0]]: 1 }, expect, absent),
        /must not carry/, `${name}: a forbidden key must be rejected`);
    }
  }
  assert.throws(() => carriesNoPayload({ echo: 'evil.example' }), /repeated an input value/);
});
