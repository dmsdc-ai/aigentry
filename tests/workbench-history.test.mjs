import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';

const html = readFileSync(new URL('../apps/web/index.html', import.meta.url), 'utf8');
const start = html.indexOf('(() => {', html.indexOf('<script>'));
const end = html.indexOf('boot().catch(', start);
assert.ok(start >= 0 && end > start);
const client = html.slice(start, end) + 'return { boot, state, submitChange }; })()';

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

const task = { title: 'C', project: 'demo', status: 'todo', priority: 'mid', note: '' };
const note = { title: 'Route', project: 'demo', body: 'C', tags: '' };

const original = kind => ({ source: 'current', kind, id: 'existing', revision: 1,
  body: kind === 'task' ? task : note });

// Request success precedes transaction completion. Hold one commit while
// transactions in other stores and the foreground GET can still finish.
function database() {
  const stores = { queue: new Map(), cache: new Map(), preserved: new Map(), audit: new Map() };
  let pause;
  let release;
  function request(result) {
    const req = { result: structuredClone(result) };
    queueMicrotask(() => req.onsuccess?.());
    return req;
  }
  function transaction(name) {
    const rows = stores[name];
    const keys = ([lo, hi]) => [...rows.keys()].filter(k => lo <= k && k <= hi);
    const tx = { objectStore: () => ({
      get(key) {
        return request(rows.get(key));
      },
      getAll: () => request([...rows.values()]),
      getKey: range => request(keys(range)[0]),
      getAllKeys: range => request(keys(range)),
      delete(key) { rows.delete(key); return request(undefined); },
      put(value, key) {
        const copy = structuredClone(value);
        const commit = () => {
          rows.set(key, copy);
          queueMicrotask(() => tx.oncomplete?.());
        };
        if (pause?.(name, key)) {
          pause = null;
          release = commit;
        } else commit();
        return request(key);
      },
    }) };
    return tx;
  }
  return {
    ...stores, sequence: 0,
    hold(predicate) { pause = predicate; },
    get pending() { return !!release; },
    indexedDB: { open() {
      const req = { result: { transaction } };
      queueMicrotask(() => req.onsuccess());
      return req;
    } },
    resume() {
      assert.ok(release, 'expected a pending transaction');
      release();
      release = null;
    },
  };
}

async function page(kind, db, online = true) {
  const root = new Element('div');
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), {
    hidden: false, visibilityState: 'visible',
    getElementById: key => key === 'root' ? root : new Element('div'),
    createElement: tag => new Element(tag), createElementNS: (_, tag) => new Element(tag),
    createTextNode: textContent => ({ textContent }),
  });
  const service = { store: 'A', records: [original(kind)], hold: null };
  const requests = [];
  const api = runInNewContext(client, {
    window, document, navigator: Object.freeze({ onLine: online }), location: { hostname: 'localhost' },
    Date: class extends Date { static now() { return 1800000000000; } },
    crypto: { randomUUID: () => '00000000-0000-4000-8000-' + String(++db.sequence).padStart(12, '0') },
    indexedDB: db.indexedDB, IDBKeyRange: { bound: (lo, hi) => [lo, hi] },
    setTimeout() { return 1; }, clearTimeout() {}, // Leave toast dismissal idle.
    async fetch(path, { method, body }) {
      if (!online) throw new TypeError('offline');
      const storeId = service.store;
      const payload = body && JSON.parse(body);
      requests.push({ method, path, storeId, payload });
      if (method === 'GET' && path === '/api/state') {
        // Freeze the response at dispatch, even if the service changes before delivery.
        const records = structuredClone(service.records);
        if (service.hold) await service.hold;
        return { ok: true, json: async () => ({ schemaVersion: 1, slots: records.length,
          storeId, records, conflicts: [], hosts: [], sessions: [], devices: [],
          capabilities: { sessions: false } }) };
      }
      // ACK only the unrelated creation. Observe editor dispatch without committing it.
      if (path !== '/api/change' || method !== 'POST' || payload.id !== 'other') {
        throw new TypeError('connection lost');
      }
      service.records.push({ source: 'current', kind: 'task', id: 'other',
        revision: 1, body: payload.body });
      return { ok: true, json: async () => ({ conflict: false, receipt: 'saved' }) };
    },
  });
  const { state } = api;
  function control(fid) {
    const el = nodes(root).find(n => n.attrs?.['data-fid'] === fid);
    assert.ok(el && !el.disabled, fid);
    return el;
  }
  const click = fid => control(fid).dispatchEvent(new Event('click'));
  const fire = type => window.dispatchEvent(new Event(type));
  await api.boot();
  await turn();
  assert.equal(state.storeId, 'A');
  requests.length = 0;
  if (kind === 'note') click('nav:know');
  click(kind + ':existing');
  async function queueOther() {
    fire('offline');
    const result = await api.submitChange('task', 'other', task,
      { base: 0, title: task.title, fields: Object.keys(task) });
    assert.equal(result.queued, true);
    assert.equal(db.queue.size, 1);
    assert.deepEqual(requests, []);
  }
  return { click, fire, service, state, requests, queueOther };
}

