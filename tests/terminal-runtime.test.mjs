/**
 * Terminal host / session runtime (node --test, offline, no host action).
 *
 *   node --test tests/terminal-runtime.test.mjs
 *
 * Every assertion here runs against injected evidence and injected adapters. No test
 * starts a terminal, attaches to a multiplexer, touches a daemon, opens a socket or
 * writes a file, and no test needs a credential. Where the real process environment
 * is used at all (the "real host" group) it is only read, and the assertions are
 * about the *shape and honesty* of the answer, not about which terminal happens to
 * be running the suite — so the suite behaves identically on a developer's iTerm and
 * in a headless CI container.
 *
 * Placement: expects to live at <package>/tests/terminal-runtime.test.mjs next to
 * <package>/modules/terminals/ and <package>/apps/server/sessions.mjs. If those are
 * absent the groups are skipped with a reason instead of reported as passes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const TERMINALS = join(ROOT, 'modules', 'terminals');
const SERVER = join(ROOT, 'apps', 'server', 'sessions.mjs');
const MODULE_FILES = Object.freeze(['evidence.mjs', 'hosts.mjs', 'reasons.mjs', 'sessions.mjs']);

const missing = MODULE_FILES.map(name => join(TERMINALS, name)).concat(SERVER).filter(path => !fs.existsSync(path));
const skip = missing.length > 0 ? `absent: ${missing.join(', ')}` : false;

const load = path => import(pathToFileURL(path).href);
const terminals = skip ? {} : {
  evidence: await load(join(TERMINALS, 'evidence.mjs')),
  hosts: await load(join(TERMINALS, 'hosts.mjs')),
  reasons: await load(join(TERMINALS, 'reasons.mjs')),
  sessions: await load(join(TERMINALS, 'sessions.mjs')),
  server: await load(SERVER),
};

/* ------------------------------------------------------------------ fixtures */

const TTY = Object.freeze({ isTTY: true });
const PIPE = Object.freeze({ isTTY: false });
const AUTHORITY = 'test-authority';

/** A visible, attended iTerm2 with a complete session placement. */
const VERIFIED_ENV = Object.freeze({
  TERM: 'xterm-256color',
  TERM_PROGRAM: 'iTerm.app',
  ITERM_SESSION_ID: 'w0t0p0:2A1F',
  AIGENTRY_TARGET_CWD: '/workspace/core',
  AIGENTRY_TASK_ID: '8005',
  AIGENTRY_WORKER_SESSION_ID: 'worker-session-1',
  AIGENTRY_WORKER_ATTEMPT: 'attempt-7f3c',
  AIGENTRY_SESSION_ATTENDED: '1',
});

function evidenceFor(env, { stdout = TTY, stdin = TTY, cwd = '/workspace/core' } = {}) {
  return terminals.evidence.collectEvidence({ env, stdout, stdin, platform: 'darwin', cwd });
}

const SESSION = Object.freeze({
  id: 'sess-1',
  role: 'tester',
  cli: 'claude',
  taskId: '8005',
  state: 'running',
  host: 'iterm2',
  log: ['started'],
});

const PROOF = Object.freeze({
  workspace: '/workspace/core',
  task: '8005',
  sid: 'worker-session-1',
  attempt: 'attempt-7f3c',
  foreground: true,
  authority: { id: AUTHORITY },
});

/** A fully compliant adapter whose proof matches VERIFIED_ENV. `overrides` bends it. */
function makeAdapter(overrides = {}) {
  const calls = [];
  const { proof, ...rest } = overrides;
  const adapter = {
    hostId: 'iterm2',
    hostName: 'iTerm2',
    capabilities: ['agent-sessions', 'pane-control'],
    listSessions: async () => [SESSION],
    perform: async (request) => {
      calls.push(request);
      return { ...SESSION, state: request.action === 'stop' ? 'stopped' : 'running' };
    },
    ...rest,
    proof: { ...PROOF, scope: [...terminals.sessions.SESSION_ACTIONS], ...(proof ?? {}) },
  };
  return { adapter, calls };
}

