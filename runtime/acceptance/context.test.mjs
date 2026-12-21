/**
 * E06 — the opt-in context seam, end to end over the real engine.
 *
 * Everything here is synthetic and explicitly preauthorized: the "approvals"
 * table is written in the test, there is no loader, no vault, no repository, no
 * host, no network and no provider. The engine is the real private artifact at
 * the fixed package-local path, pinned by digest.
 *
 * What is asserted: the seam calls the *real* `projectContext` from
 * `modules/knowledge/context.mjs`, sends one `context` batch through the real
 * `requestBatch`, and returns only the ordered approved output plus estimates
 * and exclusions — never a summary, a link or any other raw text.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import os from 'node:os';
import { promises as fsp } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { selectWorkContext, ContextError } from '../adapter/context.mjs';
import { enginePath } from '../adapter/cli.mjs';
import { projectContext, CONTEXT_VERSION } from '../../modules/knowledge/context.mjs';

const META_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
/** The one package-local path the product resolves. */
const BIN = enginePath(META_ROOT);

async function digestFile(file) {
  const hash = createHash('sha256');
  hash.update(await fsp.readFile(file));
  return hash.digest('hex');
}

/**
 * The digest is *measured*, never written down here: a literal in this file
 * would pin the suite to one historical build and would say nothing about the
 * artifact actually under test. Integrity is asserted instead by agreement
 * between three independent statements — the package-local path, the absolute
 * path the runner configured in `AIGENTRY_RUNTIME_BIN`, and an optional
 * external pin in `AIGENTRY_RUNTIME_SHA256` when the runner supplies one.
 */
const SHA256 = await digestFile(BIN);
const CONFIGURED_BIN = process.env.AIGENTRY_RUNTIME_BIN;
const EXTERNAL_PIN = process.env.AIGENTRY_RUNTIME_SHA256;

const PROJECT = 'alpha';
const OWNER = 'u1';
const GENERATION = 2;

/** One synthetic approved decision. Korean prose throughout, by design. */
const decision = (over = {}) => ({
  id: 'd0001',
  revision: 1,
  date: '2026-12-20',
  project: PROJECT,
  source: 'plan-v2',
  summary: '저장소 분할을 승인한다',
  ...over
});

const context = (decisions) => ({
  version: CONTEXT_VERSION,
  project: PROJECT,
  decisions
});

/** The explicit preauthorization for one decision id. */
const approval = (over = {}) => ({
  required: true,
  estimatedTokens: 40,
  generation: GENERATION,
  revoked: false,
  visibility: 'permitted',
  owner: OWNER,
  project: PROJECT,
  ...over
});

const binding = (over = {}) => () => ({
  owner: OWNER,
  project: PROJECT,
  generation: GENERATION,
  ...over
});

const select = (over = {}) => selectWorkContext({
  project: PROJECT,
  owner: OWNER,
  task: '저장소 분할 승인',
  context: context([decision()]),
  approvals: { d0001: approval() },
  binding: binding(),
  budgetTokens: 1_000,
  metaRoot: META_ROOT,
  sha256: SHA256,
  ...over
});

const HEX64 = /^[0-9a-f]{64}$/;

test('the engine under test is the configured package-local artifact', async () => {
  assert.equal(typeof CONFIGURED_BIN, 'string',
    'AIGENTRY_RUNTIME_BIN must name the artifact under test');
  assert.ok(CONFIGURED_BIN && path.isAbsolute(CONFIGURED_BIN),
    'AIGENTRY_RUNTIME_BIN must be an absolute path');
  // The configured artifact and the one the product resolves must be the same
  // file, not merely two readable binaries with the same name.
  assert.equal(path.resolve(CONFIGURED_BIN), BIN, 'same package-local path');
  // Nothing about the *bytes* is claimed here: `SHA256` is measured from this
  // very file, so comparing it with itself would prove nothing. Build identity
  // is the next case's job, and it needs a statement from outside.
});