for (const kind of ['task', 'note']) {
  const field = kind === 'task' ? 'title' : 'body';
  const current = original(kind).body;
  const versions = Array.from({ length: 12 }, (_, i) => ({ ...current, [field]: 'H' + (i + 1) }));
  const key = 'A|' + kind + '|existing';
  const history = p => p.state.preserved[kind + ':existing'];

  function restoreH1(p) {
    const index = history(p).findIndex(item => item.body[field] === 'H1');
    assert.ok(index >= 0, 'H1 must remain selectable until queued');
    p.click('keep:' + index);
  }

  async function interrupt(p, db) {
    await p.queueOther();
    const previous = p.state.records[0];
    let releaseGet;
    p.service.hold = new Promise(resolve => { releaseGet = resolve; });
    p.fire('focus');
    await turn();
    assert.deepEqual(p.requests.map(r => [r.method, r.storeId]), [['GET', 'A']]);
    db.hold((store, id) => store === 'preserved' && id === key);
    restoreH1(p);
    await turn();
    p.service.hold = null;
    releaseGet();
    await turn();
    assert.equal(p.state.storeId, 'A');
    assert.notEqual(p.state.records[0], previous);
    assert.equal(p.state.records[0].revision, previous.revision);
    // A restore may commit directly or skip a redundant history write.
    db.hold(null);
    if (db.pending) db.resume();
    await turn();
  }

  for (const interruptions of [0, 1, 2]) {
    test(`${kind} Restore preserves C and H2–H12 after ${interruptions} interruptions`, async () => {
      const db = database();
      db.preserved.set(key, { storeId: 'A', kind, id: 'existing',
        items: versions.map((body, i) => ({ label: 'Previous', at: 1234 - i, body })) });
      const queued = () => [...db.queue.values()].some(op => op.id === 'existing');
      let p = await page(kind, db);
      for (let i = 0; i < interruptions; i++) {
        await interrupt(p, db);
        if (queued()) break;
        p = await page(kind, db, i + 1 < interruptions);
      }
      if (!queued()) {
        p.fire('offline');
        restoreH1(p);
        await turn();
      }

      const reloaded = await page(kind, db, false);
      const edits = Array.from(reloaded.state.queue).filter(op => op.id === 'existing');
      assert.deepEqual(edits.map(op => [op.storeId, op.kind, op.base, structuredClone(op.body)]),
        [['A', kind, 1, versions[0]]]);
      const byBody = (a, b) => a[field].localeCompare(b[field]);
      const expected = [current, ...versions.slice(1)].sort(byBody);
      for (const items of [history(reloaded), db.preserved.get(key).items]) {
        const bodies = Array.from(items, item => structuredClone(item.body)).sort(byBody);
        assert.deepEqual(bodies, expected);
      }
    });
  }
}