const bound = (overrides = {}, env = VERIFIED_ENV, streams = {}) => ({
  adapter: makeAdapter(overrides).adapter,
  authority: AUTHORITY,
  evidence: evidenceFor(env, streams),
});

/**
 * The smallest well-formed body for one action, so a per-action test states the
 * action it is testing and nothing else. One definition, because a body that drifts
 * between tests turns a 400 into a false reading of the capability gate.
 */
const bodyFor = action => (action === 'create'
  ? { action, taskId: '8005', role: 'tester', cli: 'claude' }
  : { action, sessionId: 'sess-1', ...(action === 'delegate' ? { taskId: '8005' } : {}) });

/* ------------------------------------------------------- evidence allow-list */

test('evidence reads only allow-listed environment variables', { skip }, () => {
  const { collectEvidence, ENV_KEYS } = terminals.evidence;
  const touched = [];
  const env = new Proxy({ ...VERIFIED_ENV, AWS_SECRET_ACCESS_KEY: 'never-read', HTTPS_PROXY: 'http://user:pw@h' }, {
    get: (target, key) => {
      if (typeof key === 'string') touched.push(key);
      return target[key];
    },
  });
  const evidence = collectEvidence({ env, stdout: TTY, stdin: TTY, platform: 'darwin', cwd: '/workspace/core' });
  assert.ok(touched.length > 0, 'the detector must actually read the environment');
  for (const key of touched) assert.ok(ENV_KEYS.includes(key), `read a non-allow-listed variable: ${key}`);
  const serialized = JSON.stringify(evidence);
  assert.ok(!serialized.includes('never-read'), 'a secret value leaked into the evidence record');
  assert.ok(!serialized.includes('user:pw'), 'a proxy credential leaked into the evidence record');
});

test('evidence refuses control characters and over-long identifiers', { skip }, () => {
  const { identifier } = terminals.evidence;
  assert.equal(identifier('ok-1'), 'ok-1');
  assert.equal(identifier('  spaced  '), 'spaced');
  assert.equal(identifier('bad\u0000id'), null);
  assert.equal(identifier('line\nbreak'), null);
  assert.equal(identifier('x'.repeat(257)), null);
  assert.equal(identifier(''), null);
  assert.equal(identifier(42), null);
});

/* ------------------------------------------------------------ host detection */

test('documented host markers identify the host', { skip }, () => {
  const { detectHost } = terminals.hosts;
  const cases = [
    [{ TMUX: '/tmp/tmux-501/default,1234,3', TMUX_PANE: '%7', TERM: 'tmux-256color' }, 'tmux'],
    [{ STY: '9876.pts-1.host', TERM: 'screen' }, 'screen'],
    [{ ZELLIJ: '0', ZELLIJ_SESSION_NAME: 'main', TERM: 'xterm-256color' }, 'zellij'],
    [{ TERM_PROGRAM: 'Apple_Terminal', TERM_SESSION_ID: 'w0t0p0', TERM: 'xterm-256color' }, 'apple-terminal'],
    [{ TERM_PROGRAM: 'vscode', TERM: 'xterm-256color' }, 'vscode'],
    [{ WT_SESSION: 'ac2', TERM: 'xterm-256color' }, 'windows-terminal'],
    [{ KITTY_WINDOW_ID: '1', TERM: 'xterm-kitty' }, 'kitty'],
    [{ TERMINAL_EMULATOR: 'JetBrains-JediTerm', TERM: 'xterm-256color' }, 'jetbrains'],
  ];
  for (const [env, expected] of cases) {
    const host = detectHost(evidenceFor({ ...env, AIGENTRY_SESSION_ATTENDED: '1' }));
    assert.equal(host.id, expected);
    assert.equal(host.state, 'confirmed', `${expected}: ${host.detail}`);
    assert.equal(host.confidence, 'documented');
  }
});

