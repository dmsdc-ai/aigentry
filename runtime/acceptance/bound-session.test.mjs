// D02–D04 — acceptance for the read-only bound-session seam.
//
// Everything here runs against the ACTUAL modules: the real
// `apps/server/sessions.mjs` binding surface and the real offline engine named
// by `AIGENTRY_RUNTIME_BIN`. Only the *adapter* is a fake, and it is a fake
// bound through the real `bindSessionAdapter`, inside this scratch tree.
//
// No real host, no service, no session is ever created, written to or stopped:
// the fake adapter's `perform` throws if anything calls it, which is how "no
// side effect" is asserted rather than assumed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  bindSessionAdapter,
  unbindSessionAdapter
} from '../../apps/server/sessions.mjs';
import { collectEvidence } from '../../modules/terminals/evidence.mjs';
import { digestFile } from '../adapter/runtime.mjs';
import { enginePath } from '../adapter/cli.mjs';
import { readBoundSession, narrowLimits, ENGINE_LIMITS } from '../adapter/bound-session.mjs';

const BIN = process.env.AIGENTRY_RUNTIME_BIN;
assert.ok(BIN, 'set AIGENTRY_RUNTIME_BIN to the absolute path of the engine binary');
assert.ok(path.isAbsolute(BIN), 'AIGENTRY_RUNTIME_BIN must be an absolute path');

// The caller no longer names an executable: it names the package root and the
// digest it expects. The path itself is derived by `cli.mjs enginePath` and
// link-checked by `assertUnlinkedPath`, so an arbitrary binary is not reachable
// through this seam (Bridge1.md note 1).
const META_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const SHA256 = await digestFile(BIN);
assert.equal(BIN, enginePath(META_ROOT),
  'AIGENTRY_RUNTIME_BIN must be the package-local engine this tree resolves');

const TASK = '1384';
const SID = 'r75guards2-1';
const ATTEMPT = 'attempt-a';
const WORKSPACE = '/synthetic/workspace';
const SESSION = 'sess-0001';
const MACHINE = 'machine-1';

/** Evidence for a confirmed, attended, documented host (`screen`). */
function evidence() {
  return collectEvidence({
    env: {
      STY: '9001.pts-0.synthetic',
      TERM: 'xterm-256color',
      AIGENTRY_SESSION_ATTENDED: '1',
      AIGENTRY_WORKSPACE: WORKSPACE,
      AIGENTRY_TASK_ID: TASK,
      AIGENTRY_SID: SID,
      AIGENTRY_WORKER_ATTEMPT: ATTEMPT
    },
    stdout: { isTTY: true },
    stdin: { isTTY: true },
    platform: process.platform,
    cwd: WORKSPACE
  });
}

const HOST = 'screen';

/** The listing record the trusted surface will return for our session. */
const listed = (over = {}) => ({
  id: SESSION, role: 'coder', cli: 'claude', taskId: TASK,
  state: 'idle', host: HOST, ...over
});

/** The host facts the listing does NOT carry, as a trusted observer reports. */
const facts = (over = {}) => ({
  task: TASK, attempt: ATTEMPT, host: HOST, machine: MACHINE,
  session_id: SESSION, generation: 7, protected: false, ready: 'ready', ...over
});

/**
 * A fake adapter bound through the REAL `bindSessionAdapter`.
 *
 * `perform` throws: this seam is read-only, so any call to it is a test
 * failure, not a tolerated side effect. `calls` records what was asked.
 */