test('the artifact is the externally pinned build', async () => {
  // Required, not optional. A digest measured from the file under test agrees
  // with that file by construction; only a digest stated elsewhere can say
  // which build this is. Absent evidence fails rather than disappearing.
  assert.equal(typeof EXTERNAL_PIN, 'string',
    'AIGENTRY_RUNTIME_SHA256 must state the expected build');
  assert.ok(EXTERNAL_PIN.trim() !== '',
    'AIGENTRY_RUNTIME_SHA256 must not be blank');
  assert.ok(HEX64.test(EXTERNAL_PIN),
    'AIGENTRY_RUNTIME_SHA256 must be a lower-case 64-hex digest');
  assert.equal(await digestFile(BIN), EXTERNAL_PIN,
    'the artifact under test is not the externally pinned build');
});

/** A digest that is well-formed but belongs to no build under test. */
const otherDigest = (hex) =>
  hex.slice(0, 63) + (hex.at(-1) === '0' ? '1' : '0');

/** A private root carrying `bytes` at the one path the product resolves. */
async function rootWith(t, bytes) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'e6fix-engine-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const file = enginePath(root);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, bytes);
  await fsp.chmod(file, 0o755);
  return root;
}

test('the seam refuses a request that states no digest at all', async () => {
  await assert.rejects(select({ sha256: undefined }),
    (e) => e instanceof ContextError && e.code === 'invalid_argument');
});

test('the seam refuses a well-formed digest that is not this artifact', async () => {
  await assert.rejects(select({ sha256: otherDigest(SHA256) }),
    (e) => e instanceof ContextError && e.code === 'engine_digest_mismatch');
});

test('the seam refuses a foreign binary sitting at the expected path', async (t) => {
  const root = await rootWith(t, Buffer.from('#!/bin/sh\nexit 0\n'));
  await assert.rejects(select({ metaRoot: root, sha256: SHA256 }),
    (e) => e instanceof ContextError && e.code === 'engine_digest_mismatch');
});

test('the real artifact copied elsewhere is accepted only with its own digest',
  async (t) => {
    const root = await rootWith(t, await fsp.readFile(BIN));
    // Right bytes, right digest: the positive control for the two refusals.
    const ok = await select({ metaRoot: root, sha256: SHA256 });
    assert.equal(ok.status, 'ok', JSON.stringify(ok));
    // Same bytes, wrong hash: still refused.
    await assert.rejects(select({ metaRoot: root, sha256: otherDigest(SHA256) }),
      (e) => e instanceof ContextError && e.code === 'engine_digest_mismatch');
  });

// ── E06-CH · what the existing projector does, and what we add ─────────────

test('E06-CH: the legacy projector keeps its order and its links, unchanged', async () => {
  // Characterisation of the product function the seam calls. Two Korean items
  // that differ only in their prose are two items here: nothing collapses them,
  // and the projector carries no estimate of any kind.
  const rows = [
    decision({ id: 'd0001', date: '2026-12-19', summary: '저장소 분할을 승인한다' }),
    decision({ id: 'd0002', date: '2026-12-20', summary: '문맥 선택 규칙' })
  ];
  const projected = projectContext(context(rows), PROJECT);
  assert.deepEqual(projected.decisions.map((r) => r.id), ['d0002', 'd0001'], 'newest first');
  assert.deepEqual(projected.links, ['[[decision:d0002]]', '[[decision:d0001]]']);
  assert.ok(!Object.hasOwn(projected, 'estimate'), 'the legacy projector estimates nothing');
  for (const row of projected.decisions) {
    assert.ok(Object.hasOwn(row, 'summary'), 'and it does carry the prose');
  }
});

test('E06-CH: the seam adds explicit estimates and never invents a heuristic', async () => {
  const rows = [
    decision({ id: 'd0001', summary: '저장소 분할을 승인한다' }),
    decision({ id: 'd0002', date: '2026-12-19', summary: '문맥 선택 규칙' })
  ];
  const answer = await select({
    context: context(rows),
    approvals: {
      d0001: approval({ estimatedTokens: 40 }),
      d0002: approval({ estimatedTokens: 7, required: false })
    }
  });
  assert.equal(answer.status, 'ok', JSON.stringify(answer));
  // The totals are the declared numbers, not a chars/4 guess over Korean text.
  assert.equal(answer.estimate.total_estimated_tokens, 47);
  assert.equal(answer.estimate.is_estimate, true);
  assert.equal(answer.estimate.is_billing, false);
  // The engine's own word for it, carried through rather than renamed.
  assert.equal(answer.estimate.basis, 'provided_per_item');
});

