import test from 'node:test';
import assert from 'node:assert/strict';
import { collectEvidence } from '../modules/terminals/evidence.mjs';
import {
  bindSessionAdapter, unbindSessionAdapter, sessionState, sessionAction,
} from '../apps/server/sessions.mjs';
import { loadSessionBridge } from '../apps/server/session-bridge.mjs';

const bridge = await loadSessionBridge();
const marker = 'SYNTHETIC_PRIVATE_DETAIL_209';
const pause = { action: 'pause', sessionId: 'worker', role: 'tester' };

function fixture(t, task = '642.2', legacy = false) {
  const evidence = collectEvidence({
    platform: 'darwin', cwd: '/unit', stdin: { isTTY: true }, stdout: { isTTY: true },
    env: {
      TERM: 'xterm', TERM_PROGRAM: 'iTerm.app', ITERM_SESSION_ID: 'unit',
      AIGENTRY_SESSION_ATTENDED: '1', AIGENTRY_WORKER_ATTEMPT: 'current',
      ...(legacy ? { AIGENTRY_TASK: task, AIGENTRY_SID: 'caller', AIGENTRY_TARGET_CWD: '/unit' }
        : { AIGENTRY_TASK_ID: task, AIGENTRY_WORKER_SESSION_ID: 'caller', AIGENTRY_WORKSPACE: '/unit' }),
    },
  });
  const f = {
    row: { id: 'worker', role: 'tester', cli: 'codex', host: 'iterm2', state: 'running', taskId: task },
    reads: 0, calls: [],
  };
  const adapter = {
    hostId: 'iterm2', hostName: 'iTerm2', capabilities: [],
    proof: {
      task, sid: 'caller', workspace: '/unit', attempt: 'current',
      foreground: true, authority: { id: 'unit' }, scope: ['pause'],
    },
    async listSessions() {
      if (++f.reads === f.failRead) throw new Error(marker);
      return [{ ...f.row }];
    },
    async perform(fields) {
      f.calls.push({ ...fields });
      if (f.failPerform) throw new Error(marker);
      return { ...f.row, ...f.reply };
    },
  };
  t.after(unbindSessionAdapter);
  assert.equal(bindSessionAdapter({ adapter, evidence, authority: 'unit' }).capability.sessions, true);
  return f;
}

async function act(surface, body) {
  if (surface === 'direct') return sessionAction(body);
  try {
    const { result } = await bridge.act(body);
    return { status: 200, body: result };
  } catch (error) {
    return { status: error.status, body: { error: error.message, ...error } };
  }
}

function closed(state) {
  assert.equal(state.capabilities.sessions, false);
  assert.deepEqual(state.sessions, []);
}