function fakeAdapter({ sessions = [listed()], observe, listThrows } = {}) {
  const calls = { list: 0, observe: [], perform: 0 };
  const adapter = {
    hostId: HOST,
    hostName: 'GNU screen',
    capabilities: ['sessions'],
    listSessions: async () => {
      calls.list++;
      if (listThrows) throw new Error('listing unavailable');
      return sessions.map((s) => ({ ...s, log: [] }));
    },
    perform: async () => {
      calls.perform++;
      throw new Error('perform must never be called by a read-only seam');
    },
    proof: {
      workspace: WORKSPACE, task: TASK, sid: SID, attempt: ATTEMPT,
      scope: ['create', 'stop'],
      foreground: true,
      authority: { id: 'grant-1' }
    }
  };
  // The observer lives on the trusted adapter, never in caller JSON.
  if (observe !== undefined) {
    adapter.observeSession = async (id) => {
      calls.observe.push(id);
      return typeof observe === 'function' ? observe(id) : observe;
    };
  }
  return { adapter, calls };
}

function bind(over = {}) {
  const made = fakeAdapter(over);
  const bound = bindSessionAdapter({
    adapter: made.adapter, authority: 'grant-1', evidence: evidence()
  });
  return { ...made, bound };
}

/** What a caller says it expects to be true. */
const expected = (over = {}) => ({
  task: TASK, attempt: ATTEMPT, host: HOST, machine: MACHINE,
  session_id: SESSION, generation: 7, ...over
});

const read = (over = {}) => readBoundSession({
  sessionId: SESSION, expected: expected(), metaRoot: META_ROOT, sha256: SHA256, ...over
});

test.afterEach(() => unbindSessionAdapter());

// ── no adapter: denied before any IO ──────────────────────────────────────

test('D02: with no adapter bound, the read is denied before any IO', async () => {
  unbindSessionAdapter();
  const answer = await read();
  assert.equal(answer.status, 'denied');
  assert.equal(answer.reason, 'session_adapter_unavailable');
  // Nothing was observed, listed or engine-checked: there was nothing to ask.
  assert.equal(answer.observed, undefined);
});

test('D02: a denied read starts no engine and touches no listing', async () => {
  unbindSessionAdapter();
  // A deliberately invalid artifact: if the engine were started at all, the
  // artifact gate would be the thing that failed instead of the adapter gate.
  const answer = await read({ sha256: '00'.repeat(32) });
  assert.equal(answer.reason, 'session_adapter_unavailable',
    'the adapter gate must come first, before the artifact is ever used');
});

// ── the match ─────────────────────────────────────────────────────────────

test('D02-N: full observed identity agreeing on every field is a match', async () => {
  const { calls } = bind({ observe: facts() });
  const answer = await read();
  assert.equal(answer.status, 'matched', `got ${JSON.stringify(answer)}`);
  assert.equal(answer.reason, null);
  assert.equal(calls.perform, 0, 'a read-only seam performs nothing');
  assert.deepEqual(calls.observe, [SESSION], 'the observer was asked once, by id');
  assert.ok(calls.list >= 1, 'the trusted listing was consulted');
});

test('D02-N: the verdict comes from the real engine, not from the adapter', async () => {
  // The observer agrees with itself but the caller expects another generation:
  // only the engine comparison can produce this refusal.
  const { calls } = bind({ observe: facts() });
  const answer = await read({ expected: expected({ generation: 8 }) });
  assert.equal(answer.status, 'refused');
  assert.equal(answer.reason, 'generation_mismatch');
  assert.equal(calls.perform, 0);
});

// ── negative controls ─────────────────────────────────────────────────────

test('D03-X: a changed generation is refused, never matched', async () => {
  bind({ observe: facts({ generation: 9 }) });
  const answer = await read();
  assert.equal(answer.status, 'refused');
  assert.equal(answer.reason, 'generation_mismatch');
});

test('D04-X: a different creating attempt is refused as not owned', async () => {
  // The listing has no attempt field at all, so this is exactly the case the
  // observer exists for — and the engine, not this seam, names the refusal.
  bind({ observe: facts({ attempt: 'attempt-b' }) });
  const answer = await read();
  assert.equal(answer.status, 'refused', JSON.stringify(answer));
  assert.equal(answer.reason, 'not_owned');
});

