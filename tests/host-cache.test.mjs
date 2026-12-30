import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { collectEvidence } from '../modules/terminals/evidence.mjs';
import { sessionState } from '../apps/server/sessions.mjs';

const token = 'agent-sessions';
const row = { id: 'worker-1', role: 'tester', cli: 'codex', taskId: '1366',
  state: 'running', host: 'iterm2', log: [] };
const records = ['task', 'note'].map(kind => ({
  kind, id: kind + '-1', source: 'current', revision: 2, body: { title: kind + ' saved' },
}));
const data = {
  schemaVersion: 1, slots: 2, storeId: 'local', records, conflicts: [], devices: [],
  sessions: [row], capabilities: { sessions: true },
  // An earlier revision appended this token even when the adapter declared only pane-control.
  hosts: [{ id: 'iterm2', name: 'iTerm2', state: 'confirmed',
    capabilities: ['foreground-tty', 'pane-control', token] }],
};
const queue = records.map(({ kind, id }, i) => ({
  kind, id, changeId: 'edit-' + i, storeId: 'local', source: 'current', base: 2,
  seq: i + 1, slot: null, at: 10, fields: ['title'], title: kind, body: { title: kind + ' edit' },
  fatal: 'manual retry', inflight: false,
}));
const items = [{ at: 9, label: 'before edit', body: { title: 'original' } }];
const plain = value => JSON.parse(JSON.stringify(value));

async function listing(explicit, rows) {
  const tty = { isTTY: true };
  const env = {
    TERM: 'xterm-256color', TERM_PROGRAM: 'iTerm.app', ITERM_SESSION_ID: 'w0t0p0:2A1F',
    AIGENTRY_TARGET_CWD: '/workspace/core', AIGENTRY_TASK_ID: '1366',
    AIGENTRY_WORKER_SESSION_ID: 'cache-test', AIGENTRY_WORKER_ATTEMPT: 'attempt-1',
    AIGENTRY_SESSION_ATTENDED: '1',
  };
  const authority = 'synthetic-grant';
  const result = await sessionState({
    authority,
    evidence: collectEvidence({ env, cwd: '/workspace/core', platform: 'darwin', stdin: tty, stdout: tty }),
    adapter: {
      hostId: 'iterm2', hostName: 'iTerm2', capabilities: explicit ? ['pane-control', token] : ['pane-control'],
      proof: { workspace: '/workspace/core', task: '1366', sid: 'cache-test', attempt: 'attempt-1',
        foreground: true, authority: { id: authority }, scope: ['stop'] },
      listSessions: async () => rows,
      perform: async () => { throw new Error('unexpected action'); },
    },
  });
  assert.equal(result.capabilities.sessions, true, result.code);
  assert.deepEqual(result.sessions, rows);
  assert.equal(result.hosts[0].capabilities.includes(token), explicit);
  return result;
}

const html = readFileSync(new URL('../apps/web/index.html', import.meta.url), 'utf8');
const start = html.indexOf('(() => {', html.indexOf('<script>'));
const end = html.indexOf('boot().catch(', start);
assert.ok(start >= 0 && end > start);
const source = html.slice(start, end) +
  "state.view = 'host'; return { state, boot, refreshSessions, pGet }; })()";

function element() {
  return {
    children: [], appendChild(child) { this.children.push(child); },
    replaceChildren(...children) { this.children = children; },
    querySelectorAll: () => [], setAttribute() {}, addEventListener() {},
    get textContent() { return this.children.map(child => child.textContent).join(' '); },
  };
}