for (const surface of ['direct', 'bridge']) {
  const state = () => surface === 'direct' ? sessionState() : bridge.view();

  for (const stage of ['state', 'preflight', 'perform', ...(surface === 'bridge' ? ['second-list'] : [])]) {
    test(`${surface} / ${stage} exception stays private`, async t => {
      const f = fixture(t);
      f.failPerform = stage === 'perform';
      f.failRead = f.failPerform ? 0 : stage === 'second-list' ? 2 : 1;
      let logs = '';
      const write = process.stderr.write;
      let response;
      try {
        process.stderr.write = chunk => { logs += chunk; return true; };
        response = stage === 'state' ? await state() : await act(surface, pause);
      } finally {
        process.stderr.write = write;
      }
      const responseLeak = Number(JSON.stringify(response).includes(marker));
      const loggerLeak = Number(logs.includes(marker));
      t.diagnostic(`responseLeak=${responseLeak} loggerLeak=${loggerLeak} reads=${f.reads} perform=${f.calls.length}`);
      assert.equal(f.calls.length, Number(f.failPerform));
      assert.equal(f.reads, f.failRead || (surface === 'bridge' ? 2 : 1));
      if (stage === 'state') closed(response);
      else {
        assert.equal(response.status, f.failPerform ? 502 : 503);
        assert.ok(response.body.error);
        assert.equal(response.body.receipt, undefined);
        if (surface === 'bridge') assert.match(logs, /sessions\.(refused|unavailable)/);
      }
      assert.deepEqual({ responseLeak, loggerLeak }, { responseLeak: 0, loggerLeak: 0 });
    });
  }

  for (const taskId of [642.2, Number.MAX_SAFE_INTEGER + 1]) {
    // Match the lossy string representation so an unrelated ownership denial cannot mask coercion.
    test(`${surface} / numeric row ${taskId} closes state and blocks pause`, async t => {
      const f = fixture(t, String(taskId));
      f.row.taskId = taskId;
      f.row.log = [marker];
      const view = await state();
      const result = await act(surface, pause);
      t.diagnostic(`visibleRows=${view.sessions.length} unauthorizedPerform=${f.calls.length}`);
      closed(view);
      assert.ok(!JSON.stringify([view, result]).includes(marker));
      assert.equal(result.status, 503);
      assert.equal(f.calls.length, 0);
    });

    test(`${surface} / invalid numeric request ${taskId} fails before listing`, async t => {
      const f = fixture(t, String(taskId));
      const result = await act(surface, { ...pause, taskId });
      t.diagnostic(`status=${result.status} reads=${f.reads} unauthorizedPerform=${f.calls.length}`);
      assert.deepEqual([result.status, f.reads, f.calls.length], [400, 0, 0]);
      assert.equal(result.body.receipt, undefined);
    });

    test(`${surface} / reject numeric reply ${taskId} without receipt`, async t => {
      const f = fixture(t, String(taskId));
      f.reply = { taskId };
      const result = await act(surface, pause);
      t.diagnostic(`status=${result.status} perform=${f.calls.length} receipts=${Number(!!result.body.receipt)}`);
      assert.equal(f.calls.length, 1);
      assert.equal(result.status, 502);
      assert.equal(result.body.receipt, undefined);
    });
  }

  for (const taskId of ['#642.2', '#642.20', 642, Number.MAX_SAFE_INTEGER]) {
    test(`${surface} / preserve ${taskId} and role`, async t => {
      const task = String(taskId).replace(/^#/, '');
      const f = fixture(t, task, taskId === '#642.20');
      assert.equal((await state()).sessions[0].taskId, task);
      const result = await act(surface, { ...pause, taskId });
      t.diagnostic(`permittedPerform=${f.calls.length} status=${result.status}`);
      assert.equal(result.status, 200);
      assert.equal(result.body.receipt.task, task);
      assert.equal(result.body.session.role, 'tester');
      assert.deepEqual(f.calls, [{ ...pause, taskId: task, cli: null, host: 'iterm2' }]);
    });
  }

  for (const [label, fields, status] of [
    ['different spelling', { taskId: '#642.20' }, 503],
    ['different role', { role: 'builder' }, 503],
    ['task alias', { task: '642.20' }, 400],
    ['role alias', { sessionRole: 'builder' }, 400],
  ]) {
    test(`${surface} / reject ${label}`, async t => {
      const f = fixture(t);
      const result = await act(surface, { ...pause, ...fields });
      t.diagnostic(`status=${result.status} unauthorizedPerform=${f.calls.length}`);
      assert.equal(result.status, status);
      assert.equal(f.calls.length, 0);
    });
  }

  for (const alias of ['task', 'task_id', 'sessionId', 'roleName']) {
    test(`${surface} / competing row alias ${alias} closes state`, async t => {
      const f = fixture(t);
      f.row[alias] = 'other';
      const view = await state();
      const result = await act(surface, pause);
      t.diagnostic(`visibleRows=${view.sessions.length} unauthorizedPerform=${f.calls.length}`);
      closed(view);
      assert.equal(result.status, 503);
      assert.equal(f.calls.length, 0);
    });
  }

  for (const field of ['role', 'cli']) {
    test(`${surface} / mismatched reply ${field} receives no receipt`, async t => {
      const f = fixture(t);
      f.reply = { [field]: 'other' };
      const result = await act(surface, pause);
      t.diagnostic(`status=${result.status} perform=${f.calls.length} receipts=${Number(!!result.body.receipt)}`);
      assert.equal(f.calls.length, 1);
      assert.equal(result.status, 502);
      assert.equal(result.body.receipt, undefined);
    });
  }
}