test("D04-X: a session belonging to another task never reaches the engine", async () => {
  // The trusted surface filters by the binding's own placement, so a foreign
  // task is not visible to this binding in the first place. Asserted as its own
  // case because it must fail EARLIER than the comparison, not at it.
  const { calls } = bind({ sessions: [listed({ taskId: '9999' })], observe: facts() });
  const answer = await read();
  assert.equal(answer.status, 'unknown', JSON.stringify(answer));
  assert.deepEqual(calls.observe, [], 'nothing is observed for a session we cannot see');
});

test('D04: a protected session is refused for a read as well', async () => {
  bind({ observe: facts({ protected: true }) });
  const answer = await read();
  assert.equal(answer.status, 'refused');
  assert.equal(answer.reason, 'protected_session');
});

// ── missing host facts: no observer means unknown, never a guess ──────────

test('D03: with no observer on the adapter the answer is unknown', async () => {
  // The listing carries id/role/cli/taskId/state/host and nothing else — no
  // generation, no creator. Without a trusted observer those facts are simply
  // not available, and the seam says so instead of filling them in.
  const { calls } = bind({});                       // no observeSession
  const answer = await read();
  assert.equal(answer.status, 'unknown');
  assert.equal(answer.reason, 'identity_unconfirmed');
  assert.equal(calls.perform, 0);
});

test('D03: the expected identity is never handed to the observer', async () => {
  // An observer that could see what was expected could agree by construction.
  const seen = [];
  bind({ observe: (...args) => { seen.push(args); return facts(); } });
  await read();
  assert.deepEqual(seen, [[SESSION]], 'the observer receives the id and nothing else');
});

test('D03: an observer contradicting the trusted listing is refused', async () => {
  // The observer is trusted for facts the listing lacks, not for overriding
  // the ones it has.
  for (const over of [{ host: 'tmux' }, { session_id: 'sess-9999' }, { task: '4242' }]) {
    bind({ observe: facts(over) });
    const answer = await read();
    assert.equal(answer.status, 'refused', JSON.stringify({ over, answer }));
    assert.equal(answer.reason, 'observer_inconsistent', JSON.stringify(over));
    unbindSessionAdapter();
  }
});

test('D03: a malformed observer answer is refused, not coerced', async () => {
  for (const bad of [null, 'ready', 42, [], { ...facts(), extra: 1 },
    { ...facts(), generation: 0 }, { ...facts(), ready: 'yes' }]) {
    bind({ observe: bad });
    const answer = await read();
    assert.notEqual(answer.status, 'matched', JSON.stringify({ bad, answer }));
    unbindSessionAdapter();
  }
});

// ── placement and listing checks ──────────────────────────────────────────

test('D02: a session id absent from the trusted listing is not read', async () => {
  const { calls } = bind({ sessions: [listed({ id: 'sess-0002' })], observe: facts() });
  const answer = await read();
  assert.equal(answer.status, 'unknown');
  assert.equal(answer.reason, 'session_not_listed');
  assert.deepEqual(calls.observe, [], 'nothing is observed for a session we cannot see');
});

test('D02: a listing the host refuses is reported, never treated as empty', async () => {
  bind({ listThrows: true, observe: facts() });
  const answer = await read();
  assert.equal(answer.status, 'unknown');
  assert.notEqual(answer.reason, 'session_not_listed',
    'a failed listing must not read as "no such session"');
});

// ── stale rebind / revocation races around every await ───────────────────

test('D04-R: a rebind during the listing invalidates the read', async () => {
  // The binding version moves while the listing is in flight. Anything learned
  // under the old binding is no longer evidence about the current one.
  const made = fakeAdapter({ observe: facts() });
  made.adapter.listSessions = async () => {
    bindSessionAdapter({                       // same shape, new binding version
      adapter: fakeAdapter({ observe: facts() }).adapter,
      authority: 'grant-1', evidence: evidence()
    });
    return [{ ...listed(), log: [] }];
  };
  bindSessionAdapter({ adapter: made.adapter, authority: 'grant-1', evidence: evidence() });

  const answer = await read();
  assert.equal(answer.status, 'denied', JSON.stringify(answer));
  assert.equal(answer.reason, 'binding_lost');
  assert.equal(made.calls.perform, 0);
});

