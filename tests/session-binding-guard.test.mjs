import test from 'node:test';
import assert from 'node:assert/strict';
import { collectEvidence } from '../modules/terminals/evidence.mjs';
import {
  bindSessionAdapter, unbindSessionAdapter, sessionState, sessionAction,
} from '../apps/server/sessions.mjs';
import { loadSessionBridge, __internals } from '../apps/server/session-bridge.mjs';

const bridge = await loadSessionBridge();
const task = '642.2';
const row = {
  id: 'worker', host: 'iterm2', role: 'tester', cli: 'codex',
  taskId: task, state: 'running', log: ['PRIVATE_ROW_LOG'],
};
const targeted = ['pause', 'resume', 'approve', 'stop', 'delegate'];
const request = action => action === 'create'
  ? { action, taskId: '#642.2', role: row.role, cli: row.cli }
  : { action, sessionId: row.id, ...(action === 'delegate' ? { taskId: '#642.2' } : {}) };

// Only the terminal boundary is synthetic. Both paths use the same module binding.
function register(t, action, { authority = 'unit', placement = task } = {}) {
  const evidence = collectEvidence({
    platform: 'darwin', cwd: '/unit', stdin: { isTTY: true }, stdout: { isTTY: true },
    env: {
      TERM: 'xterm', TERM_PROGRAM: 'iTerm.app', ITERM_SESSION_ID: 'unit',
      AIGENTRY_TASK_ID: placement, AIGENTRY_WORKER_SESSION_ID: 'caller',
      AIGENTRY_WORKER_ATTEMPT: 'current', AIGENTRY_SESSION_ATTENDED: '1',
      AIGENTRY_WORKSPACE: '/unit',
    },
  });
  const f = { calls: [], reads: 0, rows: [row], response: row };
  const adapter = {
    hostId: row.host, hostName: 'iTerm2', capabilities: [],
    proof: {
      task: placement, sid: 'caller', workspace: '/unit', attempt: 'current',
      authority: { id: 'unit' }, foreground: true, scope: [action],
    },
    async listSessions() {
      f.reads++;
      await f.onRead?.();
      return structuredClone(f.rows);
    },
    async perform(fields) {
      f.calls.push({ ...fields });
      return structuredClone(f.response);
    },
  };
  t.after(unbindSessionAdapter);
  const options = { adapter, evidence, authority };
  bindSessionAdapter(options);
  return Object.assign(f, { adapter, options });
}

function privateFree(value) {
  assert.doesNotMatch(JSON.stringify(value) + String(value), /PRIVATE_ROW_LOG|PRIVATE_DETAIL/);
}

function closed(state) {
  assert.equal(state.capabilities.sessions, false);
  assert.deepEqual(state.sessions, []);
  privateFree(state);
}

async function refused(body, status) {
  await assert.rejects(bridge.act(body), error => {
    assert.equal(error.status, status);
    privateFree(error);
    return true;
  });
}

async function denyBoth(f, body, status = 503, publicStatus = status) {
  const result = await sessionAction(body);
  assert.deepEqual(f.calls, []);
  assert.equal(result.status, status);
  assert.equal(result.body.receipt, undefined);
  assert.equal(result.body.session, undefined);
  privateFree(result);
  await refused(body, publicStatus);
  assert.deepEqual(f.calls, []);
}

for (const authority of [null, '', 'other']) {
  test(`adapter proof alone cannot grant access (authority ${JSON.stringify(authority)})`, async t => {
    const f = register(t, 'pause', { authority });
    closed(await sessionState());
    closed(await bridge.view());
    await denyBoth(f, request('pause'));
    assert.equal(f.reads, 0);
  });
}

test('unbound provider with synthetic evidence stays closed', async () => {
  unbindSessionAdapter();
  const options = { evidence: collectEvidence({ env: {}, platform: 'linux', cwd: '/unit',
    stdin: { isTTY: false }, stdout: { isTTY: false } }) };
  closed(await sessionState(options));
  assert.equal((await sessionAction(request('pause'), options)).status, 503);
});

