import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { collectEvidence } from '../modules/terminals/evidence.mjs';
import { sessionAction, sessionState } from '../apps/server/sessions.mjs';

const row = { id: 'worker-1', role: 'tester', cli: 'codex', taskId: '1370',
  state: 'running', host: 'iterm2', log: [] };

function binding(capabilities, rows, markers = {}) {
  const env = {
    TERM: 'xterm-256color', TERM_PROGRAM: 'iTerm.app', ITERM_SESSION_ID: 'w0t0p0:2A1F',
    AIGENTRY_TARGET_CWD: '/workspace/core', AIGENTRY_TASK_ID: '1370',
    AIGENTRY_WORKER_SESSION_ID: 'placement-test', AIGENTRY_WORKER_ATTEMPT: 'attempt-1',
    AIGENTRY_SESSION_ATTENDED: '1', ...markers,
  };
  const tty = { isTTY: true };
  const authority = 'synthetic-grant';
  const calls = [];
  const options = {
    authority,
    evidence: collectEvidence({ env, cwd: '/workspace/core', platform: 'darwin', stdin: tty, stdout: tty }),
    adapter: {
      hostId: 'iterm2', hostName: 'iTerm2', capabilities,
      proof: { workspace: '/workspace/core', task: '1370', sid: 'placement-test',
        attempt: 'attempt-1', foreground: true, authority: { id: authority }, scope: ['stop'] },
      listSessions: async () => { calls.push('list'); return rows; },
      perform: async () => { calls.push('stop'); return { ...row, state: 'stopped' }; },
    },
  };
  return { options, calls };
}

for (const capabilities of [[], ['pane-control'], ['pane-control', 'agent-sessions']]) {
  for (const rows of [[], [row]]) {
    test('host capabilities ' + JSON.stringify(capabilities) + ' with ' + rows.length + ' listed sessions', async () => {
      const { options, calls } = binding(capabilities, rows);
      const state = await sessionState(options);
      assert.deepEqual(calls, ['list']);
      assert.equal(state.capabilities.sessions, true);
      assert.deepEqual(state.sessions, rows);
      const [host] = state.hosts;
      assert.equal(host.id, 'iterm2');
      assert.equal(host.state, 'confirmed');
      assert.ok(host.capabilities.includes('foreground-tty'));
      for (const name of ['pane-control', 'agent-sessions']) {
        assert.equal(host.capabilities.includes(name), capabilities.includes(name), name);
      }
    });
  }
}

for (const [code, markers] of [
  ['host-unverified', { PASEO_SESSION: 'p1' }],
  ['attempt-mismatch', { AIGENTRY_WORKER_ATTEMPT: 'attempt-2' }],
  ['workspace-mismatch', { AIGENTRY_TARGET_CWD: '/workspace/other' }],
]) {
  test(code + ' with declared support denies listing and control', async () => {
    const { options, calls } = binding(['agent-sessions'], [row], markers);
    const state = await sessionState(options);
    assert.equal(state.code, code);
    assert.equal(state.capabilities.sessions, false);
    assert.deepEqual(state.sessions, []);
    assert.ok(state.hosts.every(host => !host.capabilities.includes('agent-sessions')));
    const result = await sessionAction({ action: 'stop', sessionId: row.id }, options);
    assert.equal(result.status, 503);
    assert.equal(result.body.code, code);
    assert.deepEqual(calls, []);
  });
}

test('a mismatched row withdraws the whole list and declared support', async () => {
  const { options } = binding(['agent-sessions'], [row, { ...row, id: 'other', host: 'tmux' }]);
  const state = await sessionState(options);
  assert.equal(state.code, 'adapter-response');
  assert.equal(state.capabilities.sessions, false);
  assert.deepEqual(state.sessions, []);
  assert.ok(!state.hosts[0].capabilities.includes('agent-sessions'));
});

// Run the actual normalizers and renderer up to the keyboard/startup code.
// Only the DOM sink is synthetic. No browser, storage or transport is started.
function hostsPage() {
  const html = readFileSync(new URL('../apps/web/index.html', import.meta.url), 'utf8');
  const start = html.indexOf('(() => {', html.indexOf('<script>'));
  const end = html.indexOf("document.addEventListener('keydown'", start);
  assert.ok(start >= 0 && end > start, 'inline application boundaries');
  const element = tag => ({
    tag, children: [], attrs: {},
    appendChild(child) { this.children.push(child); },
    setAttribute(key, value) { this.attrs[key] = value; },
    addEventListener() {},
    get textContent() { return this.children.map(child => child.textContent).join(' '); },
  });
  const document = {
    getElementById: () => null, createTextNode: textContent => ({ textContent }),
    createElement: element, createElementNS: (_, tag) => element(tag),
  };
  const app = runInNewContext(html.slice(start, end) +
    'return { state, normSession, normHost, hostsView }; })()', { document });
  app.state.hosts = [
    { id: 'iterm2', name: 'iTerm2', state: 'confirmed', capabilities: ['agent-sessions'] },
    { id: 'tmux', name: 'tmux', state: 'confirmed', capabilities: [] },
  ].map(app.normHost);
  app.state.capabilities.sessions = true;
  return (hostId, host) => {
    app.state.hostId = hostId;
    app.state.sessions = [app.normSession({ ...row, host })];
    return app.hostsView();
  };
}

function nodes(root, tag) {
  return [ ...(root.tag === tag ? [root] : []),
    ...(root.children ?? []).flatMap(child => nodes(child, tag)) ];
}

for (const hostId of ['iterm2', 'tmux']) {
  for (const host of ['iterm2', '']) {
    test('unmeasured placement stays unverified for ' + (host || 'unknown host') + ' with default ' + hostId, () => {
      const page = hostsPage()(hostId, host);
      assert.match(page.textContent, /호스트/);
      assert.match(page.textContent, /worker-1/);
      const labels = nodes(page, 'svg').map(svg => svg.attrs['aria-label']).join(' ');
      assert.doesNotMatch(page.textContent + ' ' + labels,
        /보이는 전경 패널만|오케스트레이터와 같은 작업공간|숨김·백그라운드 세션 없음|(?:전경|작업공간)\s*(?:위치\s*)?(?:확인됨|검증됨)/);
    });
  }

  test('an unassigned session cannot inherit placement from ' + hostId, () => {
    const page = hostsPage()(hostId, '');
    const item = nodes(page, 'li').find(li => li.textContent.includes(row.id));
    assert.ok(item, 'keep the active session visible');
    assert.doesNotMatch(item.textContent, /iTerm2|tmux|기본값 따름/);
    for (const svg of nodes(page, 'svg')) assert.doesNotMatch(svg.textContent, /worker-1/);
    for (const label of nodes(page, 'label')) {
      if (/iTerm2|tmux/.test(label.textContent)) assert.doesNotMatch(label.textContent, /세션\s*1개/);
    }
  });
}