test('D04-R: an unbind during the observation invalidates the read', async () => {
  const made = fakeAdapter({
    observe: () => { unbindSessionAdapter(); return facts(); }
  });
  bindSessionAdapter({ adapter: made.adapter, authority: 'grant-1', evidence: evidence() });

  const answer = await read();
  assert.equal(answer.status, 'denied', JSON.stringify(answer));
  assert.equal(answer.reason, 'binding_lost');
});

test('D04-R: a revoked binding is never retried on a wider surface', async () => {
  // After a refusal the seam does not re-read, re-bind or fall back: asking
  // again with nothing bound gives the same denial, not a second attempt.
  bind({ observe: facts() });
  assert.equal((await read()).status, 'matched');
  unbindSessionAdapter();
  const after = await read();
  assert.equal(after.status, 'denied');
  assert.equal(after.reason, 'session_adapter_unavailable');
});

// ── bounded cancellation ──────────────────────────────────────────────────

test('D03-R: a signal already aborted stops the read before any IO', async () => {
  const { calls } = bind({ observe: facts() });
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => read({ signal: ac.signal }), (e) => e.name === 'AbortError');
  assert.equal(calls.list, 0, 'nothing was listed');
  assert.deepEqual(calls.observe, [], 'nothing was observed');
  assert.equal(calls.perform, 0);
});

test('D03-R: an abort during the observation is a cancellation, not a verdict', async () => {
  const ac = new AbortController();
  const made = fakeAdapter({ observe: () => { ac.abort(); return facts(); } });
  bindSessionAdapter({ adapter: made.adapter, authority: 'grant-1', evidence: evidence() });

  await assert.rejects(
    () => read({ signal: ac.signal }),
    (e) => e.name === 'AbortError',
    'a cancelled read must not come back as matched, refused or unknown'
  );
  assert.equal(made.calls.perform, 0);
});

// ── no caller control over transport or runtime ──────────────────────────

test('D02: a caller cannot inject a runtime, adapter or transport', async () => {
  const { calls } = bind({ observe: facts() });
  const hostile = {
    runtime: { capability: () => ({ sessions: true }), adapter: {}, host: { id: 'tmux' } },
    adapter: { listSessions: async () => [], perform: async () => {} },
    observer: async () => facts({ generation: 999 }),
    run: async () => ({ code: 0, stdout: Buffer.from(''), stdioDetached: false })
  };
  for (const [key, value] of Object.entries(hostile)) {
    const answer = await read({ [key]: value });
    assert.equal(answer.status, 'denied', `${key}: ${JSON.stringify(answer)}`);
    assert.equal(answer.reason, 'invalid_argument', key);
  }
  assert.equal(calls.perform, 0);
});

test('D02: the answer never echoes the expected identity', async () => {
  bind({ observe: facts({ generation: 9 }) });
  const answer = await read({
    expected: expected({ session_id: SESSION, machine: 'SECRET-MACHINE' })
  });
  const text = JSON.stringify(answer);
  assert.ok(!text.includes('SECRET-MACHINE'), `answer leaked the expectation: ${text}`);
  assert.deepEqual(Object.keys(answer).sort(), ['reason', 'status']);
});

test('D02: a malformed argument is refused before anything is bound or read', async () => {
  const { calls } = bind({ observe: facts() });
  const bad = [
    { sessionId: '' }, { sessionId: 42 }, { sessionId: 'has space' },
    { expected: null }, { expected: { ...expected(), extra: 1 } },
    { expected: { ...expected(), generation: -1 } },
    { metaRoot: null }, { metaRoot: 'relative/root' }, { sha256: 'nothex' },
    { sha256: 'AB'.repeat(32) }
  ];
  for (const over of bad) {
    const answer = await read(over);
    assert.equal(answer.status, 'denied', JSON.stringify({ over, answer }));
    assert.equal(answer.reason, 'invalid_argument', JSON.stringify(over));
  }
  assert.equal(calls.list, 0, 'argument checks precede every read');
  assert.equal(calls.perform, 0);
});

