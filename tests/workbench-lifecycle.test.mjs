import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';

const html = readFileSync(new URL('../apps/web/index.html', import.meta.url), 'utf8');
const start = html.indexOf('(() => {', html.indexOf('<script>'));
const end = html.indexOf('boot().catch(', start);
if (start < 0 || end <= start) throw new Error("Cannot load inline workbench");
const client = html.slice(start, end) + 'return { boot, state, submitChange }; })()';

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

const body = { title: 'Pack', project: 'demo', status: 'todo', priority: 'mid', note: '' };
const record = { source: 'current', kind: 'task', id: 'packed', revision: 1, body };
const get = ['GET', '/api/state'];
const copy = value => JSON.parse(JSON.stringify(value));

async function page() {
  const storage = new Map();
  const queued = () => [...storage].filter(([key]) => key.startsWith('aigentry.web.queue.'));
  const service = { records: [record], gate: null };
  const requests = [];
  const writes = [];
  const root = new Element('div');
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), {
    hidden: false, visibilityState: 'visible',
    getElementById: key => key === 'root' ? root : new Element('div'),
    createElement: tag => new Element(tag), createElementNS: (_, tag) => new Element(tag),
    createTextNode: textContent => ({ textContent }),
  });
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
      requests.push([method, path]);
      if (method === 'POST') writes.push(JSON.parse(body));
      // Observe dispatch without fabricating acknowledgements or committing data.
      if (method !== 'GET' || path !== '/api/state') throw new TypeError('connection lost');
      if (service.gate) await service.gate;
      return { ok: true, json: async () => copy({
        schemaVersion: 1, slots: service.records.length, storeId: 'local',
        records: service.records, conflicts: [], hosts: [], sessions: [], devices: [],
        capabilities: { sessions: false },
      }) };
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

  const fire = type => window.dispatchEvent(new Event(type));
  function hide(hidden) {
    document.hidden = hidden;
    document.visibilityState = hidden ? 'hidden' : 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
  }
  function hold() {
    let release;
    service.gate = new Promise(resolve => { release = resolve; });
    return release;
  }
  await api.boot();
  await settle();
  assert.deepEqual(requests, [get]);
  assert.deepEqual(copy(state.records), [record]);
  assert.equal(state.queue.length, 0);
  requests.length = 0;

  async function enqueue(options = {}) {
    fire('offline');
    const result = await api.submitChange('task', 'next', copy(body),
      { base: 0, title: body.title, fields: Object.keys(body), ...options });
    await settle();
    assert.equal(result.queued, true);
    assert.deepEqual(requests, []);
    assert.equal(queued().length, 1);
    const [[key, raw]] = queued();
    const op = JSON.parse(raw);
    assert.deepEqual(copy(state.queue), [op]);
    assert.ok(op.changeId);
    assert.equal(op.storeId, 'local');
    function retained(saved = op) {
      assert.deepEqual(copy(state.queue), [op]);
      assert.deepEqual(queued(), [[key, JSON.stringify(saved)]]);
    }
    function attemptedOnce() {
      assert.deepEqual(requests, [get, ['POST', '/api/change']]);
      assert.deepEqual(writes, [{ changeId: op.changeId, source: 'current',
        kind: 'task', id: 'next', base: 0, body }]);
      assert.equal(state.online, false);
      retained();
    }
    return { op, retained, attemptedOnce, replace: saved => storage.set(key, JSON.stringify(saved)) };
  }
  return { state, service, requests, settle, fire, hide, hold, enqueue };
}

const updated = { ...record, revision: 2, body: { ...body, title: 'Packed' } };

test('ordinary visible focus leaves loaded data alone with an empty queue', async () => {
  const p = await page();
  p.service.records = [updated];
  p.fire('focus');
  await p.settle();
  assert.deepEqual(p.requests, []);
  assert.deepEqual(copy(p.state.records), [record]);
  assert.equal(p.state.online, true);
  assert.equal(p.state.refreshing, false);
});

test('explicit online refreshes changed server data even without queued edits', async () => {
  const p = await page();
  p.fire('offline');
  assert.equal(p.state.online, false);
  p.service.records = [updated];
  p.fire('online');
  await p.settle();
  assert.deepEqual(p.requests, [get]);
  assert.deepEqual(copy(p.state.records), [updated]);
  assert.equal(p.state.online, true);
});

test('online and pageshow share one pending check and one replay attempt', async () => {
  const p = await page();
  const row = await p.enqueue();
  const release = p.hold();
  p.fire('online');
  await p.settle();
  assert.deepEqual(p.requests, [get]);
  p.fire('pageshow');
  await p.settle();
  assert.deepEqual(p.requests, [get]);
  row.retained();
  release();
  await p.settle();
  row.attemptedOnce();
});

test('a return hidden before the GET completes waits for visibility to replay', async () => {
  const p = await page();
  const row = await p.enqueue();
  const release = p.hold();
  p.fire('pageshow');
  await p.settle();
  assert.deepEqual(p.requests, [get]);
  p.hide(true);
  p.fire('online');
  p.fire('pageshow');
  release();
  await p.settle();
  assert.deepEqual(p.requests, [get]);
  row.retained();
  p.requests.length = 0;
  p.hide(false);
  await p.settle();
  row.attemptedOnce();
});

test('a persisted payload replaced during confirmation blocks stale automatic replay', async () => {
  const p = await page();
  const row = await p.enqueue();
  const release = p.hold();
  p.fire('focus');
  await p.settle();
  assert.deepEqual(p.requests, [get]);
  const newer = { ...row.op, body: { ...body, title: 'Another tab' } };
  row.replace(newer);
  release();
  await p.settle();
  assert.deepEqual(p.requests, [get]);
  row.retained(newer);
});

test('a queued conflict resolution stays pending through automatic foreground events', async () => {
  const p = await page();
  const row = await p.enqueue({ slot: 1 });
  assert.equal(row.op.slot, 1);
  p.fire('online');
  await p.settle();
  p.fire('pageshow');
  await p.settle();
  assert.ok(p.requests.every(([method, path]) => method === 'GET' && path === '/api/state'));
  row.retained();
});
