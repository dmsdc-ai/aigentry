/**
 * I04 / I07 — audit coverage, driven through the *real* CLI.
 *
 *     node bin/aigentry.js runtime audit --sha256 <hex>   < one-JSON-payload
 *
 * Everything here is synthetic: the candidate fingerprints, the scenario ids,
 * the "observations" and the target evidence are all written in this file. No
 * real user, host, runner, package or release is involved, nothing is published
 * and no deploy action is possible from this route. A synthetic observation can
 * never establish real coverage, and several assertions below exist precisely
 * to keep that true.
 *
 * The engine is a locally built `aigentry-runtime`, copied into a scratch
 * package at the one fixed path the CLI looks at and pinned by `--sha256`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.resolve(HERE, '..', '..');

// lay1 section 3: the roots this fixture copies come from one source — the
// installer's own `REQUIRED_PACKAGE_ROOTS` — instead of a literal list restated
// in every suite. Under the re-homed entry (`bin/aigentry.js` + `lib/*.js`) a
// copy without `lib/` cannot load at all, and a list restated here is a list
// that has to be remembered. Only roots present in PKG are copied.
const { REQUIRED_PACKAGE_ROOTS } =
  await import(path.join(PKG, 'modules', 'installer', 'artifacts.mjs'));
const SHIPPED_PARTS = [
  ...REQUIRED_PACKAGE_ROOTS.filter((part) => fs.existsSync(path.join(PKG, part))),
  'package.json',
];
const ENGINE_NAME = 'aigentry-runtime';
const REAL_BIN = process.env.AIGENTRY_RUNTIME_BIN
  || path.join(PKG, 'runtime', 'target', 'release', ENGINE_NAME);
const WALL_MS = 20_000;

/** A scratch package: enough of the real tree for `bin/aigentry.js` to run. */
async function scratchPackage(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'aigentry-audit-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  for (const part of SHIPPED_PARTS) {
    await fsp.cp(path.join(PKG, part), path.join(dir, part), { recursive: true });
  }
  await fsp.cp(path.join(PKG, 'runtime', 'adapter'),
    path.join(dir, 'runtime', 'adapter'), { recursive: true });
  const release = path.join(dir, 'runtime', 'target', 'release');
  await fsp.mkdir(release, { recursive: true });
  const target = path.join(release, ENGINE_NAME);
  await fsp.copyFile(REAL_BIN, target);
  await fsp.chmod(target, 0o755);
  const digest = createHash('sha256').update(await fsp.readFile(target)).digest('hex');
  return { dir, digest };
}

function cli(dir, args, stdin) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(dir, 'bin', 'aigentry.js'), ...args], {
      cwd: dir, stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH || '' }
    });
    const out = [];
    const err = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('the CLI did not exit within the test wall clock'));
    }, WALL_MS);
    timer.unref?.();
    child.once('error', reject);
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8')
      });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(Buffer.from(stdin, 'utf8'));
  });
}

/** One audit call. Returns the parsed result, or the refusal. */
async function audit(ctx, payload) {
  const r = await cli(ctx.dir, ['runtime', 'audit', '--sha256', ctx.digest],
    JSON.stringify(payload));
  if (r.code === 0) return { ok: true, result: JSON.parse(r.stdout), raw: r };
  return { ok: false, code: r.code, stderr: r.stderr.trim(), raw: r };
}

const CANDIDATE = 'cand-aaaa1111';
const OTHER = 'cand-bbbb2222';

/** A synthetic I04 payload: two required scenario ids, both observed passing. */
const i04 = (over = {}) => ({
  section: 'I04',
  candidate: CANDIDATE,
  required: ['S-001', 'S-002'],
  observed: [
    { id: 'S-001', candidate: CANDIDATE, status: 'passed' },
    { id: 'S-002', candidate: CANDIDATE, status: 'passed' }
  ],
  ...over
});

test('I04 control: every required id executed and passed on this candidate', async (t) => {
  const ctx = await scratchPackage(t);
  const { ok, result } = await audit(ctx, i04());
  assert.ok(ok, 'the audit ran');
  assert.equal(result.verdict, 'pass', JSON.stringify(result));
  assert.deepEqual(result.reasons, []);
  assert.deepEqual(result.passed.sort(), ['S-001', 'S-002']);
});