// ═══════════════════════ Bridge1.md B1 ═══════════════════════
// The liveness bounds must not be switchable off by a caller.

test('B1: a caller cannot widen or disable the engine bounds', async () => {
  bind({ observe: facts() });
  // `0` means "no budget, no deadline" to runRuntime, and a huge value means
  // "effectively none". Neither may survive as the bound actually used.
  for (const limits of [
    { timeoutMs: 0 }, { maxOutputBytes: 0 }, { timeoutMs: 0, maxOutputBytes: 0 },
    { timeoutMs: 10 ** 9 }, { maxOutputBytes: 10 ** 12 }
  ]) {
    const used = narrowLimits(limits);
    assert.ok(used.timeoutMs > 0 && used.timeoutMs <= ENGINE_LIMITS.timeoutMs,
      `timeoutMs ${used.timeoutMs} for ${JSON.stringify(limits)}`);
    assert.ok(used.maxOutputBytes > 0 && used.maxOutputBytes <= ENGINE_LIMITS.maxOutputBytes,
      `maxOutputBytes ${used.maxOutputBytes} for ${JSON.stringify(limits)}`);
  }
});

test('B1: a caller may narrow the bounds, and the narrower value is used', async () => {
  bind({ observe: facts() });
  const used = narrowLimits({ timeoutMs: 1234, maxOutputBytes: 4096 });
  assert.deepEqual(used, { timeoutMs: 1234, maxOutputBytes: 4096 });
});

test('B1: a limits key that is not a supported limit is refused', async () => {
  bind({ observe: facts() });
  for (const limits of [{ nope: 1 }, { timeoutMs: 100, nope: 1 },
    { timeoutMs: -1 }, { timeoutMs: 1.5 }, { maxOutputBytes: 'big' }]) {
    const answer = await read({ limits });
    assert.equal(answer.status, 'denied', JSON.stringify({ limits, answer }));
    assert.equal(answer.reason, 'invalid_argument', JSON.stringify(limits));
  }
});

// ═══════════════════════ Bridge1.md B2 ═══════════════════════
// `observeSession` must be pinned with the other methods.

test('B2: swapping observeSession during the listing is binding_lost', async () => {
  const made = fakeAdapter({ observe: facts() });
  made.adapter.listSessions = async () => {
    // The swap lands between the pin and the observation. `perform` and
    // `listSessions` are untouched, so the server's own pin stays true.
    made.adapter.observeSession = async () => facts({ generation: 999 });
    return [{ ...listed(), log: [] }];
  };
  bindSessionAdapter({ adapter: made.adapter, authority: 'grant-1', evidence: evidence() });

  const answer = await read();
  assert.equal(answer.status, 'denied', JSON.stringify(answer));
  assert.equal(answer.reason, 'binding_lost');
  assert.equal(made.calls.perform, 0);
});

test('B2: removing observeSession during the listing is binding_lost, not unknown', async () => {
  const made = fakeAdapter({ observe: facts() });
  made.adapter.listSessions = async () => {
    delete made.adapter.observeSession;
    return [{ ...listed(), log: [] }];
  };
  bindSessionAdapter({ adapter: made.adapter, authority: 'grant-1', evidence: evidence() });

  const answer = await read();
  assert.equal(answer.reason, 'binding_lost',
    'a method that disappeared mid-flight is a lost binding, not a missing observer');
});

