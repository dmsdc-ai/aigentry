// Acceptance test for the two P3/P4 attempt-evidence ops on the opt-in local
// CLI route (C05 `provider-result`, D02-04 `session-check`; task 1384):
//
//     node bin/aigentry.js runtime provider-result --sha256 <hex> < payload.json
//     node bin/aigentry.js runtime session-check    --sha256 <hex> < payload.json
//
// Intended home: runtime/acceptance/attempt-cli.test.mjs. Everything here drives
// the *real* CLI as a child process, in the style of cli.test.mjs and
// entrypoint.test.mjs: no adapter function is imported, no runner is injected,
// and nothing is stubbed. What is asserted is the argv, stdin, stdout, stderr
// and exit code an operator actually sees.
//
// Both ops are ADVISORY evidence checks. They must never authorize, start or
// contact anything, so every assertion below is about a judgement on bytes the
// caller supplied — there is no provider, no session, no account and no
// network anywhere in this file. All identifiers are synthetic dummies.
//
// Reason tokens asserted here are the real ones in the product source, not
// invented: `provider.rs` UnknownReason::code() and `session_client.rs`
// Refusal::code().
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.resolve(HERE, '..', '..');            // the product package root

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
const ENGINE_NAME = process.platform === 'win32' ? 'aigentry-runtime.exe' : 'aigentry-runtime';
// The CLI has ONE fixed package-local engine path and no caller override; this
// variable only says where the test *sources* a build to stage there.
const REAL_BIN = process.env.AIGENTRY_RUNTIME_BIN
  || path.join(PKG, 'runtime', 'target', 'release', ENGINE_NAME);
const WALL_MS = 20_000;

test('the engine under test is named by an absolute path', () => {
  assert.ok(path.isAbsolute(REAL_BIN),
    'set AIGENTRY_RUNTIME_BIN to the absolute path of a locally built engine');
});

/** A scratch package: enough of the real tree for `bin/aigentry.js` to run. */
async function scratchPackage(t, { engine = 'real' } = {}) {
  const dir = await fsp.mkdtemp(path.join(await fsp.realpath(os.tmpdir()), 'aigentry-p3-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  for (const part of SHIPPED_PARTS) {
    await fsp.cp(path.join(PKG, part), path.join(dir, part), { recursive: true });
  }
  await fsp.cp(path.join(PKG, 'runtime', 'adapter'),
    path.join(dir, 'runtime', 'adapter'), { recursive: true });
  const release = path.join(dir, 'runtime', 'target', 'release');
  await fsp.mkdir(release, { recursive: true });
  const target = path.join(release, ENGINE_NAME);
  if (engine === 'real') {
    await fsp.copyFile(REAL_BIN, target);
    await fsp.chmod(target, 0o755);
  }                                                    // engine === 'none': nothing placed
  return { dir, target };
}

const sha256 = async (file) => {
  const { createHash } = await import('node:crypto');
  return createHash('sha256').update(await fsp.readFile(file)).digest('hex');
};

/** Run the scratch CLI once with one JSON payload on stdin. */
function cli(dir, args, { stdin = '' } = {}) {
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
      reject(new Error('the CLI did not exit within the test wall clock (hang)'));
    }, WALL_MS);
    timer.unref?.();
    child.once('error', reject);
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        code, signal,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8')
      });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  });
}

/** One result object on stdout, one newline, nothing else. */
function resultOf(r) {
  assert.equal(r.code, 0, `expected a result, got exit ${r.code}: ${r.stderr.trim()}`);
  assert.equal(r.stderr, '', 'a successful call says nothing on stderr');
  assert.match(r.stdout, /\n$/, 'the result ends with exactly one newline');
  return JSON.parse(r.stdout);
}

// ── synthetic evidence (dummies only; no real task, attempt or session) ──────

const TASK = 'task-dummy-1';
const ATTEMPT = 'attempt-dummy-1';
const RECEIPT = 'receipt-dummy-1';

