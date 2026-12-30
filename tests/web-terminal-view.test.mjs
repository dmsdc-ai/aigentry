import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { HOSTS } from '../modules/terminals/hosts.mjs';

const html = readFileSync(new URL('../apps/web/index.html', import.meta.url), 'utf8');
const start = html.indexOf('(() => {', html.indexOf('<script>'));
const end = html.indexOf('boot().catch(', start);
assert.ok(start >= 0 && end > start);
const source = html.slice(start, end) +
  'return { state, goView, refreshSessions, setOnline, render }; })()';
const paseo = { family: 'paseo', confidence: 'unconfirmed', origin: 'server', foreground: true };
const iterm = { ...paseo, family: 'iterm2', confidence: 'documented', foreground: false };
const hosts = [{ id: 'tmux', name: '기본 장치', state: 'confirmed', capabilities: [] }];

function element() {
  return {
    children: [], appendChild(child) { this.children.push(child); },
    replaceChildren(...children) { this.children = children; },
    querySelectorAll: () => [], setAttribute() {}, addEventListener() {},
    get textContent() { return this.children.map(child => child.textContent).join(' '); },
  };
}

function page(reply, rows = hosts) {
  const root = element();
  const calls = [];
  const app = runInNewContext(source, {
    document: {
      getElementById: id => id === 'root' ? root : id === 'live' ? {} : element(),
      createTextNode: textContent => ({ textContent }), createElement: element,
      createElementNS: element, addEventListener() {},
    },
    setTimeout() {}, clearTimeout() {}, AbortController,
    async fetch(path, options) {
      calls.push({ path, ...options });
      if (path === '/api/session-state') return { ok: true, json: async () => ({ hosts: rows }) };
      if (path === '/api/terminal') return { ok: true, json: reply };
      throw new Error('unexpected request');
    },
  });
  app.goView('host');
  return { ...app, root, calls };
}

test('server TTY evidence leaves host selection and session rights alone', async () => {
  const app = page(() => paseo);
  await nextTurn();
  const request = app.calls.find(call => call.path === '/api/terminal');
  assert.equal(request.method, 'GET');
  assert.equal(request.credentials, 'omit');
  assert.equal(request.cache, 'no-store');
  assert.equal(request.mode, 'same-origin');
  assert.equal(request.redirect, 'error');
  assert.match(app.root.textContent, /서버 터미널.*Paseo.*추정.*미확인.*전경 TTY 조건 충족.*작업자 배치 미확인/);
  assert.equal(app.state.hostId, 'tmux');
  assert.equal(app.state.capabilities.sessions, false);
  assert.doesNotMatch(JSON.stringify(app.state), /Paseo|paseo|unconfirmed/);
});

test('all registered families and unknown render without a bound host', async () => {
  let data;
  const app = page(() => iterm, []);
  await nextTurn();
  assert.match(app.root.textContent, /iTerm2.*문서화된 표시.*TTY 조건 미충족.*호스트 정보 없음/);
  const empty = page(() => data, []);
  for (const { id, confidence } of [...HOSTS, { id: 'unknown', confidence: 'absent' }]) {
    data = { ...paseo, family: id, confidence };
    await empty.refreshSessions();
    await nextTurn();
    assert.match(empty.root.textContent, /서버 터미널.*서버 전경 TTY 조건 충족/, id);
    assert.equal(empty.state.hostId, '');
  }
  assert.match(empty.root.textContent, /알 수 없음.*식별 근거 없음/);
});

test('invalid, mismatched and failed observations stay private and local to Hosts', async () => {
  let data = paseo;
  const app = page(() => {
    if (data instanceof Error) throw data;
    return data;
  });
  await nextTurn();
  for (data of [null, [], { ...paseo, origin: 'cli' }, { ...paseo, foreground: 'true' },
    { ...paseo, confidence: 'documented' }, { ...iterm, family: 'unknown' },
    { ...paseo, family: 'private-value' }, { ...paseo, extra: 'private-value' },
    new Error('private-value')]) {
    await app.refreshSessions();
    await nextTurn();
    assert.match(app.root.textContent, /서버 터미널.*확인 불가.*기본 장치/);
    assert.doesNotMatch(app.root.textContent, /Paseo|private-value|TTY 조건/);
    assert.equal(app.state.online, true);
    assert.equal(app.state.loadError, null);
  }
});

test('slow replies cannot delay hosts, supersede a refresh or survive disconnect', async () => {
  let resolve;
  const slow = () => new Promise(done => { resolve = done; });
  let reply = slow;
  const app = page(() => reply());
  await nextTurn();
  assert.match(app.root.textContent, /확인 불가.*기본 장치/);
  reply = () => iterm;
  await app.refreshSessions();
  resolve(paseo);
  await nextTurn();
  assert.match(app.root.textContent, /iTerm2/);
  assert.doesNotMatch(app.root.textContent, /Paseo/);
  reply = slow;
  await app.refreshSessions();
  app.setOnline(false);
  app.render();
  resolve(paseo);
  await nextTurn();
  assert.match(app.root.textContent, /서버 터미널.*확인 불가/);
  assert.doesNotMatch(app.root.textContent, /iTerm2|Paseo/);
  app.setOnline(true);
  app.goView('sess');
  await nextTurn();
  assert.doesNotMatch(app.root.textContent, /서버 터미널/);
  assert.equal(app.calls.filter(call => call.path === '/api/terminal').length, 3);
});
