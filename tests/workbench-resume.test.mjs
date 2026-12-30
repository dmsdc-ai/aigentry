import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createHash } from 'node:crypto';
import { setImmediate as turn } from 'node:timers/promises';

const html = readFileSync(new URL('../apps/web/index.html', import.meta.url), 'utf8');
const start = html.indexOf('(() => {', html.indexOf('<script>'));
const end = html.indexOf('boot().catch(', start);
assert.ok(start >= 0 && end > start);
const client = html.slice(start, end) + 'return { boot, state, refreshState, submitChange }; })()';

function nodes(root) {
  return [root, ...(root.children || []).flatMap(nodes)];
}
class Element extends EventTarget {
  constructor(tag) {
    super();
    this.tag = tag;
    this.attrs = {};
    this.children = [];
  }
  setAttribute(key, value) { this.attrs[key] = value; }
  appendChild(child) { this.children.push(child); }
  replaceChildren(...children) { this.children = children; }
  remove() {}
  querySelectorAll() { return []; } // Skip focus and scroll restoration as in host-cache.
  get textContent() { return this.children.map(child => child.textContent).join(''); }
  set textContent(textContent) { this.replaceChildren({ textContent }); }
}

const edits = [
  { kind: 'task', id: 'item-one',
    body: { title: 'Pack', project: 'demo', status: 'todo', priority: 'mid', note: '' } },
  { kind: 'note', id: 'item-two',
    body: { title: 'Route', project: 'demo', body: 'Bring maps', tags: '' } },
];
const copy = value => JSON.parse(JSON.stringify(value));

async function queuedPage() {
  const storage = new Map();
  const queue = () => [...storage].filter(([key]) => key.startsWith('aigentry.web.queue.'))
    .map(([, value]) => JSON.parse(value));
  const root = new Element('div');
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), {
    hidden: false, visibilityState: 'visible',
    getElementById: key => key === 'root' ? root : new Element('div'),
    createElement: tag => new Element(tag), createElementNS: (_, tag) => new Element(tag),
    createTextNode: textContent => ({ textContent }),
  });
  const service = { store: 'local', hold: null };
  const requests = [];
  const commits = [];
  const timers = new Map();
  let sequence = 0;
  let timer = 0;
  const api = runInNewContext(client, {
    window, document, navigator: Object.freeze({ onLine: true }), location: { hostname: 'localhost' },
    crypto: { randomUUID: () => '00000000-0000-4000-8000-' + String(++sequence).padStart(12, '0') },
    setTimeout(fn, delay = 0) { timers.set(++timer, { fn, delay }); return timer; },
    clearTimeout(id) { timers.delete(id); },
    localStorage: {
      get length() { return storage.size; }, key: i => [...storage.keys()][i],
      getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    async fetch(path, { method, body }) {
      const storeId = service.store;
      const payload = body && JSON.parse(body);
      requests.push({ method, path, storeId, payload });
      if (!storeId) throw new Error('local service unavailable');
      if (method === 'GET' && path === '/api/state') {
        const records = commits.filter(c => c.storeId === storeId).map(c => c.record);
        if (service.hold) await service.hold;
        return { ok: true, json: async () => ({ schemaVersion: 1, slots: records.length, storeId,
          records: copy(records), conflicts: [], hosts: [], sessions: [], devices: [],
          capabilities: { sessions: false } }) };
      }
      if (method !== 'POST' || path !== '/api/change') throw new Error('unexpected request');
      const { changeId, source, kind, id, base } = payload;
      const digest = createHash('sha256')
        .update(JSON.stringify(payload.body, Object.keys(payload.body).sort())).digest('hex');
      const receipt = { changeId, source, kind, id, base, status: 'applied', revision: 1,
        head: 0, slot: commits.length + 1, digest, durable: true, duplicate: false };
      // Preserve even duplicate submissions so they fail the exact sequence check.
      commits.push({ storeId, receipt, record: { source, kind, id, revision: 1, body: payload.body } });
      return { ok: true, json: async () => copy({ conflict: false, receipt }) };
    },
  });
  const { state } = api;
  // Drain VM promise chains and scheduled callbacks without a wall-clock sleep.
  async function settle() {
    for (let i = 0; i < 32; i++) {
      await turn();
      if (!timers.size) return;
      const [id, job] = [...timers].sort((a, b) => a[1].delay - b[1].delay)[0];
      timers.delete(id);
      job.fn();
    }
    assert.fail('workbench timers did not settle');
  }
  function control(fid) {
    const el = nodes(root).find(n => n.attrs?.['data-fid'] === fid);
    assert.ok(el && !el.disabled, fid);
    return el;
  }
  const click = fid => control(fid).dispatchEvent(new Event('click'));
  function resume() {
    for (const hidden of [true, false]) {
      document.hidden = hidden;
      document.visibilityState = hidden ? 'hidden' : 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
    }
    window.dispatchEvent(new Event('pageshow'));
    window.dispatchEvent(new Event('focus'));
  }
  await api.boot();
  assert.equal(state.loaded, true);
  assert.equal(state.online, true);
  assert.equal(state.storeId, 'local');
  service.store = null;
  await api.refreshState();
  assert.equal(state.online, false);
  assert.ok(state.loadError);
  // Use the actual enqueue path with editor-canonical's exact base-zero bodies.
  for (const { kind, id, body } of edits) {
    const result = await api.submitChange(kind, id, copy(body),
      { base: 0, title: body.title, fields: Object.keys(body) });
    assert.equal(result.queued, true);
  }
  await settle();
  assert.deepEqual(requests.map(r => [r.method, r.path, r.storeId]),
    [['GET', '/api/state', 'local'], ['GET', '/api/state', null]]);
  requests.length = 0;
  const original = queue();
  assert.equal(original.length, 2);
  const ids = original.map(op => op.changeId);
  assert.ok(ids.every(id => typeof id === 'string' && id.length > 0));
  assert.equal(new Set(ids).size, 2);
  const expected = edits.map((edit, i) => ({ ...edit, source: 'current', base: 0, changeId: ids[i] }));
  for (const [i, op] of original.entries()) {
    assert.equal(op.storeId, 'local');
    for (const [key, value] of Object.entries(expected[i])) assert.deepEqual(op[key], value);
  }
  function pending() {
    assert.deepEqual(copy(state.queue), original);
    assert.deepEqual(queue(), original);
    assert.deepEqual(requests.filter(r => r.method !== 'GET'), []);
    assert.deepEqual(commits, []);
  }
  pending();
  function unacknowledged() {
    const queued = [...queue(), ...state.queue];
    return ids.filter(id => queued.some(op => op.changeId === id) ||
      !commits.some(c => c.storeId === 'local' && c.receipt.durable && c.receipt.changeId === id)).length;
  }
  function savedOnce() {
    assert.equal(state.refreshing, false);
    assert.equal(state.loadError, null);
    assert.equal(state.storeId, 'local');
    assert.equal(requests[0]?.method, 'GET');
    assert.ok(requests.every(r => r.storeId === 'local' &&
      (r.method === 'GET' ? r.path === '/api/state' : r.method === 'POST' && r.path === '/api/change')));
    assert.deepEqual(requests.filter(r => r.method === 'POST').map(r => r.payload), expected);
    assert.deepEqual(commits.map(c => c.receipt.changeId), ids);
    assert.deepEqual(queue(), []);
    assert.equal(state.queue.length, 0);
    assert.deepEqual(copy(state.records), edits.map(({ kind, id, body }) =>
      ({ kind, id, body, source: 'current', revision: 1 })));
    assert.equal(unacknowledged(), 0);
  }
  return { api, service, requests, resume, settle, pending, savedOnce, unacknowledged, click, control };
}