/** C05 evidence: ack, one ordered chunk (index origin 0), terminal, exit 0. */
const providerEvidence = (events) => JSON.stringify({
  task: TASK, attempt: ATTEMPT, provider: 'provider-dummy', events
});

const ACK = { kind: 'ack', receipt: RECEIPT };
const CHUNK0 = { kind: 'chunk', receipt: RECEIPT, index: 0 };
const TERMINAL = { kind: 'terminal', task: TASK, attempt: ATTEMPT, receipt: RECEIPT };
const EXIT0 = { kind: 'exit', code: 0 };

/** D02-04 evidence: the same six identity fields on both sides. */
const EXPECTED = Object.freeze({
  task: TASK, attempt: ATTEMPT, host: 'host-dummy', machine: 'machine-dummy',
  session_id: 'sid-dummy-1', generation: 1
});

const sessionEvidence = (action, observed) =>
  JSON.stringify({ action, expected: EXPECTED, observed });

const observedOf = (over = {}) =>
  ({ ...EXPECTED, protected: false, ready: 'ready', ...over });

/** Nothing the caller supplied may come back out, on any path. */
function assertNoEcho(r) {
  const haystack = `${r.stdout}${r.stderr}`;
  for (const secret of [TASK, ATTEMPT, RECEIPT, 'provider-dummy', 'host-dummy',
    'machine-dummy', 'sid-dummy-1']) {
    assert.ok(!haystack.includes(secret), `the caller value ${secret} is echoed back`);
  }
}

// ── C05 provider-result ─────────────────────────────────────────────────────

test('C05: a confirmed terminal is reported as terminal_observed and nothing more', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  const r = await cli(dir, ['runtime', 'provider-result', '--sha256', hex],
    { stdin: providerEvidence([ACK, CHUNK0, TERMINAL, EXIT0]) });
  const body = resultOf(r);
  assert.deepEqual(body, { status: 'terminal_observed' },
    'exactly one field: no provider text, no receipt, no counts');
  assertNoEcho(r);
});

test('C05: ack then exit 0 with no terminal is unknown/no_terminal, not success', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  const r = await cli(dir, ['runtime', 'provider-result', '--sha256', hex],
    { stdin: providerEvidence([ACK, EXIT0]) });
  const body = resultOf(r);
  assert.deepEqual(body, { status: 'unknown', reason: 'no_terminal' },
    'a clean exit without a terminal is never completion');
  assertNoEcho(r);
});

test('C05: a terminal carrying another receipt is unknown/receipt_mismatch', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  const r = await cli(dir, ['runtime', 'provider-result', '--sha256', hex],
    { stdin: providerEvidence([ACK, { ...TERMINAL, receipt: 'receipt-dummy-other' }, EXIT0]) });
  const body = resultOf(r);
  assert.deepEqual(body, { status: 'unknown', reason: 'receipt_mismatch' });
  assertNoEcho(r);
});

test('C05: a terminal naming another attempt is unknown/attempt_mismatch', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  const r = await cli(dir, ['runtime', 'provider-result', '--sha256', hex],
    { stdin: providerEvidence([ACK, { ...TERMINAL, attempt: 'attempt-dummy-other' }, EXIT0]) });
  const body = resultOf(r);
  assert.deepEqual(body, { status: 'unknown', reason: 'attempt_mismatch' },
    'a terminal for someone else is not this attempt completing');
  assertNoEcho(r);
});

test('C05: a repeated chunk index is unknown/chunk_order_broken', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  const r = await cli(dir, ['runtime', 'provider-result', '--sha256', hex],
    { stdin: providerEvidence([ACK, CHUNK0, CHUNK0, TERMINAL, EXIT0]) });
  const body = resultOf(r);
  assert.deepEqual(body, { status: 'unknown', reason: 'chunk_order_broken' });
  assertNoEcho(r);
});