test('I04-X: a required file discovered but never collected cannot be a pass', async (t) => {
  const ctx = await scratchPackage(t);
  // The defect: `required_uncollected` was reported as a reason while the
  // verdict was decided only from missing/failed/skipped/unverified — so a pass
  // row for the same id made the whole target "pass" anyway.
  const { ok, result } = await audit(ctx, i04({
    discovered: ['S-001', 'S-002'],
    collected: ['S-001']
  }));
  assert.ok(ok);
  assert.deepEqual(result.uncollected, ['S-002']);
  assert.ok(result.reasons.includes('required_uncollected'), JSON.stringify(result));
  assert.equal(result.verdict, 'hold', 'an uncollected required case cannot pass');
});

test('I04-X: a required id missing from the runner registration holds', async (t) => {
  const ctx = await scratchPackage(t);
  // Registration is what the runner would actually pick up. A required id that
  // is not in it did not run here, whatever a result row says.
  const { ok, result } = await audit(ctx, i04({
    discovered: ['S-001'],
    collected: ['S-001']
  }));
  assert.ok(ok);
  assert.deepEqual(result.unregistered, ['S-002'], JSON.stringify(result));
  assert.ok(result.reasons.includes('required_unregistered'));
  assert.equal(result.verdict, 'hold');
});

test('I04: a blank or malformed required id is refused, never silently dropped', async (t) => {
  const ctx = await scratchPackage(t);
  for (const required of [['S-001', ''], ['S-001', 42], ['S-001', null], ['S-001', ' ']]) {
    const r = await audit(ctx, i04({ required }));
    assert.equal(r.ok, false, JSON.stringify(required));
    assert.equal(r.code, 1);
    assert.match(r.stderr, /invalid_required/, JSON.stringify(required));
  }
});

test('I04: a malformed observation row is refused, never silently dropped', async (t) => {
  const ctx = await scratchPackage(t);
  const rows = [
    [{ id: '', candidate: CANDIDATE, status: 'passed' }],
    [{ id: 'S-001', candidate: '', status: 'passed' }],
    [{ id: 'S-001', candidate: CANDIDATE, status: '' }],
    [{ id: 7, candidate: CANDIDATE, status: 'passed' }]
  ];
  for (const observed of rows) {
    const r = await audit(ctx, i04({ observed }));
    assert.equal(r.ok, false, JSON.stringify(observed));
    assert.match(r.stderr, /invalid_observed|invalid_status/, JSON.stringify(observed));
  }
});

test('I04-R: results from another candidate never fulfil a required id', async (t) => {
  const ctx = await scratchPackage(t);
  const { ok, result } = await audit(ctx, i04({
    observed: [
      { id: 'S-001', candidate: CANDIDATE, status: 'passed' },
      // The same id, passing — but on a different candidate fingerprint.
      { id: 'S-002', candidate: OTHER, status: 'passed' }
    ]
  }));
  assert.ok(ok);
  assert.deepEqual(result.missing, ['S-002'], JSON.stringify(result));
  assert.equal(result.mismatched_candidate.length, 1);
  assert.ok(result.reasons.includes('required_missing'));
  assert.ok(result.reasons.includes('candidate_fingerprint_mismatch'));
  assert.equal(result.verdict, 'hold');
});

test('I04-B: a legitimate same-id retry is preserved and still only covers its own id',
  async (t) => {
    const ctx = await scratchPackage(t);
    const { ok, result } = await audit(ctx, i04({
      required: ['S-001', 'S-002'],
      observed: [
        // One cancelled attempt and one later pass for the same id: a real retry.
        { id: 'S-001', candidate: CANDIDATE, status: 'cancelled' },
        { id: 'S-001', candidate: CANDIDATE, status: 'passed' },
        { id: 'S-002', candidate: CANDIDATE, status: 'passed' }
      ]
    }));
    assert.ok(ok);
    assert.equal(result.retries['S-001'], 2, 'the retry history is kept');
    assert.deepEqual(result.passed.sort(), ['S-001', 'S-002']);
    assert.equal(result.verdict, 'pass', JSON.stringify(result));

    // And two attempts at one id never stand in for another required id.
    const second = await audit(ctx, i04({
      required: ['S-001', 'S-002'],
      observed: [
        { id: 'S-001', candidate: CANDIDATE, status: 'passed' },
        { id: 'S-001', candidate: CANDIDATE, status: 'passed' }
      ]
    }));
    assert.deepEqual(second.result.missing, ['S-002']);
    assert.equal(second.result.verdict, 'hold');
  });

// ── I07 · release candidate assessment (never a release approval) ──────────

const party = (role, status) => ({ role, status, candidate: '1.2.3-rc1' });