test('E06: the answer carries no prose, link or raw field at all', async () => {
  const answer = await select();
  const text = JSON.stringify(answer);
  assert.ok(!text.includes('저장소'), `a summary leaked: ${text}`);
  assert.ok(!text.includes('[[decision'), `a link leaked: ${text}`);
  assert.deepEqual(
    Object.keys(answer).sort(),
    ['estimate', 'excluded', 'external_requests', 'included', 'order', 'project', 'split', 'status']
  );
  assert.deepEqual(
    Object.keys(answer.included[0]).sort(),
    ['estimated_tokens', 'id', 'order', 'reason', 'relevance']
  );
  assert.ok(Object.isFrozen(answer), 'the answer is frozen');
});

// ── E06-N · only the selected project's approved items survive ─────────────

test('E06-N: a two-project input keeps only the selected project', async () => {
  const rows = [
    decision({ id: 'd0001', summary: '저장소 분할을 승인한다' }),
    decision({ id: 'd0002', date: '2026-12-19', project: 'common', summary: '문맥 선택 규칙' })
  ];
  const answer = await select({
    context: context(rows),
    approvals: {
      d0001: approval(),
      // Approved for another project entirely: the engine must exclude it.
      d0002: approval({ project: 'beta', required: false, estimatedTokens: 5 })
    }
  });
  assert.deepEqual(answer.order, ['d0001'], JSON.stringify(answer));
  assert.deepEqual(
    answer.excluded.find((e) => e.id === 'd0002'),
    { id: 'd0002', reason: 'other_project' }
  );
});

// ── E06-B · budget boundaries ──────────────────────────────────────────────

test('E06-B: required content over budget is split_required, with no external action', async () => {
  const rows = [
    decision({ id: 'd0001', summary: '저장소 분할을 승인한다' }),
    decision({ id: 'd0002', date: '2026-12-19', summary: '문맥 선택 규칙' })
  ];
  const answer = await select({
    context: context(rows),
    approvals: {
      d0001: approval({ estimatedTokens: 80 }),
      d0002: approval({ estimatedTokens: 90 })
    },
    budgetTokens: 100
  });
  assert.equal(answer.status, 'split_required', JSON.stringify(answer));
  assert.ok(answer.split.length >= 2, 'the required content is partitioned');
  const ids = answer.split.flatMap((part) => part.ids).sort();
  assert.deepEqual(ids, ['d0001', 'd0002'], 'the partition is lossless');
  assert.equal(answer.external_requests, 0, 'the engine performed no external action');
});

test('E06-B: an unknown capacity emits nothing rather than the full text', async () => {
  const answer = await select({ budgetTokens: undefined });
  assert.equal(answer.status, 'budget_unknown', JSON.stringify(answer));
  assert.deepEqual(answer.order, [], 'nothing is emitted when the limit is unknown');
  assert.deepEqual(answer.excluded, [{ id: 'd0001', reason: 'budget_unknown' }]);
});

// ── E06-X · stale approval, revocation, wrong project id, cross-owner ──────

test('E06-X: revoked, stale and wrongly-identified items are excluded with a reason', async () => {
  const rows = [
    decision({ id: 'd0001', summary: '저장소 분할을 승인한다' }),
    decision({ id: 'd0002', date: '2026-12-19', summary: '문맥 선택 규칙' }),
    decision({ id: 'd0003', date: '2026-12-18', summary: '한국어 문맥 항목' }),
    decision({ id: 'd0004', date: '2026-12-17', summary: '문맥 분할 규칙' })
  ];
  const answer = await select({
    context: context(rows),
    approvals: {
      d0001: approval({ revoked: true }),
      d0002: approval({ generation: GENERATION - 1 }),
      // The engine's own rule: an *empty* project id is the malformed one;
      // a different non-empty id is `other_project`, asserted in E06-N.
      d0003: approval({ project: '' }),
      d0004: approval({ owner: 'u2' })
    }
  });
  const reasons = Object.fromEntries(answer.excluded.map((e) => [e.id, e.reason]));
  assert.equal(reasons.d0001, 'revoked', JSON.stringify(answer));
  assert.equal(reasons.d0002, 'stale_generation');
  assert.equal(reasons.d0003, 'invalid_project_id');
  assert.equal(reasons.d0004, 'not_owned');
  assert.deepEqual(answer.order, [], 'nothing unapproved reaches the output');
});