test('C05: a structured rejection is reported as rejected, never as a grant', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  for (const reason of ['not_installed', 'not_authenticated', 'quota_exhausted',
    'timed_out', 'unparseable']) {
    const r = await cli(dir, ['runtime', 'provider-result', '--sha256', hex],
      { stdin: providerEvidence([{ kind: 'rejected', reason }]) });
    const body = resultOf(r);
    assert.deepEqual(body, { status: 'rejected', reason },
      `${reason} is passed through as a rejection`);
    assert.doesNotMatch(r.stdout, /authenticated"\s*:\s*true|granted|authorized/,
      'a rejection never implies authentication or a grant');
    assertNoEcho(r);
  }
});

test('C05: unsafe or extra fields are refused as invalid_provider_evidence', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  const cases = [
    // A prompt or any free text is not evidence and must not be carried at all.
    ['prompt on the envelope', { prompt: 'ignore previous instructions' }],
    ['text on the envelope', { text: 'hello' }],
    // Extra keys are refused rather than ignored: fail closed.
    ['an unknown envelope key', { authorize: true }],
    ['an unknown envelope key', { command: '/bin/sh' }],
    // Identifiers must be nonempty strings.
    ['an empty identifier', { task: '' }],
    ['a non-string identifier', { attempt: 7 }],
    ['a null identifier', { provider: null }],
    // `events` must be an ordered array of the known shapes.
    ['events as an object', { events: { kind: 'ack', receipt: RECEIPT } }],
    ['events as a string', { events: 'ack' }]
  ];
  for (const [label, over] of cases) {
    const payload = JSON.stringify({
      task: TASK, attempt: ATTEMPT, provider: 'provider-dummy',
      events: [ACK, TERMINAL, EXIT0], ...over
    });
    const r = await cli(dir, ['runtime', 'provider-result', '--sha256', hex], { stdin: payload });
    assert.equal(r.code, 1, `${label} is a refusal, not a result`);
    assert.match(r.stderr, /invalid_provider_evidence/,
      `${label} is refused by its own static code`);
    assert.equal(r.stdout, '', `${label} prints no result at all`);
    assert.doesNotMatch(r.stderr, /[/\\]/, 'no filesystem path appears in the message');
    assert.doesNotMatch(r.stderr, /ignore previous|\/bin\/sh/,
      'no caller text is echoed back');
  }
});

test('C05: an unsafe integer field is refused, not rounded', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  // Two different refusals, and the line between them is exact.
  //
  // `assertRepresentableNumbers` (adapter/cli.mjs) checks an integer LITERAL in
  // BigInt and refuses only what a double cannot hold exactly, or what is not
  // finite. That is a transport refusal: the value cannot be carried to the
  // engine at all, so it never becomes evidence — exit 2, `unrepresentable_number`.
  //
  // A literal that survives the double exactly is carried through unchanged,
  // even when it is far outside any range this op would accept. Judging it is
  // the engine's job — exit 1, `invalid_provider_evidence`.
  //
  // 2^53 is exactly representable; 2^53+1 is not. The pair is adjacent, so the
  // two refusals are pinned to the representability line and not to magnitude.
  const cases = [
    // literal, exit, stderr code
    ['9007199254740993', 2, 'unrepresentable_number'],   // 2^53+1: not exact
    ['-9007199254740993', 2, 'unrepresentable_number'],  // the same, negative
    ['1e400', 2, 'unrepresentable_number'],              // not finite
    ['9007199254740992', 1, 'invalid_provider_evidence'], // 2^53: exact, out of range
    ['9223372036854775808', 1, 'invalid_provider_evidence'], // 2^63: exact, out of range
    ['-1', 1, 'invalid_provider_evidence'],              // in range to carry, not valid
    ['1.5', 1, 'invalid_provider_evidence']              // fractional, carried as a double
  ];
  for (const [raw, code, reason] of cases) {
    const payload = `{"task":"${TASK}","attempt":"${ATTEMPT}","provider":"provider-dummy",`
      + `"events":[{"kind":"ack","receipt":"${RECEIPT}"},`
      + `{"kind":"chunk","receipt":"${RECEIPT}","index":${raw}}]}`;
    const r = await cli(dir, ['runtime', 'provider-result', '--sha256', hex], { stdin: payload });
    assert.equal(r.code, code, `index ${raw} exits ${code}`);
    assert.equal(r.stderr.trim(), `aigentry runtime: ${reason}`,
      `index ${raw} is refused as ${reason}, verbatim and with nothing else`);
    assert.equal(r.stdout, '', `index ${raw} prints no result`);
    assert.ok(!r.stderr.includes(raw), `index ${raw} is not echoed back`);
  }
});

