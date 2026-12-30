import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';

const html = readFileSync(new URL('../apps/web/index.html', import.meta.url), 'utf8');
const client = html.match(/<script>([\s\S]*?)<\/script>/)[1];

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

// Only the IndexedDB operations used by the workbench. A cache transaction
// can wait for completion while another tab commits to the separate queue.
function database() {
  const stores = { queue: new Map(), cache: new Map(), preserved: new Map(), audit: new Map() };
  const trace = [];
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
        if (name === 'queue') trace.push('read');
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
        if (name === 'cache' && key.includes(':pending:') && value === 'pending') {
          trace.push('pending');
          release = commit;
        } else commit();
        return request(key);
      },
    }) };
    return tx;
  }
  return {
    queue: stores.queue, trace,
    indexedDB: { open() {
      const req = { result: { transaction } };
      queueMicrotask(() => req.onsuccess());
      return req;
    } },
    resume() { assert.ok(release, 'expected a pending marker transaction'); release(); },
  };
}

const id = 'work-context-demo';
for (const action of ['unchanged', 'deleted', 'replaced']) {
  test('work-context replay with queue entry ' + action + ' during marker write', async () => {
    const db = database();
    const root = new Element('div');
    const window = new EventTarget();
    const document = Object.assign(new EventTarget(), {
      hidden: false, visibilityState: 'visible',
      getElementById: key => key === 'root' ? root : new Element('div'),
      createElement: tag => new Element(tag), createElementNS: (_, tag) => new Element(tag),
      createTextNode: textContent => ({ textContent }),
    });
    const navigator = { onLine: true };
    const record = { source: 'current', kind: 'note', id, revision: 1,
      body: { title: 'Work context', project: 'demo', body: 'Original', tags: 'work-context,approved' } };
    const posts = [];
    let sequence = 0;
    runInNewContext(client, {
      window, document, navigator, location: { hostname: 'localhost' },
      indexedDB: db.indexedDB, IDBKeyRange: { bound: (lo, hi) => [lo, hi] },
      crypto: { randomUUID: () => '00000000-0000-4000-8000-' + String(++sequence).padStart(12, '0') },
      setTimeout() { return 1; }, clearTimeout() {}, // Leave toast dismissal idle.
      async fetch(path, { method, body }) {
        db.trace.push(method + ' ' + path);
        if (method === 'GET' && path === '/api/state') {
          return { ok: true, json: async () => structuredClone({
            schemaVersion: 1, slots: 1, storeId: 'local', records: [record],
            conflicts: [], hosts: [], sessions: [], devices: [], capabilities: { sessions: false },
          }) };
        }
        if (method === 'POST') posts.push(JSON.parse(body));
        if (method !== 'POST' || path !== '/api/change') throw new Error('unexpected request');
        record.body = JSON.parse(body).body;
        record.revision++;
        return { ok: true, json: async () => ({ conflict: false, receipt: 'saved' }) };
      },
    });
    // All simulated I/O except the gate completes in microtasks.
    await turn();
    assert.deepEqual(db.trace, ['GET /api/state']);
    navigator.onLine = false;
    window.dispatchEvent(new Event('offline'));
    function control(fid) {
      const el = nodes(root).find(n => n.attrs?.['data-fid'] === fid);
      assert.ok(el && !el.disabled, fid);
      return el;
    }
    control('nav:know').dispatchEvent(new Event('click'));
    control('note:' + id).dispatchEvent(new Event('click'));
    const field = control('f-body');
    field.value = 'First edit';
    field.dispatchEvent(new Event('input'));
    const save = control('save');
    const form = nodes(root).find(n => n.tag === 'form' && nodes(n).includes(save));
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    await turn();
    assert.equal(db.queue.size, 1);
    const [[key, op]] = db.queue;
    assert.equal(op.id, id);
    assert.equal(op.body.body, 'First edit');
    assert.deepEqual(posts, []);

    db.trace.length = 0;
    navigator.onLine = true;
    window.dispatchEvent(new Event('online'));
    await turn();
    assert.deepEqual(db.trace.filter(event => event !== 'read'), ['GET /api/state', 'pending']);
    assert.ok(db.trace.lastIndexOf('read') > db.trace.indexOf('GET /api/state'),
      'queue must be checked after refreshing the store');
    assert.deepEqual(posts, []);
    const replacement = { ...op, body: { ...op.body, body: 'Second edit' } };
    if (action === 'deleted') db.queue.delete(key);
    if (action === 'replaced') db.queue.set(key, replacement);
    db.resume();
    await turn();

    if (action === 'unchanged') {
      assert.deepEqual(posts, [{ changeId: op.changeId, source: 'current', kind: 'note',
        id, base: 1, body: op.body }]);
      assert.ok(db.trace.includes('POST /api/change'));
      assert.equal(db.queue.size, 0);
    } else {
      assert.deepEqual({ posts, queue: [...db.queue] }, {
        posts: [], queue: action === 'deleted' ? [] : [[key, replacement]],
      }, 'stale replay after queue entry was ' + action);
    }
  });
}