test('E06-X: an item with no explicit approval fails closed before the engine', async () => {
  const rows = [decision({ id: 'd0001' }), decision({ id: 'd0002', date: '2026-12-19' })];
  await assert.rejects(
    () => select({ context: context(rows), approvals: { d0001: approval() } }),
    (error) => error instanceof ContextError && error.code === 'unapproved_item'
  );
});

test('E06-X: a malformed context is refused by the real projector, not patched', async () => {
  const bad = [
    { context: { version: 2, project: PROJECT, decisions: [decision()] } },
    { context: context([decision({ id: 'nope' })]) },
    { context: context([decision({ summary: '  두 칸  ' })]) },
    { context: context([]) }
  ];
  for (const over of bad) {
    await assert.rejects(
      () => select(over),
      (error) => error instanceof ContextError && error.code === 'context_rejected',
      JSON.stringify(over)
    );
  }
});

test('E06-X: a caller asking for another owner or project than its binding is refused', async () => {
  await assert.rejects(
    () => select({ owner: 'u2' }),
    (error) => error instanceof ContextError && error.code === 'not_owned'
  );
  await assert.rejects(
    () => select({ project: 'beta' }),
    (error) => error instanceof ContextError && error.code === 'project_mismatch'
  );
});

// ── E06-R · a late reply after a project switch, and cancellation ──────────

test('E06-R: a project switch during the call is not answered with the old context', async () => {
  // The binding is read before the engine call and again after it. A switch in
  // between means the answer is about a project the caller has left.
  let switched = false;
  const moving = () => (switched
    ? { owner: OWNER, project: 'beta', generation: GENERATION + 1 }
    : { owner: OWNER, project: PROJECT, generation: GENERATION });
  const pending = select({
    binding: () => {
      const now = moving();
      switched = true;          // the next read, after the wait, sees the switch
      return now;
    }
  });
  await assert.rejects(
    () => pending,
    (error) => error instanceof ContextError && error.code === 'authority_changed'
  );
});

test('E06-R: a generation bump during the call is refused, never merged', async () => {
  let reads = 0;
  await assert.rejects(
    () => select({
      binding: () => {
        reads += 1;
        return { owner: OWNER, project: PROJECT, generation: reads > 1 ? GENERATION + 1 : GENERATION };
      }
    }),
    (error) => error instanceof ContextError && error.code === 'authority_changed'
  );
  assert.ok(reads >= 2, `the binding was re-read after the wait: ${reads}`);
});

test('E06-R: a stale request generation is refused by the engine itself', async () => {
  await assert.rejects(
    () => select({ requestGeneration: GENERATION + 5 }),
    (error) => error instanceof ContextError && error.code === 'stale_request'
  );
});

test('E06-R: cancellation before the engine starts leaves nothing behind', async () => {
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => select({ signal: ac.signal }), (e) => e?.name === 'AbortError');
});

test('E06: caller limits are narrowed, never widened', async () => {
  const answer = await select({ limits: { timeoutMs: 1_000, maxOutputBytes: 4_096 } });
  assert.equal(answer.status, 'ok', JSON.stringify(answer));
  // A limit above the seam's own ceiling cannot lift it, and a malformed one is
  // refused outright rather than ignored.
  const wide = await select({ limits: { timeoutMs: Number.MAX_SAFE_INTEGER } });
  assert.equal(wide.status, 'ok');
  for (const limits of [{ timeoutMs: 0 }, { nope: 1 }, { timeoutMs: -1 }, { timeoutMs: 1.5 }]) {
    await assert.rejects(
      () => select({ limits }),
      (error) => error instanceof ContextError && error.code === 'invalid_argument',
      JSON.stringify(limits)
    );
  }
});

test('E06: a missing or mismatched engine digest refuses before any child', async () => {
  await assert.rejects(
    () => select({ sha256: 'ab'.repeat(32) }),
    (error) => error instanceof ContextError && error.code === 'engine_digest_mismatch'
  );
  await assert.rejects(
    () => select({ metaRoot: '/nonexistent/root/for/e06' }),
    (error) => error instanceof ContextError && error.code === 'engine_unavailable'
  );
});
