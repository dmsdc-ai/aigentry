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
const client = html.slice(start, end) + `
  const put = pPut;
  pPut = async (store, key, value) => {
    if (store === 'cache' && value === 'pending') await beforeMarker();
    return put(store, key, value);
  };
  return { boot, state, submitChange, goView, refreshState, retryOp };
})()`;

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

async function open(storage, snapshot = initial, loseResponse = false) {
  const root = new Element('div');
  const posts = [];
  let reads = 0;
  let read = () => snapshot;
  let hold = null;
  const api = runInNewContext(client, {
    beforeMarker() {
      if (hold) {
        hold.entered = true;
        return hold.promise;
      }
    },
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
      if (loseResponse) throw new Error('connection lost');
      return { ok: true, status: 200, json: async () => ({ conflict: false, receipt: 'applied' }) };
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

  async function visibleQux(expected = qux) {
    api.goView('bench');
    startDraft();
    await settle();
    const text = preview();
    assert.ok(!text || text.includes(expected.body.body), 'unexpected QuxGizmo preview');
    type('project', 'Calendar');
    await settle();
    assert.ok(preview('Calendar').includes(other.body.body), 'Calendar lost eligibility');
    return !!text;
  }

  function edit() {
    return api.submitChange('note', qux.id, edited.body, { base: qux.revision });
  }

  async function cancel() {
    api.goView('sync');
    const cancelButton = button('변경 취소');
    assert.ok(cancelButton && !cancelButton.disabled);
    cancelButton.dispatchEvent(new Event('click'));
    await settle();
    assert.equal(state.queue.length, 0);
  }

  async function delayRead() {
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const before = reads;
    read = () => pending;
    const finished = api.refreshState();
    await settle();
    assert.equal(reads, before + 1);
    return data => {
      release(data);
      return finished;
    };
  }

  async function switchBeforePost() {
    const respond = await delayRead();
    let resume;
    hold = { promise: new Promise(resolve => { resume = resolve; }) };
    const saving = edit();
    await settle();
    assert.ok(hold.entered, 'edit reached the pending marker write');
    assert.equal(state.storeId, initial.storeId);
    const switched = respond({ ...initial, storeId: 'B', records: [] });
    // B applies immediately but its snapshot waits behind the held write.
    await settle();
    assert.equal(state.storeId, 'B');
    assert.equal(state.queue.length, 1);
    const [op] = state.queue;
    assert.equal(op.storeId, initial.storeId);
    assert.equal(op.inflight, true);
    assert.deepEqual(posts, []);
    hold = null;
    resume();
    const [result] = await Promise.all([saving, switched]);
    assert.equal(result.sent, 0);
    assert.equal(result.failed, '');
    assert.equal(state.queue[0], op);
    assert.equal(op.inflight, false);
    assert.deepEqual(posts, [], 'no send in A or B before returning to A');
    return op;
  }

  async function returnToA() {
    read = () => initial;
    await api.refreshState();
    assert.equal(state.storeId, initial.storeId);
    assert.equal(state.loadError, null);
    assert.deepEqual(posts, []);
  }

  async function retry(op) {
    const before = reads;
    read = () => ({ ...initial, slots: 4, records: [other, edited] });
    await api.retryOp(op);
    assert.deepEqual(posts, [{ path: '/api/change', method: 'POST', source: 'current',
      changeId: op.changeId, kind: 'note', id: qux.id, base: qux.revision, body: edited.body }]);
    assert.equal(reads, before + 1);
    assert.equal(state.loadError, null);
    assert.equal(state.queue.length, 0);
    assert.equal(state.records.find(row => row.id === qux.id)?.revision, edited.revision);
  }

  return { visibleQux, edit, cancel, delayRead, switchBeforePost, returnToA, retry, posts };
}

for (const action of ['cancel', 'retry']) {
  test('store switch before POST restores QuxGizmo after ' + action + ' and fresh A read', async () => {
    const storage = new Map();
    const writer = await open(storage);
    const reader = await open(storage);
    assert.equal(await writer.visibleQux(), true);
    const finishOldRead = await reader.delayRead();
    const op = await writer.switchBeforePost();
    if (action === 'cancel') await writer.cancel();
    await finishOldRead(initial);
    assert.equal(await reader.visibleQux(), false, 'read started before protection');
    if (action === 'cancel') {
      assert.equal(await (await open(storage, null)).visibleQux(), false, 'stale offline snapshot');
    }
    await writer.returnToA();
    if (action === 'retry') {
      assert.equal(await writer.visibleQux(), false, 'queued edit');
      await writer.retry(op);
    }
    const expected = action === 'retry' ? edited : qux;
    assert.equal(await writer.visibleQux(expected), true, 'fresh eligible head');
    assert.equal(await (await open(storage, null)).visibleQux(expected), true, 'offline restart');
    assert.equal(writer.posts.length, action === 'retry' ? 1 : 0);
  });

  test('store switch and ' + action + ' preserve a separate uncertain QuxGizmo edit', async () => {
    const storage = new Map();
    const writer = await open(storage);
    const uncertain = await open(storage, initial, true);
    assert.equal((await uncertain.edit()).sent, 0);
    assert.equal(uncertain.posts.length, 1);
    await uncertain.cancel();
    const op = await writer.switchBeforePost();
    assert.notEqual(op.changeId, uncertain.posts[0].changeId);
    if (action === 'cancel') await writer.cancel();
    await writer.returnToA();
    if (action === 'retry') await writer.retry(op);
    assert.equal(await writer.visibleQux(), false);
    assert.equal(await (await open(storage, null)).visibleQux(), false, 'offline restart');
  });
}
