import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { randomUUID } from 'node:crypto';
import { contextNoteRecord, projectContext } from '../modules/knowledge/context.mjs';

function context(project, id, summary) {
  const decisions = [{ id, revision: 1, date: '2026-12-15', project, source: 'plan-v2', summary }];
  return { ...contextNoteRecord(projectContext({ version: 1, project, decisions })), revision: 2 };
}
const qux = context('QuxGizmo', 'd0001', 'Use local reminders');
const other = { ...context('Calendar', 'd0002', 'Use weekly calendars'), revision: 1 };
const edited = { ...context('QuxGizmo', 'd0001', 'Use updated reminders'), revision: 3 };
const title = 'Unsaved reminder';
const initial = { schemaVersion: 1, slots: 3, storeId: 'local', records: [other, qux],
  conflicts: [], hosts: [], sessions: [], devices: [], capabilities: { sessions: false } };

const html = readFileSync(new URL('../apps/web/index.html', import.meta.url), 'utf8');
const start = html.indexOf('(() => {', html.indexOf('<script>'));
const end = html.indexOf('boot().catch(', start);
assert.ok(start >= 0 && end > start);
const client = html.slice(start, end) + 'return { boot, state, submitChange, goView, refreshState }; })()';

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
  querySelectorAll() { return []; } // Skip focus and scroll restoration as in host-cache.
  get textContent() { return this.children.map(child => child.textContent).join(''); }
  set textContent(textContent) { this.replaceChildren({ textContent }); }
}

const settle = () => new Promise(resolve => setImmediate(resolve));