test('a multiplexer inside an emulator owns the pane', { skip }, () => {
  const host = terminals.hosts.detectHost(evidenceFor({
    ...VERIFIED_ENV, TMUX: '/tmp/s,1,2', TMUX_PANE: '%1',
  }));
  assert.equal(host.id, 'tmux');
  assert.equal(host.session, '2', 'the tmux session index, not the socket path');
  assert.ok(!JSON.stringify(host).includes('/tmp/s'), 'the tmux socket path must not be reported');
  assert.deepEqual([...host.capabilities].sort(),
    ['foreground-tty', 'multiplexer', 'pane-id', 'placement', 'session-id', 'tty']);
});

test('project hosts with unconfirmed markers are reported as unverified', { skip }, () => {
  for (const env of [
    { PASEO_SESSION: 'p1', PASEO_WORKSPACE: '/workspace/core' },
    { CMUX_SESSION_ID: 'c1', CMUX_WORKSPACE: '/workspace/core' },
    { ATERM_SESSION: 'a1' },
  ]) {
    const host = terminals.hosts.detectHost(evidenceFor({ ...VERIFIED_ENV, ...env }));
    assert.equal(host.state, 'unverified');
    assert.equal(host.confidence, 'unconfirmed');
    assert.match(host.detail, /not a verified contract/);
  }
});

test('no marker at all is an explicit absent host, never a guess', { skip }, () => {
  const host = terminals.hosts.detectHost(evidenceFor({}, { stdout: PIPE, stdin: PIPE }));
  assert.equal(host.id, 'unknown');
  assert.equal(host.state, 'absent');
  assert.deepEqual([...host.capabilities], []);
});

test('a documented host without a visible foreground stays unverified', { skip }, () => {
  const piped = terminals.hosts.detectHost(evidenceFor(VERIFIED_ENV, { stdout: PIPE, stdin: PIPE }));
  assert.equal(piped.id, 'iterm2');
  assert.equal(piped.state, 'unverified');
  assert.match(piped.detail, /tty/);

  const unattended = terminals.hosts.detectHost(evidenceFor({ ...VERIFIED_ENV, AIGENTRY_SESSION_ATTENDED: '0' }));
  assert.equal(unattended.state, 'unverified');
  assert.match(unattended.detail, /attended marker is 0/);

  const dumb = terminals.hosts.detectHost(evidenceFor({ ...VERIFIED_ENV, TERM: 'dumb' }));
  assert.equal(dumb.state, 'unverified');
  assert.match(dumb.detail, /TERM is dumb/);
});

test('the host record carries only the four contract fields', { skip }, () => {
  const host = terminals.hosts.detectHost(evidenceFor(VERIFIED_ENV));
  const record = terminals.hosts.hostRecord(host);
  assert.deepEqual(Object.keys(record).sort(), ['capabilities', 'id', 'name', 'state']);
  assert.ok(!JSON.stringify(record).includes('2A1F'), 'the host session id must not ship in the record');
});

/* ------------------------------------------------------------- default deny */

test('nothing bound: state is honest and every action is 503', { skip }, async () => {
  const evidence = evidenceFor(VERIFIED_ENV);
  const state = await terminals.server.sessionState({ evidence });
  assert.deepEqual(state.sessions, []);
  assert.equal(state.capabilities.sessions, false);
  assert.equal(state.code, 'no-adapter');
  assert.match(state.reason, /세션/);
  assert.match(state.reason, /adapter/i);
  assert.equal(state.hosts.length, 1);
  assert.ok(!state.hosts[0].capabilities.includes('agent-sessions'));

  for (const action of terminals.sessions.SESSION_ACTIONS) {
    const result = await terminals.server.sessionAction(bodyFor(action), { evidence });
    assert.equal(result.status, 503, action);
    assert.equal(result.body.code, 'no-adapter');
    assert.equal(typeof result.body.error, 'string');
  }
});

