import test from 'node:test';
import assert from 'node:assert/strict';
import { collectEvidence } from '../modules/terminals/evidence.mjs';
import { bindSessionAdapter, unbindSessionAdapter } from '../apps/server/sessions.mjs';
import { loadSessionBridge } from '../apps/server/session-bridge.mjs';

const bridge = await loadSessionBridge();
const request = { action: 'pause', sessionId: 'worker' };

function fixture({ task = '1370', attempt = 'one', host = 'iterm2' } = {}) {
  const evidence = structuredClone(collectEvidence({
    platform: 'darwin', cwd: '/unit', stdin: { isTTY: true }, stdout: { isTTY: true },
    env: {
      TERM: 'xterm', AIGENTRY_WORKSPACE: '/unit', AIGENTRY_SESSION_ATTENDED: '1',
      AIGENTRY_TASK_ID: task, AIGENTRY_WORKER_SESSION_ID: 'caller', AIGENTRY_WORKER_ATTEMPT: attempt,
      ...(host === 'tmux' ? { TMUX: '/unit/socket,1,2', TMUX_PANE: '%1' }
        : { TERM_PROGRAM: 'iTerm.app', ITERM_SESSION_ID: 'unit' }),
    },
  }));
  const row = { id: 'worker', host, taskId: task, role: 'tester', cli: 'codex', state: 'running', log: [] };
  const calls = [];
  const adapter = {
    hostId: host, hostName: host, capabilities: [],
    proof: { task, attempt, workspace: '/unit', sid: 'caller', authority: { id: 'unit' },
      foreground: true, scope: ['pause'] },
    async listSessions() { return [structuredClone(row)]; },
    async perform(fields) {
      calls.push({ ...fields });
      return structuredClone(row);
    },
  };
  return { adapter, evidence, authority: 'unit', calls };
}

function bind(binding) {
  assert.equal(bindSessionAdapter(binding).capability.sessions, true);
}

async function pauseAcross(binding, change) {
  bind(binding);
  // hosts() spreads the capabilities array in sessionState's final synchronous
  // return expression, after the last ownership check. The first microtask runs
  // after state resolves and queues the change behind view() but ahead of act().
  const capabilities = binding.adapter.capabilities;
  let transitions = 0;
  let failure;
  capabilities[Symbol.iterator] = function () {
    delete capabilities[Symbol.iterator];
    queueMicrotask(() => queueMicrotask(() => {
      transitions++;
      try { change(); } catch (error) { failure = error; }
    }));
    return this.values();
  };
  try {
    return await bridge.act({ ...request });
  } finally {
    if (failure) throw failure;
    assert.equal(transitions, 1, 'must cross the completed state boundary exactly once');
  }
}

for (const variant of [{}, { task: '1371' }, { attempt: 'two' }, { host: 'tmux' }]) {
  test(`unchanged grant forwards ID-only pause ${JSON.stringify(variant)}`, async t => {
    t.after(unbindSessionAdapter);
    const original = fixture(variant);
    const { host, result } = await pauseAcross(original, () => {});
    assert.equal(host, variant.host ?? 'iterm2');
    assert.deepEqual(original.calls, [{ ...request, host, taskId: null, role: null, cli: null }]);
    assert.equal(result.ok, true);
    assert.equal(result.session.id, request.sessionId);
    assert.equal(result.session.host, host);
    assert.equal(result.receipt.sessionId, request.sessionId);
    assert.equal(result.receipt.host, host);
    assert.equal(result.receipt.task, variant.task ?? '1370');
    assert.equal(result.receipt.attempt, variant.attempt ?? 'one');
  });
}

const changes = [
  ['same ID, different task', { task: '1371' }],
  ['same ID, different attempt', { attempt: 'two' }],
  ['same ID, different host', { host: 'tmux' }],
  ['same binding registered again', {}, original => bind(original)],
  ['in-place attempt change', {}, original => {
    original.evidence.placement.attempt = original.adapter.proof.attempt = 'two';
  }],
  ['stopped grant', {}, original => { original.adapter.proof.authority.stopped = true; }],
];

for (const [name, variant, mutate] of changes) {
  test(`bridge refuses pause after state resolves: ${name}`, async t => {
    t.after(unbindSessionAdapter);
    const original = fixture();
    const replacement = fixture(variant);
    const operation = pauseAcross(original, () => mutate ? mutate(original) : bind(replacement));
    try {
      await assert.rejects(operation, { status: 503 });
    } finally {
      const before = original.calls.length;
      const after = replacement.calls.length;
      t.diagnostic(`${name}: forbidden dispatches=${before + after} original=${before} replacement=${after}`);
      assert.deepEqual([before, after], [0, 0]);
    }
  });
}