test('B1: an engine that never exits is still bounded, and does not hang', async () => {
  // The behavioural half of B1. A stub engine at the SAME fixed package-local
  // path, so the path restriction is respected; only its bytes differ.
  const { root, sha256 } = await stubEngine('setTimeout(() => {}, 60_000);');
  bind({ observe: facts() });
  const started = Date.now();
  const answer = await read({
    metaRoot: root, sha256, limits: { timeoutMs: 0, maxOutputBytes: 0 }
  });
  const elapsed = Date.now() - started;
  assert.equal(answer.status, 'unknown', JSON.stringify(answer));
  assert.ok(elapsed < ENGINE_LIMITS.timeoutMs + 5_000,
    `the read must end on its own bound (${elapsed}ms)`);
});

// ═══════════════════════ Bridge1.md B3 ═══════════════════════
// An untasked session must not be made to agree by stringification.

// Premise corrected after the Red: a record whose `taskId` is null does not
// reach this module's comparison at all. `ownedSession` drops it, so the
// trusted `sessionState()` answers `capabilities.sessions: false` and the read
// stops at the listing with nothing observed. The `String(record.taskId)`
// coercion is still a real defect — it is simply not reachable through the real
// server; the guard for it is defence in depth, exercised by the fake listing
// in the next test.
test('B3: a session with taskId null never reaches the observer', async () => {
  const { calls } = bind({ sessions: [listed({ taskId: null })], observe: facts({ task: 'null' }) });
  const answer = await read();
  assert.equal(answer.status, 'unknown', JSON.stringify(answer));
  assert.equal(answer.reason, 'listing_unavailable', JSON.stringify(answer));
  assert.deepEqual(calls.observe, [], 'nothing is observed for a session the listing refuses');
  assert.equal(calls.perform, 0);
});

test('B3: a non-string taskId in the listing is never coerced', async () => {
  for (const taskId of [null, undefined]) {
    bind({ sessions: [listed({ taskId })], observe: facts({ task: String(taskId) }) });
    const answer = await read();
    assert.notEqual(answer.status, 'matched', `taskId ${String(taskId)}`);
    unbindSessionAdapter();
  }
});

// ═══════════════════ placement is required ═══════════════════

test('MUST: the read is refused unless expected matches the CURRENT placement', async () => {
  // A caller may not read on behalf of another task or another attempt, even
  // when the observer would agree with it.
  bind({ observe: facts({ task: '4242' }), sessions: [listed({ taskId: '4242' })] });
  const other = await read({ expected: expected({ task: '4242' }) });
  assert.equal(other.status, 'denied', JSON.stringify(other));
  assert.equal(other.reason, 'placement_mismatch');
  unbindSessionAdapter();

  bind({ observe: facts({ attempt: 'attempt-z' }) });
  const cross = await read({ expected: expected({ attempt: 'attempt-z' }) });
  assert.equal(cross.status, 'denied', JSON.stringify(cross));
  assert.equal(cross.reason, 'placement_mismatch');
});

// ═════════════ the host may simply never reply ═════════════

/** A never-resolving promise, standing in for a host that never answers. */
const silent = () => new Promise(() => {});

// Such a promise keeps nothing alive, and every other timer in these waits is
// unref'd: with an empty event loop the runner could cancel the case before the
// bound under test acts. This referenced timer stands in for the connection a
// real host would hold. It allows more than the longest wait of the route, and
// it only rejects, outside the checked answer or error: a failure, never a result.
const GUARD_MS = ENGINE_LIMITS.timeoutMs + 5_000;

const withGuard = (wait, label) => {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`guard: ${label} did not settle within ${GUARD_MS}ms`)),
      GUARD_MS
    );
  });
  return Promise.race([wait, guard]).finally(() => clearTimeout(timer));
};

test('MUST: a listing that never returns is bounded, not an indefinite wait', async () => {
  const made = fakeAdapter({ observe: facts() });
  made.adapter.listSessions = silent;
  bindSessionAdapter({ adapter: made.adapter, authority: 'grant-1', evidence: evidence() });

  const started = Date.now();
  const answer = await withGuard(read({ limits: { timeoutMs: 400 } }), 'a silent listing');
  assert.equal(answer.status, 'unknown', JSON.stringify(answer));
  assert.equal(answer.reason, 'listing_unanswered');
  assert.ok(Date.now() - started < 10_000, 'bounded by its own budget');
});

