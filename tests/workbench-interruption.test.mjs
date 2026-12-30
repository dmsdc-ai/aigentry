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

const task = { title: 'Pack', project: 'demo', status: 'todo', priority: 'mid', note: '' };
const note = { title: 'Route', project: 'demo', body: 'Bring maps', tags: '' };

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
    ...stores,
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

async function page(kind, db) {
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
  let sequence = 0;
  const api = runInNewContext(client, {
    window, document, navigator: Object.freeze({ onLine: true }), location: { hostname: 'localhost' },
    crypto: { randomUUID: () => '00000000-0000-4000-8000-' + String(++sequence).padStart(12, '0') },
    indexedDB: db.indexedDB, IDBKeyRange: { bound: (lo, hi) => [lo, hi] },
    setTimeout() { return 1; }, clearTimeout() {}, // Leave toast dismissal idle.
    async fetch(path, { method, body }) {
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
  return { control, click, fire, service, state, requests, queueOther, root };
}

for (const kind of ['task', 'note']) {
  const field = kind === 'task' ? 'title' : 'body';
  const kept = { ...original(kind).body, [field]: 'Only preserved copy' };
  const key = 'A|' + kind + '|existing';
  function withHistory() {
    const db = database();
    db.preserved.set(key, { storeId: 'A', kind, id: 'existing',
      items: [{ label: 'Previous', at: 1234, body: kept }] });
    return db;
  }
  function checkRestore(db) {
    const edits = [...db.queue.values()].filter(op => op.id === 'existing');
    assert.deepEqual(edits.map(op => [op.storeId, op.kind, op.base, op.body]),
      [['A', kind, 1, kept]]);
  }

  for (const phase of ['before focus', 'during snapshot', 'during post-ACK snapshot']) {
    test(`${kind} input ${phase} survives both redraws and Save`, async () => {
      const db = database();
      const p = await page(kind, db);
      await p.queueOther();
      const draft = 'Unsaved ' + kind;
      function type() {
        // Resolve from the live tree each time, even if refresh already redrew it.
        const input = p.control('f-' + field);
        assert.equal(input.value, original(kind).body[field]);
        input.value = draft;
        input.dispatchEvent(new Event('input'));
      }
      let snapshots = 0;
      const target = phase === 'during snapshot' ? 1 : 2;
      if (phase === 'before focus') type();
      else db.hold((name, key) => name === 'cache' && key === 'state:A' && ++snapshots === target);
      p.fire('focus');
      await turn();
      if (phase !== 'before focus') {
        assert.ok(db.pending);
        assert.equal(p.requests.length, target === 1 ? 1 : 3);
        type();
        db.resume();
        await turn();
      }
      assert.deepEqual(p.requests.map(r => [r.method, r.path, r.payload?.id]), [
        ['GET', '/api/state', undefined], ['POST', '/api/change', 'other'],
        ['GET', '/api/state', undefined],
      ]);
      assert.equal(db.queue.size, 0);
      assert.equal(p.control('f-' + field).value, draft, 'visible input lost after ACK');
      const save = p.control('save');
      const form = nodes(p.root).find(n => n.tag === 'form' && nodes(n).includes(save));
      assert.ok(form);
      form.dispatchEvent(new Event('submit', { cancelable: true }));
      await turn();
      assert.deepEqual([...db.queue.values()].map(op => [op.storeId, op.kind, op.id, op.base, op.body[field]]),
        [['A', kind, 'existing', 1, draft]]);
    });
  }

  test(`${kind} uninterrupted Restore queues the preserved body and retains the preimage`, async () => {
    const db = withHistory();
    const p = await page(kind, db);
    p.fire('offline');
    p.click('keep:0');
    await turn();
    checkRestore(db);
    assert.deepEqual(db.preserved.get(key).items[0].body, original(kind).body);
  });

  for (const store of ['A', 'B']) {
    for (const write of [1, 2]) {
      test(`${kind} Restore interrupted at write ${write} by store ${store} survives reload`, async () => {
        const db = withHistory();
        const p = await page(kind, db);
        await p.queueOther();
        const previous = p.state.records[0];
        let releaseGet;
        p.service.store = store;
        p.service.hold = new Promise(resolve => { releaseGet = resolve; });
        p.fire('focus');
        await turn();
        assert.deepEqual(p.requests.map(r => [r.method, r.storeId]), [['GET', store]]);
        let writes = 0;
        db.hold((name, key) => (name === 'preserved' || (name === 'queue' &&
          !db.queue.has(key))) && ++writes === write);
        p.click('keep:0');
        await turn();
        assert.ok(db.pending, 'Restore must be in progress');
        p.service.hold = null;
        releaseGet();
        await turn();
        assert.equal(p.state.storeId, store);
        assert.notEqual(p.state.records[0], previous);
        db.resume();
        await turn();
        assert.ok(p.requests.every(r => r.method === 'GET' || r.storeId === 'A'));
        const queued = () => [...db.queue.values()].some(op =>
          op.storeId === 'A' && op.kind === kind && op.id === 'existing' && op.body[field] === kept[field]);
        const durable = queued() || !!db.preserved.get(key)?.items.some(item => item.body[field] === kept[field]);
        const available = page => (page.state.preserved[kind + ':existing'] || [])
          .findIndex(item => item.body[field] === kept[field]);
        const live = store === 'B' || queued() || available(p) >= 0;
        // Return to A before boot so lastStore selects A's local history.
        if (store === 'B') {
          p.service.store = 'A';
          p.fire('online');
          await turn();
          assert.equal(p.state.storeId, 'A');
        }
        const reloaded = await page(kind, db);
        const index = available(reloaded);
        assert.deepEqual({ live, durable, reload: queued() || index >= 0 },
          { live: true, durable: true, reload: true }, 'original must remain recoverable');
        if (!queued()) {
          reloaded.fire('offline');
          reloaded.click('keep:' + index);
          await turn();
        }
        checkRestore(db);
      });
    }
  }
}