test('visible return acknowledges both original changes once while the browser stays online', async t => {
  const page = await queuedPage();
  page.service.store = 'local';
  page.resume();
  await page.settle();
  const missing = page.unacknowledged();
  t.diagnostic('resume unacknowledged original change IDs ' + missing + '/2');
  if (missing) {
    if (missing === 2) page.pending();
    page.click('nav:sync');
    page.click('conn');
    await page.settle();
    page.savedOnce();
    t.diagnostic('manual Sync now confirmed both original changes');
  }
  assert.equal(missing, 0, 'automatic recovery before manual sync');
  page.savedOnce();
  page.resume();
  await page.settle();
  page.savedOnce();
});

for (const store of [null, 'second']) {
  test('resume preserves both saves and unsaved draft on ' + (store ? 'store switch' : 'GET failure'), async () => {
    const page = await queuedPage();
    page.click('nav:know');
    page.click('new:note');
    const draft = { id: 'unfinished', title: 'Day two', body: 'Check the weather' };
    for (const [name, value] of Object.entries(draft)) {
      const input = page.control('f-' + name);
      input.value = value;
      input.dispatchEvent(new Event('input'));
    }
    page.service.store = store;
    page.resume();
    await page.settle();
    page.pending();
    assert.ok(page.requests.length > 0);
    assert.ok(page.requests.every(r => r.path === '/api/state' && r.storeId === store));
    const { state } = page.api;
    assert.equal(state.refreshing, false);
    assert.equal(state.creating.storeId, 'local');
    for (const [name, value] of Object.entries(draft)) assert.equal(page.control('f-' + name).value, value);
    if (store) assert.equal(state.storeId, store);
    else assert.ok(state.loadError);
  });
}

test('overlapping resumes share a GET and its late result cannot override a newer store', async () => {
  const page = await queuedPage();
  let release;
  page.service.store = 'local';
  page.service.hold = new Promise(resolve => { release = resolve; });
  page.resume();
  await page.settle();
  page.resume();
  await page.settle();
  assert.equal(page.requests.length, 1);
  assert.equal(page.requests[0].path, '/api/state');
  page.pending();
  page.service.hold = null;
  page.service.store = 'second';
  await page.api.refreshState();
  assert.equal(page.api.state.storeId, 'second');
  release();
  await page.settle();
  assert.equal(page.api.state.storeId, 'second');
  page.pending();
});