test('the real current environment is reported, never simulated', { skip }, async () => {
  // Reads the process environment only. Asserts honesty, not a particular terminal.
  const state = await terminals.server.sessionState();
  assert.equal(state.capabilities.sessions, false, 'no adapter is bound in a test run');
  assert.deepEqual(state.sessions, []);
  assert.equal(state.hosts.length, 1);
  assert.ok(terminals.hosts.HOST_STATES.includes(state.hosts[0].state));
  assert.ok(Array.isArray(state.hosts[0].capabilities));
  assert.equal(typeof state.reason, 'string');
});

/* ------------------------------------------------------------ proof failures */

/**
 * Every case below fails a check that is independent of the requested action, so each
 * one makes the binding unusable for *any* action. That is what lets this test assert
 * one shared postcondition for all of them: the action is a 503 naming the failed
 * check, and the status query agrees that there is no session capability at all.
 *
 * 'scope' is the one check that is per-action, so it is deliberately not in this list
 * — a scope restriction leaves the binding verified and denies only the actions
 * outside the grant. Its semantics are pinned by the two tests that follow.
 */
test('each proof check denies with its own reason code', { skip }, async () => {
  const create = bodyFor('create');
  const cases = [
    ['adapter-shape', { ...bound(), adapter: { hostId: 'iterm2' } }],
    ['adapter-shape', { ...bound({ proof: { scope: ['launch-everything'] } }) }],
    ['adapter-shape', { ...bound({ proof: { foreground: false } }) }],
    ['host-unverified', bound({}, { ...VERIFIED_ENV, AIGENTRY_SESSION_ATTENDED: '0' })],
    ['host-unverified', bound({}, { ...VERIFIED_ENV, PASEO_SESSION: 'p1' })],
    ['host-mismatch', bound({ hostId: 'tmux' })],
    ['authority-missing', { ...bound(), authority: null }],
    ['authority-missing', { ...bound(), authority: 'some-other-grant' }],
    ['attempt-mismatch', bound({ proof: { attempt: 'attempt-other' } })],
    ['task-mismatch', bound({ proof: { task: '999' } })],
    ['sid-mismatch', bound({ proof: { sid: 'worker-session-2' } })],
    ['workspace-mismatch', bound({ proof: { workspace: '/elsewhere' } })],
    // A piped stream is caught one check earlier, by host confirmation itself.
    ['host-unverified', bound({}, VERIFIED_ENV, { stdout: PIPE, stdin: PIPE })],
  ];
  for (const [code, options] of cases) {
    const result = await terminals.server.sessionAction(create, options);
    assert.equal(result.status, 503, `${code}: expected 503`);
    assert.equal(result.body.code, code);
    assert.ok(result.body.error.length > 10, 'a denial must state the reason');
    const state = await terminals.server.sessionState(options);
    assert.equal(state.capabilities.sessions, false, code);
    assert.deepEqual(state.sessions, [], code);
  }
});

test('a restricted scope denies exactly the actions outside the grant', { skip }, async () => {
  // The grant deliberately includes 'delegate': delegation is the widest action on the
  // surface, so a grant that names it must still be honoured exactly, and a grant that
  // omits it must deny it before the adapter is ever asked.
  const granted = Object.freeze(['pause', 'delegate']);
  const withheld = terminals.sessions.SESSION_ACTIONS.filter(action => !granted.includes(action));
  const { adapter, calls } = makeAdapter({ proof: { scope: [...granted] } });
  const options = { adapter, authority: AUTHORITY, evidence: evidenceFor(VERIFIED_ENV) };

  for (const action of withheld) {
    const result = await terminals.server.sessionAction(bodyFor(action), options);
    assert.equal(result.status, 503, action);
    assert.equal(result.body.code, 'scope-denied', action);
    assert.match(result.body.error, /scope/, action);
  }
  assert.deepEqual(calls, [], 'an out-of-scope action must never reach the adapter');
  assert.deepEqual(withheld, ['create', 'resume', 'approve', 'stop'], 'every withheld action was exercised');

  // ...and the granted actions are really performed. A gate that denied these too
  // would hide a scope bug behind a refusal that looks responsible.
  for (const action of granted) {
    const result = await terminals.server.sessionAction(bodyFor(action), options);
    assert.equal(result.status, 200, action);
    assert.equal(result.body.receipt.action, action, 'the receipt names the action that was actually asked for');
  }
  assert.deepEqual(calls.map(call => call.action), [...granted], 'the adapter saw the exact granted actions, in order');
});