test('narrow grant allows status but cannot perform another verb', async t => {
  const f = register(t, 'pause');
  assert.deepEqual((await bridge.view()).sessions, [row]);
  await denyBoth(f, request('stop'));
});

for (const action of ['create', ...targeted]) {
  test(`${action} accepts matching placement through registered provider and bridge`, async t => {
    const f = register(t, action);
    if (action === 'create') f.rows = [];
    const state = await bridge.view();
    assert.equal(state.capabilities.sessions, true);
    assert.deepEqual(state.sessions, f.rows);
    const body = request(action);
    const direct = await sessionAction(body);
    assert.equal(direct.status, 200);
    const via = await bridge.act(request(action));
    assert.equal(via.host, row.host);
    for (const answer of [direct.body, via.result]) {
      assert.equal(answer.ok, true);
      assert.equal(answer.receipt.task, task);
      assert.equal(answer.receipt.sid, 'caller');
      assert.equal(answer.receipt.sessionId, row.id);
      assert.deepEqual(answer.session, row);
    }
    const fields = {
      action, host: row.host, sessionId: body.sessionId ?? null,
      taskId: body.taskId ? task : null, role: body.role ?? null, cli: body.cli ?? null,
    };
    assert.deepEqual(f.calls, [fields, fields]);
  });

  test(`${action} rejects a distinct dotted task even if numerically equal`, async t => {
    const f = register(t, action);
    await denyBoth(f, { ...request(action), taskId: '#642.20' });
  });

  test(`${action} rejects explicit host disagreement`, async t => {
    const f = register(t, action);
    await denyBoth(f, { ...request(action), host: 'tmux' });
  });

  for (const patch of [{ taskId: '643' }, { taskId: null }, { host: 'tmux' },
    ...(action === 'create' ? [] : [{ id: 'another' }])]) {
    test(`${action} rejects response ${JSON.stringify(patch)} without a receipt`, async t => {
      const f = register(t, action);
      f.response = { ...row, ...patch };
      const result = await sessionAction(request(action));
      assert.equal(f.calls.length, 1);
      assert.equal(result.status, 502);
      assert.equal(result.body.code, 'adapter-response');
      assert.equal(result.body.receipt, undefined);
      assert.equal(result.body.session, undefined);
      privateFree(result);
      await refused(request(action), 502);
      assert.equal(f.calls.length, 2);
    });
  }
}

for (const action of targeted) {
  test(`${action} resolves an explicit matching task and host`, async t => {
    const f = register(t, action);
    const body = { ...request(action), taskId: '#642.2', host: row.host };
    assert.equal((await bridge.act(body)).result.ok, true);
    assert.deepEqual(f.calls, [{ ...body, taskId: task, role: null, cli: null }]);
  });

  test(`${action} requires a known target even with matching task and host`, async t => {
    const f = register(t, action);
    await denyBoth(f, { ...request(action), sessionId: 'absent', taskId: task, host: row.host }, 503, 404);
  });

  for (const [label, rows] of [
    ['foreign', [{ ...row, taskId: '643' }]],
    ['missing task', [{ ...row, taskId: undefined }]],
    ['invalid task', [{ ...row, taskId: '##642.2' }]],
    ['duplicate', [row, { ...row }]],
    ['normalized duplicate', [row, { ...row, id: ' worker ' }]],
    ['other host', [{ ...row, host: 'tmux' }]],
    ['mixed owners', [row, { ...row, id: 'second', taskId: '643' }]],
    ['listing exception', null],
  ]) {
    test(`${action} closes both views and refuses dispatch on ${label}`, async t => {
      const f = register(t, action);
      f.rows = rows;
      if (!rows) f.onRead = () => { throw new Error('listing unavailable'); };
      await denyBoth(f, request(action));
      closed(await sessionState());
      closed(await bridge.view());
    });
  }

  test(`${action} rechecks ownership after the bridge view`, async t => {
    const f = register(t, action);
    f.onRead = () => {
      if (f.reads > 1) f.rows = [{ ...row, taskId: '643' }];
    };
    await refused(request(action), 503);
    assert.ok(f.reads >= 2);
    assert.deepEqual(f.calls, []);
  });

  for (const change of ['replace', 'revoke', 'scope']) {
    test(`${action} rejects ${change} during provider enumeration`, async t => {
      const f = register(t, action);
      let replacement;
      f.onRead = async () => {
        await Promise.resolve();
        if (change === 'replace') replacement = register(t, action);
        if (change === 'revoke') unbindSessionAdapter();
        if (change === 'scope') f.adapter.proof.scope = ['create'];
      };
      const result = await sessionAction(request(action));
      assert.equal(f.reads, 1);
      assert.equal(result.status, 503);
      assert.deepEqual(f.calls, []);
      if (replacement) assert.deepEqual(replacement.calls, []);
      privateFree(result);
    });
  }
}