/** A fully evidenced synthetic candidate. Still only ever a hold. */
const i07 = (over = {}) => ({
  section: 'I07',
  candidate: { revision: '1.2.3-rc1' },
  targets: [{
    target: 'darwin-arm64',
    support: 'supported',
    declared_apps: [],
    present_files: [],
    digest_match: true,
    evidence: { ci: 'pass', signature: 'pass', install: 'pass', compatibility: 'pass' }
  }],
  independent_review: party('P9', 'complete'),
  recovery: party('G07', 'pass'),
  ...over
});

test('I07 control: a complete synthetic candidate is a hold with no authority', async (t) => {
  const ctx = await scratchPackage(t);
  const { ok, result } = await audit(ctx, i07());
  assert.ok(ok);
  assert.equal(result.verdict, 'hold', JSON.stringify(result));
  assert.equal(result.approval, false);
  assert.equal(result.release_authority, 'none');
  assert.equal(result.deploy_actions, 0);
  assert.ok(result.reasons.includes('synthetic_input_no_release_authority'));
  // An app-less target is legitimate: no dummy file is demanded of it.
  assert.deepEqual(result.rejected_targets, []);
  assert.equal(result.evidence_complete, true);
  assert.equal(result.compatibility_verified, true);
});

test('I07: a blank or missing candidate revision is refused', async (t) => {
  const ctx = await scratchPackage(t);
  for (const candidate of [{ revision: '' }, { revision: '   ' }, {}, { revision: 7 }]) {
    const r = await audit(ctx, i07({ candidate }));
    assert.equal(r.ok, false, JSON.stringify(candidate));
    assert.match(r.stderr, /empty_revision/, JSON.stringify(candidate));
  }
});

test('I07: a blank target identity is refused', async (t) => {
  const ctx = await scratchPackage(t);
  for (const target of ['', '   ']) {
    const r = await audit(ctx, i07({
      targets: [{ ...i07().targets[0], target }]
    }));
    assert.equal(r.ok, false, JSON.stringify(target));
    assert.match(r.stderr, /invalid_target/);
  }
});

test('I07: a malformed declared or present file list is refused, not emptied', async (t) => {
  const ctx = await scratchPackage(t);
  const bad = [
    { declared_apps: 'app.bin' },
    { declared_apps: ['app.bin', 7] },
    { declared_apps: ['app.bin', ''] },
    { present_files: { 0: 'app.bin' } },
    { present_files: ['app.bin', null] }
  ];
  for (const over of bad) {
    const r = await audit(ctx, i07({ targets: [{ ...i07().targets[0], ...over }] }));
    assert.equal(r.ok, false, JSON.stringify(over));
    assert.match(r.stderr, /invalid_declared_apps|invalid_present_files/, JSON.stringify(over));
  }
});

test('I07: a duplicate target with conflicting evidence is held, never averaged', async (t) => {
  const ctx = await scratchPackage(t);
  const base = i07().targets[0];
  const { ok, result } = await audit(ctx, i07({
    targets: [
      base,
      // The same target again, this time with unknown install evidence.
      { ...base, evidence: { ...base.evidence, install: 'unknown' } }
    ]
  }));
  assert.ok(ok);
  assert.deepEqual(result.duplicate_targets, ['darwin-arm64'], JSON.stringify(result));
  assert.ok(result.reasons.includes('duplicate_target_conflicting_evidence'));
  assert.equal(result.evidence_complete, false);
  assert.equal(result.compatibility_verified, false,
    'conflicting evidence is not a verified compatibility range');
  assert.equal(result.verdict, 'hold');
});

test('I07-B: incomplete target evidence never reads as compatibility verified', async (t) => {
  const ctx = await scratchPackage(t);
  const base = i07().targets[0];
  // Signature policy unknown on a required OS, compatibility itself "pass".
  const { ok, result } = await audit(ctx, i07({
    targets: [{ ...base, evidence: { ...base.evidence, signature: 'unknown' } }]
  }));
  assert.ok(ok);
  assert.deepEqual(result.hold_scope, ['darwin-arm64'], JSON.stringify(result));
  assert.ok(result.reasons.includes('target_evidence_incomplete'));
  assert.equal(result.evidence_complete, false);
  assert.equal(result.compatibility_verified, false,
    'a compatibility claim standing on incomplete evidence is not verified');
  assert.equal(result.verdict, 'hold');
});

