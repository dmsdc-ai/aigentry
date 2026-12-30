import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createHash } from 'node:crypto';
import { contextNoteRecord, projectContext } from '../modules/knowledge/context.mjs';

function context(project, id, summary) {
  const decisions = [{ id, revision: 1, date: '2026-12-15', project, source: 'plan-v2', summary }];
  return { ...contextNoteRecord(projectContext({ version: 1, project, decisions })), revision: 2 };
}
const qux = context('QuxGizmo', 'd0001', 'Use local reminders');
const other = { ...context('Calendar', 'd0002', 'Use weekly calendars'), revision: 1 };
const edited = { ...context('QuxGizmo', 'd0001', 'Use updated reminders'), revision: 3 };
const changeId = '00000000-0000-4000-8000-000000000001';
const title = 'Unsaved reminder';
const initial = { schemaVersion: 1, slots: 3, storeId: 'local', records: [other, qux],
  conflicts: [], hosts: [], sessions: [], devices: [], capabilities: { sessions: false } };

function acknowledgement(conflict) {
  const digest = createHash('sha256')
    .update(JSON.stringify(edited.body, Object.keys(edited.body).sort())).digest('hex');
  return { conflict, receipt: { changeId, source: 'current', kind: 'note', id: qux.id, base: 2,
    status: conflict ? 'conflict' : 'applied', revision: conflict ? null : 3,
    head: conflict ? 3 : 2, slot: conflict ? 5 : 4, digest, durable: true, duplicate: false } };
}

const html = readFileSync(new URL('../apps/web/index.html', import.meta.url), 'utf8');
const start = html.indexOf('(() => {', html.indexOf('<script>'));
const end = html.indexOf('boot().catch(', start);
assert.ok(start >= 0 && end > start);
const client = html.slice(start, end) + 'return { boot, state, submitChange, flush, refreshState }; })()';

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

async function open(storage, snapshot, ack) {
  const root = new Element('div');
  const requests = [];
  const posts = [];
  const writes = [];
  let read = () => snapshot;
  const api = runInNewContext(client, {
    crypto: { randomUUID: () => changeId },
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
      setItem(key, value) {
        if (key.startsWith('aigentry.web.queue.')) writes.push(JSON.parse(value));
        storage.set(key, value);
      },
      removeItem: key => storage.delete(key),
    },
    async fetch(path, options) {
      const request = options.method + ' ' + path;
      requests.push(request);
      if (request === 'GET /api/state') {
        const data = await read();
        if (!data) throw new Error('offline');
        return { ok: true, json: async () => structuredClone(data) };
      }
      if (options.method === 'POST') posts.push(JSON.parse(options.body));
      if (request === 'POST /api/change' && ack) {
        return { ok: true, json: async () => structuredClone(ack) };
      }
      throw new Error('offline');
    },
  });
  await api.boot();
  const { state } = api;
  assert.equal(state.loaded, true);
  assert.equal(state.online, !!snapshot);
  assert.deepEqual(requests, ['GET /api/state']);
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
  async function save(path) {
    const form = nodes(root).find(n => n.tag === 'form' && nodes(n).includes(field('id')));
    assert.ok(form);
    if (path === 'click') {
      const submitter = nodes(form).find(n => n.attrs?.type === 'submit');
      assert.ok(submitter);
      // EventTarget has no native button activation or default form submission.
      if (!submitter.disabled && submitter.dispatchEvent(new Event('click', { cancelable: true }))) {
        form.dispatchEvent(Object.assign(new Event('submit', { cancelable: true }), { submitter }));
      }
    } else {
      form.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }),
        { ctrlKey: true, key: 'Enter' }));
    }
    // Both handlers launch async work. Mock I/O settles in microtasks.
    await new Promise(resolve => setImmediate(resolve));
  }
  async function switchTo(data) {
    read = () => data;
    await api.refreshState();
    assert.equal(state.loadError, null);
    assert.equal(state.storeId, data.storeId);
    assert.equal(state.online, true);
  }
  return { ...api, requests, posts, writes, startDraft, preview, type, save, switchTo,
    setRead(fn) { read = fn; },
    fields: () => ['id', 'title', 'note', 'project'].map(name => field(name)?.value) };
}