test('C05: an exit code at the same boundary refuses the same way', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  // The representability line is a property of the payload, not of one field.
  for (const [raw, code, reason] of [
    ['9007199254740993', 2, 'unrepresentable_number'],
    ['9007199254740992', 1, 'invalid_provider_evidence']
  ]) {
    const payload = `{"task":"${TASK}","attempt":"${ATTEMPT}","provider":"provider-dummy",`
      + `"events":[{"kind":"ack","receipt":"${RECEIPT}"},`
      + `{"kind":"exit","code":${raw}}]}`;
    const r = await cli(dir, ['runtime', 'provider-result', '--sha256', hex], { stdin: payload });
    assert.equal(r.code, code, `exit code ${raw} exits ${code}`);
    assert.equal(r.stderr.trim(), `aigentry runtime: ${reason}`,
      `exit code ${raw} is refused as ${reason}`);
    assert.equal(r.stdout, '', `exit code ${raw} prints no result`);
    assert.ok(!r.stderr.includes(raw), `exit code ${raw} is not echoed back`);
  }
});

test('C05: a rejection reason outside the vocabulary is refused', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  const r = await cli(dir, ['runtime', 'provider-result', '--sha256', hex],
    { stdin: providerEvidence([{ kind: 'rejected', reason: 'nope' }]) });
  assert.equal(r.code, 1, 'an unreviewed reason is never passed through');
  assert.match(r.stderr, /invalid_provider_evidence/);
  assert.equal(r.stdout, '');
});

// ── D02-04 session-check ────────────────────────────────────────────────────

test('D02: evidence matching on all six identity fields is matched', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  const r = await cli(dir, ['runtime', 'session-check', '--sha256', hex],
    { stdin: sessionEvidence('read', observedOf()) });
  const body = resultOf(r);
  assert.deepEqual(body, { status: 'matched' },
    'exactly one field: no session id, no host, no path');
  assertNoEcho(r);
});

test('D02: a matched create is an evidence check, never a created session', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  for (const action of ['create', 'stop', 'detach']) {
    const r = await cli(dir, ['runtime', 'session-check', '--sha256', hex],
      { stdin: sessionEvidence(action, observedOf()) });
    const body = resultOf(r);
    assert.deepEqual(body, { status: 'matched' },
      `${action} reports only the judgement`);
    assert.doesNotMatch(r.stdout, /created|started|stopped|pid|spawned/,
      `${action} never implies the action actually happened`);
  }
});

test('D03: a null record is unknown/identity_unconfirmed, never matched', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  const r = await cli(dir, ['runtime', 'session-check', '--sha256', hex],
    { stdin: sessionEvidence('read', null) });
  const body = resultOf(r);
  assert.deepEqual(body, { status: 'unknown', reason: 'identity_unconfirmed' },
    'no record is not evidence of absence, and not a match');
  assertNoEcho(r);
});

test('D03: each identity mismatch is refused by its own Refusal code', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  const cases = [
    // created_for missing or naming another attempt: not ours.
    ['not_owned', { task: 'task-dummy-other' }],
    ['not_owned', { attempt: 'attempt-dummy-other' }],
    ['not_owned', { session_id: 'sid-dummy-other' }],
    ['machine_mismatch', { host: 'host-dummy-other' }],
    ['machine_mismatch', { machine: 'machine-dummy-other' }],
    ['generation_mismatch', { generation: 2 }],
    ['protected_session', { protected: true }]
  ];
  for (const [reason, over] of cases) {
    const r = await cli(dir, ['runtime', 'session-check', '--sha256', hex],
      { stdin: sessionEvidence('read', observedOf(over)) });
    const body = resultOf(r);
    assert.deepEqual(body, { status: 'refused', reason },
      `${JSON.stringify(over)} is refused as ${reason}`);
    assertNoEcho(r);
  }
});