// Only browser boundaries are synthetic. A new VM can reopen the same serialized store.
function page(storage = new Map(), online = false) {
  const root = element();
  const listeners = {};
  const requests = [];
  const frames = [];
  const transport = { reply: null };
  const app = runInNewContext(source, {
    navigator: { onLine: online }, location: { hostname: 'offline.invalid' },
    window: { addEventListener(name, callback) { listeners[name] = callback; } },
    document: {
      getElementById: id => id === 'root' ? root : id === 'live' ? {} : element(),
      createTextNode: textContent => ({ textContent }), createElement: element,
      createElementNS: element, addEventListener() {},
    },
    setTimeout() {},
    localStorage: {
      get length() { return storage.size; }, key: i => [...storage.keys()][i],
      getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    async fetch(path, options) {
      requests.push([options.method, path]);
      frames.push(root.textContent);
      if (!transport.reply || options.method !== 'GET') throw new Error('offline');
      return { ok: true, json: async () => plain(transport.reply) };
    },
  });
  return { ...app, storage, root, transport, requests, frames, listeners };
}

async function upgrade(online = false, edits = queue) {
  const app = page(new Map(), online);
  // Seed the old wire format independently of any new cache writer.
  const seed = (key, value) => app.storage.set('aigentry.web.' + key, JSON.stringify(value));
  seed('cache.lastStore', { storeId: 'local' });
  seed('cache.state:local', { at: 123, data });
  for (const op of edits) seed('queue.' + op.changeId, op);
  seed('preserved.local|note|note-1', { storeId: 'local', kind: 'note', id: 'note-1', items });
  seed('settings', { theme: 'dark' });
  await app.boot();
  assert.deepEqual(app.requests, [['GET', '/api/state']]);
  assert.equal(app.state.online, false);
  assert.ok(app.state.loadError);
  return app;
}

async function intact(app, edits = queue) {
  const { state, pGet } = app;
  assert.equal(state.storeId, 'local');
  assert.deepEqual(plain(state.records), records);
  assert.deepEqual(plain(state.queue), edits);
  assert.deepEqual(plain(state.preserved), { 'note:note-1': items });
  for (const op of edits) assert.deepEqual(plain(await pGet('queue', op.changeId)), op);
  assert.deepEqual(plain((await pGet('preserved', 'local|note|note-1')).items), items);
  assert.deepEqual(plain((await pGet('cache', 'state:local')).data.records), records);
  assert.equal(app.storage.get('aigentry.web.settings'), '{"theme":"dark"}');
  assert.equal(state.hostId, 'iterm2');
  assert.match(app.root.textContent, /iTerm2/);
}

function support(app, expected, text = app.root.textContent) {
  const observed = {
    model: app.state.hosts.some(host => host.capabilities.includes(token)),
    display: text.includes(token),
  };
  assert.deepEqual(observed, { model: expected, display: expected }, 'agent-sessions support');
}

test('offline startup preserves ordinary unsent edits and snapshots', async () => {
  const pending = queue.map(op => ({ ...op, fatal: '' }));
  await intact(await upgrade(false, pending), pending);
});

for (const online of [false, true]) {
  test('negative: legacy cache on ' + (online ? 'failed online startup' : 'offline startup'), async () => {
    const app = await upgrade(online);
    await intact(app);
    assert.equal(app.state.lastSync, 123);
    assert.match(app.frames[0], /iTerm2/);
    support(app, false, app.frames[0] + app.root.textContent);
  });
}

test('negative: failed session refresh leaves cached support unverified', async () => {
  const app = await upgrade();
  await app.refreshSessions();
  assert.deepEqual(app.requests.at(-1), ['GET', '/api/session-state']);
  await intact(app);
  support(app, false);
});

test('negative: session-only reconnect followed by offline restart cannot revive the old token', async () => {
  const app = await upgrade();
  app.transport.reply = await listing(false, [row]);
  await app.refreshSessions();
  assert.equal(app.state.online, true);
  assert.equal(app.state.capabilities.sessions, true);
  support(app, false);
  const reopened = page(app.storage);
  await reopened.boot();
  await intact(reopened);
  support(reopened, false);
});

for (const explicit of [false, true]) {
  for (const rows of [[], [row]]) {
    test('reconnect with explicit=' + explicit + ' and ' + rows.length + ' rows', async () => {
      const app = await upgrade();
      const fresh = await listing(explicit, rows);
      app.transport.reply = { ...data, ...fresh };
      app.listeners.online();
      await nextTurn();
      assert.deepEqual(app.requests, [['GET', '/api/state'], ['GET', '/api/state']]);
      assert.equal(app.state.online, true);
      assert.equal(app.state.loadError, null);
      assert.equal(app.state.capabilities.sessions, true);
      assert.deepEqual(plain(app.state.sessions), rows);
      assert.match(app.root.textContent, /pane-control/);
      await intact(app);
      support(app, explicit);

      app.transport.reply = await listing(!explicit, rows);
      await app.refreshSessions();
      assert.deepEqual(app.requests.at(-1), ['GET', '/api/session-state']);
      assert.equal(app.state.capabilities.sessions, true);
      assert.deepEqual(plain(app.state.sessions), rows);
      await intact(app);
      support(app, !explicit);
    });
  }
}