test('MUST: an observation that never returns is bounded', async () => {
  const made = fakeAdapter({ observe: facts() });
  made.adapter.observeSession = silent;
  bindSessionAdapter({ adapter: made.adapter, authority: 'grant-1', evidence: evidence() });

  const answer = await withGuard(read({ limits: { timeoutMs: 400 } }), 'a silent observation');
  assert.equal(answer.status, 'unknown', JSON.stringify(answer));
  assert.equal(answer.reason, 'observation_unanswered');
});

test('MUST: an abort while the host is silent is a cancellation of OUR wait', async () => {
  // The host's own work is not cancelled and this seam never claims it was:
  // the answer is about our wait, not about what the host is doing.
  const made = fakeAdapter({ observe: facts() });
  made.adapter.listSessions = silent;
  bindSessionAdapter({ adapter: made.adapter, authority: 'grant-1', evidence: evidence() });

  const ac = new AbortController();
  setTimeout(() => ac.abort(), 80).unref?.();
  await withGuard(assert.rejects(
    () => read({ signal: ac.signal }),
    (e) => e.name === 'AbortError'
  ), 'an aborted wait');
  assert.equal(made.calls.perform, 0);
});

test('MUST: a bounded wait leaves no timer holding the process open', async () => {
  // If a timer outlived the call, this test file would not exit on its own.
  // Asserted here explicitly so the cleanup is a checked property.
  // Counted against a baseline: with `--test-timeout` the runner holds one
  // ref'd Timeout of its own for the duration of this test, which is not ours.
  const live = () => process.getActiveResourcesInfo().filter((h) => h === 'Timeout').length;
  const before = live();
  bind({ observe: facts() });
  await read();
  assert.equal(live(), before, `a timer outlived the call: ${live() - before} extra`);
});

// ═════════════ the engine path is not caller-chosen ═════════════

/**
 * A package root holding a stub engine at the SAME fixed package-local path
 * the real resolver derives: `<root>/runtime/target/release/aigentry-runtime`.
 * Real directories, a real file, no symlink on the subpath.
 */
async function stubEngine(body) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'bs-engine-'));
  const dir = path.join(root, 'runtime', 'target', 'release');
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'aigentry-runtime');
  await fsp.writeFile(file, `#!${process.execPath}\n${body}`, { mode: 0o755 });
  return { root, file, sha256: await digestFile(file) };
}

test('MUST: a symlinked engine on the fixed path is refused', async () => {
  const { root, file } = await stubEngine('process.exit(0);');
  const linked = await fsp.mkdtemp(path.join(os.tmpdir(), 'bs-link-'));
  const dir = path.join(linked, 'runtime', 'target', 'release');
  await fsp.mkdir(dir, { recursive: true });
  await fsp.symlink(file, path.join(dir, 'aigentry-runtime'));

  bind({ observe: facts() });
  const answer = await read({ metaRoot: linked, sha256: await digestFile(file) });
  assert.equal(answer.status, 'denied', JSON.stringify(answer));
  assert.equal(answer.reason, 'engine_unavailable');
  assert.ok(!JSON.stringify(answer).includes(linked), 'no path in the answer');
  await fsp.rm(linked, { recursive: true, force: true });
  await fsp.rm(root, { recursive: true, force: true });
});

test('MUST: a package root with no engine at the fixed path is refused', async () => {
  const empty = await fsp.mkdtemp(path.join(os.tmpdir(), 'bs-empty-'));
  bind({ observe: facts() });
  const answer = await read({ metaRoot: empty, sha256: SHA256 });
  assert.equal(answer.reason, 'engine_unavailable', JSON.stringify(answer));
  await fsp.rm(empty, { recursive: true, force: true });
});