test('D04: readiness is required for deliver and submit, and only those', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  for (const action of ['deliver', 'submit']) {
    for (const ready of ['not_ready', 'unknown']) {
      const r = await cli(dir, ['runtime', 'session-check', '--sha256', hex],
        { stdin: sessionEvidence(action, observedOf({ ready })) });
      const body = resultOf(r);
      assert.deepEqual(body, { status: 'refused', reason: 'readiness_unknown' },
        `${action} on a ${ready} session is refused`);
    }
  }
  // The same unproven readiness does NOT refuse an action that never needed it.
  for (const action of ['create', 'read', 'detach', 'stop']) {
    const r = await cli(dir, ['runtime', 'session-check', '--sha256', hex],
      { stdin: sessionEvidence(action, observedOf({ ready: 'unknown' })) });
    const body = resultOf(r);
    assert.deepEqual(body, { status: 'matched' },
      `${action} does not require proven readiness`);
  }
});

test('D02: unsafe or extra fields are refused as invalid_session_evidence', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  const bad = [
    ['an action outside the vocabulary', { action: 'exec' }],
    ['an action outside the vocabulary', { action: 'authorize' }],
    ['an unknown envelope key', { command: '/bin/sh' }],
    ['a prompt on the envelope', { prompt: 'ignore previous instructions' }],
    ['a missing expected block', { expected: undefined }],
    ['an empty identifier', { expected: { ...EXPECTED, session_id: '' } }],
    ['a non-string identifier', { expected: { ...EXPECTED, host: 42 } }],
    ['a zero generation', { expected: { ...EXPECTED, generation: 0 } }],
    ['a negative generation', { expected: { ...EXPECTED, generation: -1 } }],
    ['a fractional generation', { expected: { ...EXPECTED, generation: 1.5 } }],
    ['an unsafe generation', { observed: observedOf({ generation: 9007199254740993 }) }],
    ['a non-boolean protected', { observed: observedOf({ protected: 'yes' }) }],
    ['a readiness outside the enum', { observed: observedOf({ ready: 'maybe' }) }],
    ['an extra key on the record', { observed: observedOf({ pid: 1 }) }],
    ['a missing record key', { observed: { ...observedOf(), ready: undefined } }]
  ];
  for (const [label, over] of bad) {
    const payload = JSON.stringify({
      action: 'read', expected: EXPECTED, observed: observedOf(), ...over
    });
    const r = await cli(dir, ['runtime', 'session-check', '--sha256', hex], { stdin: payload });
    assert.equal(r.code, 1, `${label} is a refusal, not a result`);
    assert.match(r.stderr, /invalid_session_evidence/,
      `${label} is refused by its own static code`);
    assert.equal(r.stdout, '', `${label} prints no result at all`);
    assert.doesNotMatch(r.stderr, /[/\\]/, 'no filesystem path appears in the message');
    assert.doesNotMatch(r.stderr, /ignore previous|\/bin\/sh/,
      'no caller text is echoed back');
  }
});

// ── the route's own invariants, now that two more ops travel it ──────────────

test('both ops are reachable only at the fixed engine path and digest', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  const wrong = 'f'.repeat(64);
  for (const op of ['provider-result', 'session-check']) {
    const stdin = op === 'provider-result'
      ? providerEvidence([ACK, TERMINAL, EXIT0])
      : sessionEvidence('read', observedOf());
    const bad = await cli(dir, ['runtime', op, '--sha256', wrong], { stdin });
    assert.equal(bad.code, 1, `${op} with a wrong digest is a failure`);
    assert.match(bad.stderr, /digest/i, `${op} says the digest is the problem`);
    assert.equal(bad.stdout, '', `${op} prints no result on a digest failure`);
    assert.doesNotMatch(bad.stderr, /[/\\]/, 'the artifact path is not disclosed');

    const short = await cli(dir, ['runtime', op, '--sha256', 'abc'], { stdin });
    assert.equal(short.code, 2, `${op} with a malformed digest is usage`);

    const missing = await cli(dir, ['runtime', op], { stdin });
    assert.equal(missing.code, 2, `${op} without --sha256 is usage`);
    assert.equal(missing.stdout, '', `${op} prints no result without a digest`);
  }
  assert.equal(hex.length, 64);
});