test('I07-X: a declared app with no present file is rejected, not offset', async (t) => {
  const ctx = await scratchPackage(t);
  const base = i07().targets[0];
  const { ok, result } = await audit(ctx, i07({
    targets: [
      { ...base, target: 'darwin-arm64', declared_apps: ['Aigentry.app'], present_files: [] },
      { ...base, target: 'linux-x64' }        // a pass elsewhere
    ]
  }));
  assert.ok(ok);
  assert.equal(result.rejected_targets.length, 1, JSON.stringify(result));
  assert.equal(result.rejected_targets[0].target, 'darwin-arm64');
  assert.equal(result.verdict, 'rejected', 'another platform never offsets it');
  assert.equal(result.compatibility_verified, false);
  assert.equal(result.approval, false);
  assert.equal(result.deploy_actions, 0);
});

// ── the real required-ID set, with no observations at all ──────────────────

/**
 * The trace table is the source of the required ids. It is resolved either from
 * `AIGENTRY_TRACE_TABLE` (an explicitly provided, possibly isolated fixture) or
 * repo-relative from this package. Absent, unreadable or structurally invalid
 * evidence is a *failure*, never a skip: a case that quietly disappears would
 * report "all green" while proving nothing about the required set.
 */
const TRACE_DEFAULT = path.join('docs', 'plans', '2026-12-20-rust-spec-v6', '11-trace.md');
const TRACE_FROM_ENV = typeof process.env.AIGENTRY_TRACE_TABLE === 'string'
  && process.env.AIGENTRY_TRACE_TABLE.trim() !== '';
const TRACE = TRACE_FROM_ENV
  ? path.resolve(process.env.AIGENTRY_TRACE_TABLE.trim())
  : path.join(PKG, TRACE_DEFAULT);
/** Where the table came from, said without leaking any filesystem path. */
const TRACE_ORIGIN = TRACE_FROM_ENV
  ? 'the table named by AIGENTRY_TRACE_TABLE'
  : `the repo-relative table ${TRACE_DEFAULT}`;
const SUFFIXES = ['CH', 'N', 'B', 'X', 'R'];

/** Every row, as the table itself states it: one feature, its own five ids. */
function traceRows(text) {
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('|')) continue;
    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    if (cells.length < 6) continue;
    const feature = /\[\s*([A-Z][0-9]{2})\b/.exec(cells[0]);
    if (!feature) continue;
    rows.push({ feature: feature[1], ids: cells[5].split(/\s+/).filter(Boolean) });
  }
  return rows;
}

test('the 375 required trace ids with no observations are a HOLD, never coverage',
  async (t) => {
    let text;
    try {
      text = await fsp.readFile(TRACE, 'utf8');
    } catch (error) {
      assert.fail(`${TRACE_ORIGIN} could not be read (${error.code ?? 'unreadable'}); `
        + 'provide it with AIGENTRY_TRACE_TABLE — this case is never skipped');
    }
    const rows = traceRows(text);
    assert.equal(rows.length, 75, `${TRACE_ORIGIN} must carry 75 feature rows`);
    // Per row: exactly its own five case ids, distinct, none foreign, none
    // repeated — a duplicate would otherwise mask a missing case in the total.
    const seen = new Set();
    for (const row of rows) {
      assert.deepEqual(row.ids, SUFFIXES.map((s) => `${row.feature}-${s}`),
        `row ${row.feature} must list exactly its own five case ids, in order`);
      for (const id of row.ids) {
        assert.equal(seen.has(id), false, `${id} appears twice in the table`);
        seen.add(id);
      }
    }
    assert.equal(new Set(rows.map((r) => r.feature)).size, 75, 'no feature row repeats');
    const ids = [...seen].sort();
    assert.equal(ids.length, 375, 'the table carries 75 features × 5 cases');

    const ctx = await scratchPackage(t);
    // No observations whatsoever: nothing has been run against this candidate.
    const { ok, result } = await audit(ctx, {
      section: 'I04',
      candidate: CANDIDATE,
      required: ids,
      observed: []
    });
    assert.ok(ok, 'the audit ran');
    assert.equal(result.required_count, 375);
    assert.equal(result.verdict, 'hold', JSON.stringify(result.reasons));
    assert.deepEqual(result.missing, ids, 'every required id is missing');
    assert.deepEqual(result.found, []);
    assert.deepEqual(result.executed, []);
    assert.deepEqual(result.passed, []);
    // Nothing in the answer may imply that any of them is covered.
    assert.ok(result.reasons.includes('required_missing'));
    assert.equal(result.reasons.includes('required_unregistered'), false,
      'no registration list was supplied, so none is claimed either way');
  });