test('a status query under a restricted scope makes no scope decision', { skip }, async () => {
  const { adapter, calls } = makeAdapter({ proof: { scope: ['pause'] } });
  const evidence = evidenceFor(VERIFIED_ENV);
  const options = { adapter, authority: AUTHORITY, evidence };

  // verifyProof without an action reports no 'scope' key at all. The check was not
  // run, so neither a caller nor a later reader of `checks` may read the verified
  // result as "every action is permitted" — the distinction this test exists to hold.
  const host = terminals.hosts.detectHost(evidence);
  const capability = terminals.sessions.verifyProof({ adapter, host, evidence, authority: AUTHORITY });
  assert.equal(capability.verified, true);
  assert.equal(capability.failure, null);
  assert.equal(Object.hasOwn(capability.checks, 'scope'), false, 'a status query must not record a scope verdict');
  assert.equal(terminals.sessions.verifyProof({ adapter, host, evidence, authority: AUTHORITY, action: 'pause' }).verified, true);
  assert.equal(terminals.sessions.verifyProof({ adapter, host, evidence, authority: AUTHORITY, action: 'stop' }).checks.scope, false);

  // The read-only surface therefore stays live: listSessions is not one of
  // SESSION_ACTIONS, and a narrow grant must narrow actions rather than blind the
  // operator to the sessions that are running.
  const state = await terminals.server.sessionState(options);
  assert.equal(state.capabilities.sessions, true);
  assert.deepEqual(Object.keys(state).sort(), ['capabilities', 'hosts', 'sessions'], 'a live surface carries no refusal fields');
  assert.deepEqual(state.sessions, [{ ...SESSION, log: ['started'] }]);
  assert.ok(state.hosts[0].capabilities.includes('agent-sessions'));

  // A status query is not a bypass: the per-action denial is unchanged after it, and
  // nothing the status did reached the adapter's action path.
  const denied = await terminals.server.sessionAction(bodyFor('stop'), options);
  assert.equal(denied.status, 503);
  assert.equal(denied.body.code, 'scope-denied');
  assert.deepEqual(calls, [], 'neither the status query nor the denial invoked perform');
});

test('a denied action never reaches the adapter', { skip }, async () => {
  const { adapter, calls } = makeAdapter({ proof: { scope: ['pause'] } });
  const options = { adapter, authority: AUTHORITY, evidence: evidenceFor(VERIFIED_ENV) };
  const result = await terminals.server.sessionAction({ action: 'stop', sessionId: 'sess-1' }, options);
  assert.equal(result.status, 503);
  assert.equal(result.body.code, 'scope-denied');
  assert.deepEqual(calls, [], 'the adapter was invoked for an out-of-scope action');
});

test('proof checks run in order and stop at the first failure', { skip }, () => {
  const evidence = evidenceFor(VERIFIED_ENV);
  const host = terminals.hosts.detectHost(evidence);
  const { adapter } = makeAdapter({ proof: { sid: 'wrong' } });
  const result = terminals.sessions.verifyProof({ adapter, host, evidence, authority: AUTHORITY, action: 'create' });
  assert.equal(result.verified, false);
  assert.equal(result.failure, 'sid-mismatch');
  assert.deepEqual(result.checks, { binding: true, host: true, authority: true, attempt: true, task: true, sid: false });
  assert.match(result.detail, /sid/);
});

