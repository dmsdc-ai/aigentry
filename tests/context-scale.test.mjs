import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { randomUUID } from 'node:crypto';
import { contextNoteRecord, projectContext } from '../modules/knowledge/context.mjs';

const html = readFileSync(new URL('../apps/web/index.html', import.meta.url), 'utf8');
const start = html.indexOf('(() => {', html.indexOf('<script>'));
const end = html.indexOf('boot().catch(', start);
assert.ok(start >= 0 && end > start);
const client = html.slice(start, end) + 'return { boot, refreshState, state, persist, localContext }; })()';

function note(project, id) {
  const decisions = [{ id, revision: 1, date: '2026-12-15', project, source: 'plan-v2', summary: 'Use local reminders' }];
  return { ...contextNoteRecord(projectContext({ version: 1, project, decisions })), revision: 2 };
}
const qux = note('QuxGizmo', 'd0001');
const calendar = note('Calendar', 'd0002');
const snapshot = { schemaVersion: 1, slots: 3, storeId: 'local', records: [qux, calendar],
  conflicts: [], hosts: [], sessions: [], devices: [], capabilities: { sessions: false } };
const cache = 'aigentry.web.cache.';
const keyFor = id => cache + 'context:' + JSON.stringify([snapshot.storeId, id]);
const epoch = keyFor(qux.id) + ':generation';
const legacy = keyFor(calendar.id);

class Element extends EventTarget {
  constructor() { super(); this.children = []; }
  setAttribute(key, value) { this[key] = value; }
  appendChild(child) { this.children.push(child); }
  replaceChildren(...children) { this.children = children; }
  querySelectorAll() { return []; }
}

async function open(storage, initial) {
  const root = new Element();
  const page = { response: initial, calls: 0, reads: new Set(), requests: [], failScan: false };
  const api = runInNewContext(client, {
    crypto: { randomUUID },
    navigator: { onLine: !!initial }, location: { hostname: 'localhost' },
    window: { addEventListener() {} }, setTimeout() {},
    document: {
      getElementById: id => id === 'root' ? root : new Element(),
      createElement: () => new Element(), createElementNS: () => new Element(),
      createTextNode: textContent => ({ textContent }), addEventListener() {},
    },
    localStorage: {
      get length() { return storage.size; },
      key(i) {
        page.calls++;
        if (page.failScan) throw new Error('storage enumeration unavailable');
        return [...storage.keys()][i] ?? null;
      },
      getItem(key) { page.reads.add(key); return storage.get(key) ?? null; },
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    async fetch(path, options) {
      page.requests.push([options.method, path]);
      page.beforeGet = new Set(page.reads);
      if (!page.response) throw new Error('offline');
      return { ok: true, status: 200, json: async () => structuredClone(page.response) };
    },
  });
  await api.boot();
  assert.equal(api.persist.mode, 'ls');
  assert.equal(api.state.loaded, true);
  assert.equal(api.state.online, !!initial);
  assert.deepEqual(page.requests, [['GET', '/api/state']]);
  page.requests.length = 0;
  page.reads.clear();
  page.calls = 0;
  return Object.assign(page, api);
}

test('one localStorage refresh checks 256 historical generations in linear key calls', async () => {
  const storage = new Map();
  // The next GET can switch stores. None of its context IDs are in the boot response.
  const page = await open(storage, { ...snapshot, storeId: 'previous', records: [] });
  const history = new Map();
  for (let i = 0; i < 256; i++) {
    const id = i === 255 ? qux.id : 'work-context-history' + i;
    history.set(keyFor(id) + ':generation', JSON.stringify('ack:' + i));
  }
  assert.equal(history.size, 256);
  for (const [key, value] of history) storage.set(key, value);
  storage.set(legacy, JSON.stringify('pending'));
  page.response = snapshot;
  const size = storage.size;
  // One discovery pass, two validation passes and one spare scan.
  const budget = 4 * (256 + 1 + 2);
  try {
    await page.refreshState();
  } finally {
    console.log('context-scale generations=256 keys=' + size + ' Storage.key(i)=' + page.calls + ' budget=' + budget);
  }
  assert.equal(size, 259, '256 generations, one legacy marker and two boot cache keys');
  assert.deepEqual(page.requests, [['GET', '/api/state']]);
  assert.equal(page.state.loadError, null);
  assert.equal(page.state.online, true);
  assert.equal(page.state.storeId, snapshot.storeId);
  for (const [key, value] of history) {
    assert.ok(page.beforeGet.has(key), 'missing before GET: ' + key);
    assert.equal(storage.get(key), value);
  }
  assert.equal(storage.get(legacy), JSON.stringify('pending'));
  assert.equal(page.localContext('QuxGizmo').body.body, qux.body.body);
  assert.equal(page.localContext('Calendar'), '');
  const saved = JSON.parse(storage.get(cache + 'state:local')).data.records;
  assert.equal(saved.find(row => row.id === qux.id).contextStamp, JSON.stringify(['', 'ack:255']));
  const blocked = saved.find(row => row.id === calendar.id);
  assert.equal(blocked.body.body, calendar.body.body);
  assert.ok(!blocked.contextHead);
  assert.ok(page.calls <= budget, page.calls + ' Storage.key(i) calls exceed ' + budget);
});

test('offline restart keeps a surviving attempt closed even with a matching generation', async () => {
  const storage = new Map([[epoch, JSON.stringify('ack:rotated')]]);
  const writer = await open(storage, snapshot);
  assert.equal(writer.localContext('QuxGizmo').id, qux.id);
  const marker = keyFor(qux.id) + ':pending:' + JSON.stringify(['change', 'attempt']);
  storage.set(marker, JSON.stringify('pending'));
  const restarted = await open(storage, null);
  assert.equal(restarted.localContext('QuxGizmo'), '');
  assert.equal(restarted.localContext('Calendar').id, calendar.id);
  assert.equal(storage.get(marker), JSON.stringify('pending'));
});

test('failed enumeration closes heads until a successful fresh read', async () => {
  const storage = new Map();
  const page = await open(storage, snapshot);
  assert.equal(page.localContext('QuxGizmo').id, qux.id);
  page.failScan = true;
  await page.refreshState();
  assert.equal(page.localContext('QuxGizmo'), '');
  page.failScan = false;
  await page.refreshState();
  assert.equal(page.state.loadError, null);
  assert.equal(page.localContext('QuxGizmo').id, qux.id);
});