test('MUST: the caller digest still has to match the engine on that path', async () => {
  bind({ observe: facts() });
  const answer = await read({ sha256: '11'.repeat(32) });
  assert.notEqual(answer.status, 'matched', JSON.stringify(answer));
  assert.ok(!JSON.stringify(answer).includes('/'), 'no path in the answer');
});

// ── Bridge2Review.md N1 — the signal must be a real AbortSignal ─────────────
// `checkArguments` accepted anything with `throwIfAborted`, but `boundedWait`
// also calls `addEventListener`/`removeEventListener`, and the listing is
// awaited with no `try`. A duck-typed signal therefore threw a raw `TypeError`
// out of a seam whose contract is "throws only for this call's own
// cancellation".

test('N1: a signal with only throwIfAborted is refused before any read', async () => {
  const { calls } = bind({ observe: facts() });
  const answer = await read({ signal: { throwIfAborted() {} } });
  assert.equal(answer.status, 'denied', JSON.stringify(answer));
  assert.equal(answer.reason, 'invalid_argument', JSON.stringify(answer));
  assert.equal(calls.list, 0, 'the signal is validated before the listing');
  assert.deepEqual(calls.observe, []);
  assert.equal(calls.perform, 0);
});

test('N1: a signal whose methods are all fakes is still refused', async () => {
  // Every method the module touches is present, so a shape check alone passes.
  // It is still not an AbortSignal: nothing will ever deliver an abort, so a
  // caller holding it believes it can cancel a call it cannot.
  const { calls } = bind({ observe: facts() });
  const fake = {
    aborted: false,
    reason: undefined,
    throwIfAborted() {},
    addEventListener() {},
    removeEventListener() {}
  };
  const answer = await read({ signal: fake });
  assert.equal(answer.status, 'denied', JSON.stringify(answer));
  assert.equal(answer.reason, 'invalid_argument', JSON.stringify(answer));
  assert.equal(calls.list, 0);
  assert.deepEqual(calls.observe, []);
});

test('N1 control: a real AbortSignal still cancels, before and during the call', async () => {
  // The fix must not be "reject every signal": real cancellation keeps working.
  bind({ observe: facts() });
  const early = new AbortController();
  early.abort();
  await assert.rejects(() => read({ signal: early.signal }), (e) => e?.name === 'AbortError');

  unbindSessionAdapter();
  const made = fakeAdapter({ observe: facts() });
  made.adapter.listSessions = silent;
  bindSessionAdapter({ adapter: made.adapter, authority: 'grant-1', evidence: evidence() });
  const mid = new AbortController();
  const pending = read({ signal: mid.signal });
  setTimeout(() => mid.abort(), 40).unref?.();
  await withGuard(assert.rejects(() => pending, (e) => e?.name === 'AbortError'), 'an aborted wait');
  assert.equal(made.calls.perform, 0);
});

test('N1: a host-originated AbortError is a verdict, not the caller cancelling', async () => {
  // The host rejecting with an AbortError of its own, while our caller never
  // asked to cancel, must not be rethrown as if the caller had cancelled: the
  // caller would attribute its own abort to a call it never aborted.
  const hostAbort = () => {
    const error = new Error('the host gave up');
    error.name = 'AbortError';
    return Promise.reject(error);
  };
  bind({ observe: hostAbort });
  const answer = await read();
  assert.equal(answer.status, 'unknown', JSON.stringify(answer));
  assert.equal(answer.reason, 'identity_unconfirmed', JSON.stringify(answer));
});

test('N1: a host AbortError is still a verdict when a live signal is unaborted', async () => {
  const live = new AbortController();
  const hostAbort = () => {
    const error = new Error('the host gave up');
    error.name = 'AbortError';
    return Promise.reject(error);
  };
  bind({ observe: hostAbort });
  const answer = await read({ signal: live.signal });
  assert.equal(live.signal.aborted, false, 'the caller never cancelled');
  assert.equal(answer.status, 'unknown', JSON.stringify(answer));
  assert.equal(answer.reason, 'identity_unconfirmed', JSON.stringify(answer));
});