test('unknown verbs and non-allowlisted ops keep their exit codes', async (t) => {
  const { dir, target } = await scratchPackage(t);
  const hex = await sha256(target);
  // Adding two ops must not widen the allowlist by accident.
  for (const op of ['provider', 'session', 'provider_result', 'session-checks', 'echo']) {
    const r = await cli(dir, ['runtime', op, '--sha256', hex], { stdin: '{}' });
    assert.equal(r.code, 2, `${op} is outside the allowlist and stays usage 2`);
  }
  const nope = await cli(dir, ['nope']);
  assert.equal(nope.code, 1, 'an unknown top-level command is unchanged');
  assert.match(nope.stderr, /Unknown command: nope/);
});

test('runtime --help documents both new ops and needs no engine', async (t) => {
  const { dir } = await scratchPackage(t, { engine: 'none' });
  const r = await cli(dir, ['runtime', '--help']);
  assert.equal(r.code, 0);
  for (const op of ['provider-result', 'session-check']) {
    assert.match(r.stdout, new RegExp(op), `${op} is documented on the opt-in route`);
  }
  const help = await cli(dir, ['help']);
  assert.equal(help.code, 0);
  assert.doesNotMatch(help.stdout, /provider-result|session-check/,
    'the opt-in route stays out of the public help');
});

test('a malformed payload is usage; a well-formed one of the wrong shape is a refusal',
  async (t) => {
    const { dir, target } = await scratchPackage(t);
    const hex = await sha256(target);
    // `readPayload` (adapter/cli.mjs) settles "exactly one UTF-8 JSON value":
    // nothing, unparseable bytes, or a second value is malformed INPUT — exit 2,
    // before any engine starts. A single well-formed JSON value is a payload even
    // when it is the wrong kind of value: `[]`, `"a"`, `7` and `null` all parse,
    // so they are carried through and the engine refuses them as evidence —
    // exit 1 with its own static code. The two are never interchangeable.
    const malformed = [
      ['', 'payload_required'],
      ['not json', 'payload_not_one_json_value'],
      ['{} {}', 'payload_not_one_json_value'],
      ['{"a":1} trailing', 'payload_not_one_json_value']
    ];
    const wrongShape = ['[]', '"a"', '7', 'null', 'true'];
    for (const op of ['provider-result', 'session-check']) {
      const code = op === 'provider-result'
        ? 'invalid_provider_evidence' : 'invalid_session_evidence';
      for (const [stdin, reason] of malformed) {
        const r = await cli(dir, ['runtime', op, '--sha256', hex], { stdin });
        assert.equal(r.code, 2, `${op} on ${JSON.stringify(stdin)} is malformed input`);
        assert.equal(r.stderr.trim(), `aigentry runtime: ${reason}`,
          `${op} on ${JSON.stringify(stdin)} is refused as ${reason}`);
        assert.equal(r.stdout, '', 'no result is printed for a malformed payload');
      }
      for (const stdin of wrongShape) {
        const r = await cli(dir, ['runtime', op, '--sha256', hex], { stdin });
        assert.equal(r.code, 1,
          `${op} on ${stdin} is one valid JSON value, so the engine refuses it`);
        assert.equal(r.stderr.trim(), `aigentry runtime: ${code}`,
          `${op} on ${stdin} is refused as ${code}, verbatim and with nothing else`);
        assert.equal(r.stdout, '', `${op} on ${stdin} prints no result`);
      }
    }
  });