async function open(storage, status = 400, snapshot = initial) {
  const root = new Element('div');
  const posts = [];
  let reads = 0;
  let read = () => snapshot;
  const api = runInNewContext(client, {
    crypto: { randomUUID },
    navigator: { onLine: !!snapshot }, location: { hostname: 'localhost' },
    window: { addEventListener() {} }, setTimeout() {},
    document: {
      getElementById: id => id === 'root' ? root : new Element('div'),
      createElement: tag => new Element(tag), createElementNS: (_, tag) => new Element(tag),
      createTextNode: textContent => ({ textContent }), addEventListener() {},
    },
    localStorage: {
      get length() { return storage.size; }, key: i => [...storage.keys()][i],
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    async fetch(path, options) {
      if (options.method === 'GET' && path === '/api/state') {
        reads++;
        const data = await read();
        if (!data) throw new Error('offline');
        return { ok: true, status: 200, json: async () => structuredClone(data) };
      }
      posts.push({ path, method: options.method, ...JSON.parse(options.body) });
      if (!status) throw new Error('connection lost');
      return { ok: false, status, json: async () => ({ error: 'change failed' }) };
    },
  });
  await api.boot();
  const { state } = api;
  assert.equal(state.loaded, true);
  assert.equal(state.online, !!snapshot);
  assert.equal(reads, 1);
  assert.equal(posts.length, 0);
  assert.equal(state.queue.length, 0);
  const button = label => nodes(root).find(n => n.tag === 'button' && n.textContent.startsWith(label));
  const field = name => nodes(root).find(n => n.attrs?.id === 'f-' + name);
  function type(name, value) {
    const input = field(name);
    assert.ok(input && !input.disabled, name);
    input.value = value;
    input.dispatchEvent(new Event('input'));
  }
  function startDraft() {
    button('QuxGizmo').dispatchEvent(new Event('click'));
    button('새 작업').dispatchEvent(new Event('click'));
    type('title', title);
  }
  function preview(project = 'QuxGizmo') {
    assert.equal(field('title')?.value, title);
    assert.equal(field('project')?.value, project);
    const panels = nodes(root).filter(n => n.attrs?.['aria-label'] === '컨텍스트 지식');
    assert.ok(panels.length <= 1);
    return panels[0]?.hidden ? '' : panels[0]?.textContent ?? '';
  }

  async function visibleQux() {
    api.goView('bench');
    startDraft();
    await settle();
    const text = preview();
    assert.ok(!text || text.includes(qux.body.body), 'unexpected QuxGizmo preview');
    type('project', 'Calendar');
    await settle();
    assert.ok(preview('Calendar').includes(other.body.body), 'Calendar lost eligibility');
    return !!text;
  }

  async function edit() {
    const result = await api.submitChange('note', qux.id, edited.body, { base: qux.revision });
    assert.equal(result.sent, 0);
    assert.equal(posts.length, 1);
    const { changeId, ...post } = posts[0];
    assert.ok(changeId);
    assert.deepEqual(post, { path: '/api/change', method: 'POST', source: 'current',
      kind: 'note', id: qux.id, base: qux.revision, body: edited.body });
    assert.equal(state.queue.length, 1);
    assert.equal(state.queue[0].changeId, changeId);
    if (status === 400) assert.ok(state.queue[0].fatal);
    if (!status) assert.equal(state.online, false);
    return changeId;
  }

  async function cancel() {
    api.goView('sync');
    const cancelButton = button('변경 취소');
    assert.ok(cancelButton && !cancelButton.disabled);
    cancelButton.dispatchEvent(new Event('click'));
    await settle();
    assert.equal(state.queue.length, 0);
    assert.equal(posts.length, 1);
  }

  async function refresh(data) {
    const before = reads;
    read = () => data;
    await api.refreshState();
    assert.equal(reads, before + 1);
    assert.equal(!!state.loadError, !data);
    assert.equal(state.online, !!data);
  }

  async function delayRead() {
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const before = reads;
    read = () => pending;
    const finished = api.refreshState();
    await settle();
    assert.equal(reads, before + 1);
    return async () => {
      release(initial);
      await finished;
    };
  }

  return { visibleQux, edit, cancel, refresh, delayRead };
}

test('HTTP 400 cancellation requires a fresh GET and recovery survives offline reboot', async t => {
  const storage = new Map();
  const writer = await open(storage);
  const reader = await open(storage);
  assert.equal(await writer.visibleQux(), true);
  const finishOldRead = await reader.delayRead();
  await writer.edit();
  assert.equal(await writer.visibleQux(), false, 'failed edit still queued');
  await writer.cancel();
  assert.equal(await writer.visibleQux(), false, 'cancel alone');
  await finishOldRead();
  assert.equal(await reader.visibleQux(), false, 'GET started before edit');
  await writer.refresh(null);
  assert.equal(await writer.visibleQux(), false, 'failed GET');
  assert.equal(await (await open(storage, 400, null)).visibleQux(), false, 'offline before recovery');

  await writer.refresh(initial);
  const recovered = {
    fresh: await writer.visibleQux(),
    cached: await (await open(storage, 400, null)).visibleQux(),
    online: await (await open(storage)).visibleQux(),
  };
  const missing = Object.keys(recovered).filter(key => !recovered[key]);
  t.diagnostic('Missing QuxGizmo previews after cancellation and fresh GET: ' +
    missing.length + '/3 ' + JSON.stringify(missing));
  assert.deepEqual(missing, []);
});

for (const status of [0, 500]) {
  test('cancel after ' + (status || 'connection loss') + ' keeps uncertain context hidden', async () => {
    const storage = new Map();
    const page = await open(storage, status);
    assert.equal(await page.visibleQux(), true);
    await page.edit();
    await page.cancel();
    assert.equal(await page.visibleQux(), false);
    await page.refresh(initial);
    assert.equal(await page.visibleQux(), false);
    assert.equal(await (await open(storage, 400, null)).visibleQux(), false);
  });
}

test('canceling an older 400 cannot clear a newer writer’s uncertain edit', async () => {
  const storage = new Map();
  const older = await open(storage);
  const newer = await open(storage, 0);
  assert.equal(await newer.visibleQux(), true);
  const rejected = await older.edit();
  assert.notEqual(await newer.edit(), rejected);
  await older.cancel();
  await older.refresh(initial);
  assert.equal(await older.visibleQux(), false, 'older tab has no queued edit');
  await newer.cancel();
  assert.equal(await (await open(storage)).visibleQux(), false, 'both queues cleared');
});