for (const surface of ['state', 'view', 'act']) {
  test(`${surface} discards an in-flight list after a new binding takes over`, async t => {
    const f = register(t, 'delegate');
    let next;
    f.onRead = async () => {
      await Promise.resolve();
      next = register(t, 'delegate', { placement: '643' });
      next.rows = [{ ...row, taskId: '643' }];
    };
    if (surface === 'act') await refused(request('delegate'), 503);
    else closed(await (surface === 'state' ? sessionState() : bridge.view()));
    assert.equal(f.reads, 1);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(next.calls, []);
  });
}

test('matching but malformed placement cannot authorize a listing or control', async t => {
  const f = register(t, 'pause', { placement: '0642.2' });
  f.rows = [{ ...row, taskId: '0642.2' }];
  closed(await sessionState());
  closed(await bridge.view());
  await denyBoth(f, request('pause'));
});

test('display alias does not relax proof equality', async t => {
  const f = register(t, 'pause');
  f.adapter.proof.task = '#642.2';
  closed(await sessionState());
  await denyBoth(f, request('pause'));
});

test('malformed delegate and create bodies stay client errors', async t => {
  const f = register(t, 'delegate');
  for (const body of [
    { action: 'delegate', taskId: task },
    { action: 'delegate', sessionId: row.id },
    { ...request('delegate'), taskId: '##642.2' },
    { action: 'create', taskId: task, role: row.role },
    { action: 'create', taskId: task, cli: row.cli },
    { ...request('create'), taskId: '##642.2' },
  ]) await denyBoth(f, body, 400);
});

test('bridge suppresses provider failure details', async t => {
  const f = register(t, 'pause');
  f.adapter.perform = async () => { throw new Error('PRIVATE_DETAIL'); };
  await refused(request('pause'), 502);
});

test('legacy state and bare answer remain readable', () => {
  const host = { id: row.host, name: 'iTerm2', state: 'ready' };
  const state = __internals.normalizeState({ sessions: [row], hosts: [host] });
  assert.equal(state.capabilities.sessions, true);
  assert.deepEqual(state.sessions, [row]);
  assert.deepEqual(state.hosts, [{ ...host, capabilities: [] }]);
  const answer = { ok: true, session: row };
  assert.deepEqual(__internals.unwrapAnswer(answer), { status: 200, body: answer });
});

test('registration without a separate grant cannot opt in', async t => {
  const f = register(t, 'create');
  unbindSessionAdapter();
  bindSessionAdapter({ adapter: f.adapter, evidence: f.options.evidence });
  closed(await sessionState());
  closed(await bridge.view());
  await denyBoth(f, request('create'));
  assert.equal(f.reads, 0);
});

test('registered task 642.2 refuses create for a different queue number', async t => {
  const f = register(t, 'create');
  f.rows = [];
  await denyBoth(f, { ...request('create'), taskId: '#8005' });
});