test('the foreground gate is independent of host confirmation', { skip }, () => {
  // detectHost already refuses to confirm a host without a visible terminal, so this
  // check is the second, independent gate: even a host record asserting 'confirmed'
  // cannot carry an action while the evidence shows no attended terminal.
  const evidence = evidenceFor(VERIFIED_ENV, { stdout: PIPE, stdin: PIPE });
  const host = { ...terminals.hosts.detectHost(evidence), state: 'confirmed', detail: null };
  const { adapter } = makeAdapter();
  const result = terminals.sessions.verifyProof({ adapter, host, evidence, authority: AUTHORITY, action: 'create' });
  assert.equal(result.verified, false);
  assert.equal(result.failure, 'not-foreground');
  assert.equal(result.checks.foreground, false);
  assert.match(result.detail, /tty/);
});

/* -------------------------------------------------------------- happy path */

test('a verified adapter performs the action and yields an auditable receipt', { skip }, async () => {
  const { adapter, calls } = makeAdapter();
  const options = { adapter, authority: AUTHORITY, evidence: evidenceFor(VERIFIED_ENV), now: () => '2026-12-15T00:00:00.000Z' };
  const result = await terminals.server.sessionAction({ action: 'stop', sessionId: 'sess-1' }, options);
  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  assert.deepEqual(result.body.receipt, {
    action: 'stop',
    sessionId: 'sess-1',
    host: 'iterm2',
    task: '8005',
    sid: 'worker-session-1',
    attempt: 'attempt-7f3c',
    at: '2026-12-15T00:00:00.000Z',
  });
  assert.equal(result.body.session.state, 'stopped');
  assert.deepEqual(calls, [{ action: 'stop', sessionId: 'sess-1', taskId: null, role: null, cli: null, host: 'iterm2' }]);
});

test('a verified adapter supplies the session list and the host capability', { skip }, async () => {
  const state = await terminals.server.sessionState(bound());
  assert.equal(state.capabilities.sessions, true);
  assert.deepEqual(Object.keys(state).sort(), ['capabilities', 'hosts', 'sessions']);
  assert.deepEqual(state.sessions, [{ ...SESSION, log: ['started'] }]);
  assert.deepEqual(Object.keys(state.sessions[0]).sort(), ['cli', 'host', 'id', 'log', 'role', 'state', 'taskId']);
  assert.ok(state.hosts[0].capabilities.includes('agent-sessions'));
  assert.ok(state.hosts[0].capabilities.includes('foreground-tty'));
  assert.equal(state.hosts[0].state, 'confirmed');
});

test('create passes task, role and cli through to the adapter', { skip }, async () => {
  const task = '642.2';
  const authority = 'grant-642.2';
  const sid = 'caller-642.2';
  const env = { ...VERIFIED_ENV, AIGENTRY_TASK_ID: task, AIGENTRY_WORKER_SESSION_ID: sid };
  const row = { ...SESSION, taskId: task, role: 'builder', cli: 'claude-code' };
  const calls = [];
  const { adapter } = makeAdapter({
    proof: { task, sid, authority: { id: authority }, scope: ['create'] },
    listSessions: async () => [],
    perform: async request => { calls.push(request); return row; },
  });
  const result = await terminals.server.sessionAction(
    { action: 'create', taskId: '#642.2', role: 'builder', cli: 'claude-code' },
    { adapter, authority, evidence: evidenceFor(env) },
  );
  assert.equal(result.body.receipt.task, task);
  assert.equal(result.body.receipt.sid, sid);
  assert.equal(result.body.session.taskId, task);
  assert.equal(calls.length, 1);
  assert.equal(result.status, 200);
  assert.equal(calls[0].taskId, '642.2', 'a leading # is display sugar for a queue number');
  assert.equal(calls[0].role, 'builder');
  assert.equal(calls[0].cli, 'claude-code');
  assert.equal(calls[0].sessionId, null);
});

test('task 8005 cannot create #642.2', { skip }, async () => {
  const { adapter, calls } = makeAdapter();
  const result = await terminals.server.sessionAction(
    { action: 'create', taskId: '#642.2', role: 'builder', cli: 'claude-code' },
    { adapter, authority: AUTHORITY, evidence: evidenceFor(VERIFIED_ENV) },
  );
  assert.deepEqual(calls, []);
  assert.equal(result.status, 503);
  assert.equal(result.body.receipt, undefined);
});

