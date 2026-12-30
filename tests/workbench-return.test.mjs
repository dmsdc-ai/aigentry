import { isDeepStrictEqual } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';

const html = readFileSync(new URL('../apps/web/index.html', import.meta.url), 'utf8');
const start = html.indexOf('(() => {', html.indexOf('<script>'));
const end = html.indexOf('boot().catch(', start);
if (start < 0 || end <= start) throw new Error("Cannot load inline workbench");
const client = html.slice(start, end) + 'return { boot, state, draftKey, staleDraft, snapshot }; })()';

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
const note = { source: 'current', kind: 'note', id: 'packing', revision: 1,
  body: { title: 'Checklist', project: 'demo', tags: [], body: 'Shoes' } };
const initial = [record, note];
const latest = [
  { ...record, revision: 2, body: { ...body, title: 'Packed' } },
  { ...note, revision: 2, body: { ...note.body, body: 'Shoes and socks' } },
];
const get = ['GET', '/api/state'];
const copy = value => JSON.parse(JSON.stringify(value));

// Same inline boot, event targets and synthetic transport as workbench-lifecycle.
async function page(conflicts = []) {
  const storage = new Map();
  const queued = () => [...storage].filter(([key]) => key.startsWith('aigentry.web.queue.'));
  const service = { records: initial, gate: null };
  const requests = [];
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

    async fetch(path, { method }) {
      requests.push([method, path]);
      // Observe dispatch without fabricating acknowledgements or committing data.
      if (method !== 'GET' || path !== '/api/state') throw new TypeError('connection lost');
      if (service.gate) await service.gate;
      return { ok: true, json: async () => copy({
        schemaVersion: 1, slots: service.records.length, storeId: 'local',
        records: service.records, conflicts, hosts: [], sessions: [], devices: [],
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
  assert.deepEqual(copy(state.records), initial);
  assert.equal(state.queue.length, 0);
  requests.length = 0;

  function check(expected) {
    assert.deepEqual(requests, expected);
    assert.equal(state.storeId, 'local');
    assert.equal(state.online, true);
    assert.equal(state.queue.length, 0);
    assert.deepEqual(queued(), []);
  }
  return { api, state, service, settle, fire, hide, hold, check };
}

test('initial pageshow and always-visible focus leave the loaded rows alone', async () => {
  const p = await page();
  p.service.records = latest;
  for (const event of ['pageshow', 'focus']) {
    p.fire(event);
    await p.settle();
    p.check([]);
    assert.deepEqual(copy(p.state.records), initial);
  }
});

for (const [name, leave, resume] of [
  ['visibilitychange', p => p.hide(true), p => p.hide(false)],
  ['pagehide/pageshow', p => p.fire('pagehide'), p => p.fire('pageshow')],
]) {
  test(name + ' imports both latest rows with one read and an empty outbox', async t => {
    const p = await page();
    leave(p);
    p.service.records = latest;
    p.fire('focus');
    await p.settle();
    p.check([]);
    assert.deepEqual(copy(p.state.records), initial);

    resume(p);
    await p.settle();
    const records = copy(p.state.records);
    const rows = latest.map(want => records.find(r => r.kind === want.kind && r.id === want.id));
    const stale = latest.filter((want, i) => !isDeepStrictEqual(rows[i], want));
    t.diagnostic(`${name} stale rows ${stale.length}/2 [${stale.map(r => r.kind).join(', ')}]`);
    assert.deepEqual(rows[0], latest[0], 'task v2');
    assert.deepEqual(rows[1], latest[1], 'note v2');
    assert.equal(records.length, 2);
    p.check([get]);
  });
}

test('overlapping return signals share a single read and never post', async () => {
  const p = await page();
  p.hide(true);
  p.fire('pagehide');
  p.service.records = latest;
  p.fire('pageshow');
  p.fire('focus');
  await p.settle();
  p.check([]);
  assert.deepEqual(copy(p.state.records), initial);

  const release = p.hold();
  try {
    p.hide(false);
    await p.settle();
    p.check([get]);
    p.fire('focus');
    p.fire('pageshow');
    p.fire('focus');
    await p.settle();
    p.check([get]);
  } finally {
    release();
  }
  await p.settle();
  p.check([get]);
  assert.deepEqual(copy(p.state.records), latest);
});

test('same-store return retains a stale unsaved task draft and an unresolved note conflict', async () => {
  const conflict = { source: 'current', kind: 'note', id: note.id, slot: 3,
    changeId: 'pending-note', base: 0, head: 1, body: { ...note.body, body: 'Other edit' } };
  const p = await page([conflict]);
  const { state, api } = p;
  const task = state.records[0];
  const key = api.draftKey('task', task);
  const draft = { ...api.snapshot('task', task), title: 'My unsaved title', base: task.revision };
  state.drafts[key] = copy(draft);
  assert.equal(api.staleDraft('task', task), false);
  assert.deepEqual(copy(state.conflicts), [conflict]);
  p.hide(true);
  p.service.records = [latest[0], note];
  await p.settle();
  p.check([]);
  p.hide(false);
  await p.settle();
  p.check([get]);
  assert.deepEqual(copy(state.records[0]), latest[0]);
  assert.deepEqual(copy(state.drafts[key]), draft);
  assert.equal(api.staleDraft('task', state.records[0]), true);
  assert.deepEqual(copy(state.conflicts), [conflict]);
});