const id = 'reminder-local';
const note = 'Private text from A';
const expected = [id, title, note, 'QuxGizmo'];

async function attempt(path) {
  const page = await open(new Map(), initial, { conflict: false, receipt: 'created' });
  page.startDraft();
  page.type('note', note);
  page.type('id', id);
  assert.deepEqual(page.fields(), expected);
  await page.switchTo({ ...initial, storeId: 'second' });
  assert.deepEqual(page.fields(), expected);
  await page.save(path);
  const inB = { posts: page.posts.length, writes: page.writes.length,
    queued: page.state.queue.length, fields: page.fields() };

  await page.switchTo(initial);
  const returned = page.fields();
  if (returned[0] !== undefined) await page.save(path);
  return { inB, returned, posts: page.posts.slice(inB.posts),
    stores: page.writes.slice(inB.writes).map(op => op.storeId), queued: page.state.queue.length };
}

test('a changed task ID cannot redirect a save to another store', async t => {
  const cases = { click: await attempt('click'), keyboard: await attempt('keyboard') };
  const violations = Object.entries(cases).filter(([, { inB }]) => inB.posts || inB.writes || inB.queued);
  t.diagnostic('Wrong-store save violations: ' + violations.length + '/2 ' +
    JSON.stringify(violations.map(([path, { inB }]) => [path, inB])));
  assert.equal(violations.length, 0);
  for (const [path, result] of Object.entries(cases)) {
    assert.deepEqual(result.inB.fields, expected, path);
    assert.deepEqual(result.returned, expected, path);
    assert.deepEqual(result.stores, [initial.storeId], path);
    assert.equal(result.queued, 0, path);
    assert.deepEqual(result.posts, [{ changeId, source: 'current', kind: 'task', id, base: 0,
      body: { title, note, project: 'QuxGizmo', status: 'todo', priority: 'mid' } }], path);
  }
});

async function delayedRead(conflict) {
  const storage = new Map();
  const writer = await open(storage, initial, acknowledgement(conflict));
  const reader = await open(storage, initial);
  reader.startDraft();
  assert.ok(reader.preview().includes(qux.body.body));

  let release, started;
  const pending = new Promise(resolve => { release = resolve; });
  const requested = new Promise(resolve => { started = resolve; });
  reader.setRead(() => {
    const old = structuredClone(initial);
    started();
    return pending.then(() => old);
  });
  const refresh = reader.refreshState();
  await requested;
  writer.setRead(() => null);
  const outcome = await writer.submitChange('note', qux.id, edited.body, { base: qux.revision });
  assert.deepEqual(writer.requests, ['GET /api/state', 'POST /api/change', 'GET /api/state']);
  assert.deepEqual(writer.posts, [{ changeId, source: 'current', kind: 'note', id: qux.id,
    base: qux.revision, body: edited.body }]);
  assert.equal(outcome.sent, 1);
  assert.equal(outcome.conflicted, conflict);
  assert.ok(writer.state.loadError);
  assert.equal(writer.state.queue.length, 0);

  release();
  await refresh;
  assert.deepEqual(reader.requests, ['GET /api/state', 'GET /api/state']);
  const offline = await open(storage);
  assert.equal(offline.state.queue.length, 0);
  offline.startDraft();
  const preview = offline.preview();
  offline.type('project', 'Calendar');
  const calendar = offline.preview('Calendar');
  offline.type('project', 'QuxGizmo');
  return { preview, calendar, revisited: offline.preview() };
}

test('another tab’s delayed GET cannot restore an acknowledged context on offline boot',
  { timeout: 5000 }, async t => {
    const cases = { success: await delayedRead(false), conflict: await delayedRead(true) };
    const stale = Object.keys(cases).filter(name =>
      [cases[name].preview, cases[name].revisited].some(text => text.includes(qux.body.body)));
    t.diagnostic('Stale QuxGizmo previews: ' + stale.length + '/2 (' + (stale.join(', ') || 'none') + ')');
    for (const [name, result] of Object.entries(cases)) {
      assert.ok(result.calendar.includes(other.body.body), name + ' lost Calendar');
    }
    assert.equal(stale.length, 0);
    for (const [name, result] of Object.entries(cases)) {
      assert.equal(result.preview, '', name);
      assert.equal(result.revisited, '', name);
    }
  });