/* -------------------------------------------------------- body validation */

test('a malformed body is a 400 before any host question is asked', { skip }, async () => {
  const options = bound();
  const cases = [
    ['invalid-body', null],
    ['invalid-body', 'create'],
    ['invalid-body', []],
    ['unknown-action', {}],
    ['unknown-action', { action: 'launch' }],
    ['unknown-action', { action: 'CREATE' }],
    ['unknown-field', { action: 'pause', sessionId: 's1', command: 'rm -rf /' }],
    ['missing-field', { action: 'pause' }],
    ['missing-field', { action: 'create', role: 'tester', cli: 'claude' }],
    ['missing-field', { action: 'delegate', sessionId: 's1' }],
    ['invalid-field', { action: 'create', taskId: '8005', role: 'tester', cli: 'claude', sessionId: 's1' }],
    ['invalid-field', { action: 'create', taskId: 'Not A Slug', role: 'tester', cli: 'claude' }],
    ['invalid-field', { action: 'create', taskId: '8005', role: 'Tester', cli: 'claude' }],
    ['invalid-field', { action: 'create', taskId: '8005', role: 'tester', cli: '../../bin/sh' }],
    ['invalid-field', { action: 'pause', sessionId: 'sess 1' }],
    ['invalid-field', { action: 'pause', sessionId: 'sess\n1' }],
  ];
  for (const [code, body] of cases) {
    const result = await terminals.server.sessionAction(body, options);
    assert.equal(result.status, 400, JSON.stringify(body));
    assert.equal(result.body.code, code, JSON.stringify(body));
    assert.equal(typeof result.body.error, 'string');
  }
});

test('a body carrying __proto__ is refused, not merged', { skip }, async () => {
  const body = JSON.parse('{"action":"pause","sessionId":"s1","__proto__":{"polluted":true}}');
  const result = await terminals.server.sessionAction(body, bound());
  assert.equal(result.status, 400);
  assert.equal(result.body.code, 'unknown-field');
  assert.equal({}.polluted, undefined);
});

test('an action for another host is refused', { skip }, async () => {
  const result = await terminals.server.sessionAction({ action: 'pause', sessionId: 's1', host: 'tmux' }, bound());
  assert.equal(result.status, 503);
  assert.equal(result.body.code, 'host-mismatch');
});

/* ------------------------------------------------------- adapter failures */

test('an adapter that throws is a 502, not a pretended success', { skip }, async () => {
  const options = { ...bound({ perform: async () => { throw new Error('pane is gone'); } }) };
  const result = await terminals.server.sessionAction({ action: 'pause', sessionId: 'sess-1' }, options);
  assert.equal(result.status, 502);
  assert.equal(result.body.code, 'adapter-failed');
  assert.match(result.body.error, /pane is gone/);
});

test('an off-contract adapter answer is a 502', { skip }, async () => {
  for (const bad of [null, {}, { ...SESSION, state: 'RUNNING' }, { ...SESSION, log: [7] }, { ...SESSION, host: 'tmux' }]) {
    const options = { ...bound({ perform: async () => bad }) };
    const result = await terminals.server.sessionAction({ action: 'pause', sessionId: 'sess-1' }, options);
    assert.equal(result.status, 502, JSON.stringify(bad));
    assert.equal(result.body.code, 'adapter-response');
  }
});

test('a failing or off-contract listing degrades to no sessions, with the reason', { skip }, async () => {
  const thrown = await terminals.server.sessionState({ ...bound({ listSessions: async () => { throw new Error('socket closed'); } }) });
  assert.equal(thrown.capabilities.sessions, false);
  assert.equal(thrown.code, 'adapter-failed');
  assert.match(thrown.reason, /socket closed/);

  const notArray = await terminals.server.sessionState({ ...bound({ listSessions: async () => ({}) }) });
  assert.equal(notArray.code, 'adapter-response');

  const bad = await terminals.server.sessionState({ ...bound({ listSessions: async () => [SESSION, { id: 'x' }] }) });
  assert.equal(bad.capabilities.sessions, false);
  assert.deepEqual(bad.sessions, [], 'a partial list must never be presented as complete');
  assert.equal(bad.code, 'adapter-response');
});

test('session logs are clamped instead of unbounded', { skip }, async () => {
  const log = Array.from({ length: 900 }, (_, index) => `line ${index}`.padEnd(3000, 'x'));
  const state = await terminals.server.sessionState({ ...bound({ listSessions: async () => [{ ...SESSION, log }] }) });
  assert.equal(state.capabilities.sessions, true);
  const lines = state.sessions[0].log;
  assert.equal(lines.length, 500);
  assert.equal(lines[0].startsWith('line 400'), true, 'the newest lines are kept');
  assert.equal(lines[0].length, 2001);
});

/* ------------------------------------------------------------- invariants */

test('the session surface cannot launch, connect or simulate anything', { skip }, () => {
  const files = MODULE_FILES.map(name => join(TERMINALS, name)).concat(SERVER);
  for (const path of files) {
    const source = fs.readFileSync(path, 'utf8');
    for (const forbidden of ['node:child_process', 'child_process', 'node:net', 'node:http', 'node:dgram', 'node:worker_threads']) {
      assert.ok(!source.includes(`from '${forbidden}'`), `${path} imports ${forbidden}`);
      assert.ok(!source.includes(`require('${forbidden}')`), `${path} requires ${forbidden}`);
    }
    assert.ok(!/\bimport\s*\(/.test(source), `${path} uses a dynamic import`);
    assert.ok(!/\bexec(Sync|File)?\s*\(/.test(source), `${path} looks like it executes a command`);
  }
});

test('every refusal code renders in both languages', { skip }, () => {
  for (const code of terminals.reasons.REASON_CODES) {
    const ko = terminals.reasons.reason(code);
    const en = terminals.reasons.reason(code, { locale: 'en' });
    assert.ok(ko.ko.length > 5 && ko.en.length > 5, code);
    assert.match(ko.error, /[가-힣]/, `${code} must render Korean by default`);
    assert.ok(ko.error.includes(ko.en), `${code} must carry the English sentence alongside`);
    assert.equal(en.error, en.en, `${code} must render plain English on request`);
    assert.deepEqual(Object.keys(terminals.reasons.errorBody(code)).sort(), ['code', 'error']);
  }
  assert.throws(() => terminals.reasons.reason('made-up-code'), /Unknown refusal reason code/);
});

test('binding a malformed adapter fails at bind time, not at first use', { skip }, () => {
  const { bindSessionAdapter, unbindSessionAdapter } = terminals.server;
  assert.throws(() => bindSessionAdapter({ adapter: { hostId: 'iterm2' }, authority: AUTHORITY }), /cannot be bound/);
  assert.throws(() => bindSessionAdapter({ authority: AUTHORITY }), /cannot be bound/);
  unbindSessionAdapter();
});

test('an explicit binding is used, and unbinding restores default deny', { skip }, async () => {
  const { bindSessionAdapter, unbindSessionAdapter, sessionState } = terminals.server;
  const evidence = evidenceFor(VERIFIED_ENV);
  try {
    const summary = bindSessionAdapter({ adapter: makeAdapter().adapter, authority: AUTHORITY, evidence });
    assert.equal(summary.host, 'iterm2');
    assert.equal(summary.capability.sessions, true);
    const state = await sessionState({ evidence });
    assert.equal(state.capabilities.sessions, true);
    assert.equal(state.sessions.length, 1);
  } finally {
    unbindSessionAdapter();
  }
  const after = await sessionState({ evidence });
  assert.equal(after.capabilities.sessions, false);
  assert.equal(after.code, 'no-adapter');
});
