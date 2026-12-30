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

// Boot is observable before the first response, including on an empty cache.
function begin(storage, snapshot, ack) {
  const root = new Element('div');
  const requests = [];
  const posts = [];
  const writes = [];
  let read = () => snapshot;
  let signal;
  const requested = new Promise(resolve => { signal = resolve; });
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
        signal();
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
  const ready = api.boot();
  const { state } = api;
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
    await settle();
  }
  async function switchTo(data) {
    read = () => data;
    await api.refreshState();
    assert.equal(state.loadError, null);
    assert.equal(state.storeId, data.storeId);
    assert.equal(state.online, true);
  }
  return { ...api, ready, requested, button, field, requests, posts, writes, startDraft, preview, type, save, switchTo,
    setRead(fn) { read = fn; } };
}

const id = 'reminder-local';

const settle = () => new Promise(resolve => setImmediate(resolve));
const paths = ['click', 'keyboard'];

async function open(storage, snapshot, ack) {
  const page = begin(storage, snapshot, ack);
  await page.ready;
  assert.equal(page.state.loaded, true);
  assert.equal(page.state.online, !!snapshot);
  assert.deepEqual(page.requests, ['GET /api/state']);
  return page;
}

async function tryCreate(page) {
  const button = page.button('새 작업');
  if (!button || button.disabled || button.hidden) return false;
  button.dispatchEvent(new Event('click'));
  await settle();
  if (!page.field('title') || page.field('title').disabled) return false;
  page.type('title', title);
  return true;
}

async function cold(mode, path, redirect = false) {
  let release;
  const first = new Promise(resolve => { release = resolve; });
  const page = begin(new Map(), first, { conflict: false, receipt: 'created' });
  await Promise.race([page.requested, page.ready]);
  assert.deepEqual(page.requests, ['GET /api/state']);
  if (mode === 'failed') {
    release(null);
    await page.ready;
    assert.ok(page.state.loadError);
    assert.equal(page.state.online, false);
  } else {
    assert.equal(page.state.refreshing, true);
  }
  assert.equal(page.state.loaded, false);
  assert.equal(page.state.storeId, '');
  const started = await tryCreate(page);
  assert.equal(page.writes.length + page.posts.length + page.state.queue.length, 0);
  page.setRead(() => initial);
  if (mode === 'failed') await page.switchTo(initial);
  else {
    release(initial);
    await page.ready;
  }
  assert.equal(page.state.storeId, initial.storeId);
  assert.equal(page.state.online, true);
  if (!started && !await tryCreate(page)) return false;
  if (page.field('title')?.value !== title) return false;
  page.type('id', id);

  if (redirect) {
    await page.switchTo({ ...initial, storeId: 'second' });
    await page.save(path);
    assert.equal(page.posts.length + page.writes.length + page.state.queue.length, 0);
    await page.switchTo(initial);
    assert.equal(page.field('title')?.value, title);
    assert.equal(page.field('id')?.value, id);
  }
  await page.save(path);
  if (!page.posts.length) return false;
  assert.deepEqual(page.writes.map(op => op.storeId), [initial.storeId]);
  assert.deepEqual(page.posts, [{ changeId, source: 'current', kind: 'task', id, base: 0,
    body: { title, note: '', project: '', status: 'todo', priority: 'mid' } }]);
  assert.equal(page.state.queue.length, 0);
  return true;
}

for (const redirect of [false, true]) {
  test('cold creation after delayed or failed GET' + (redirect ? ' with a store round trip' : ''),
    { timeout: 5000 }, async t => {
      const unreachable = [];
      for (const mode of ['delayed', 'failed']) {
        for (const path of paths) {
          if (!await cold(mode, path, redirect)) unreachable.push(mode + '/' + path);
        }
      }
      t.diagnostic('Unreachable saves ' + unreachable.length + '/4 ' + JSON.stringify(unreachable));
      assert.deepEqual(unreachable, []);
    });
}

test('a cached store still accepts offline creation', async () => {
  for (const path of paths) {
    const storage = new Map();
    await open(storage, initial);
    const page = await open(storage);
    assert.ok(page.state.loadError);
    assert.equal(await tryCreate(page), true);
    page.type('id', id);
    await page.save(path);
    assert.equal(page.posts.length, 0);
    assert.equal(page.state.queue.length, 1);
    assert.deepEqual(page.writes.map(op => [op.storeId, op.kind, op.id, op.body.title]),
      [[initial.storeId, 'task', id, title]]);
  }
});

async function survivingReader(conflict) {
  const storage = new Map();
  const writer = await open(storage, initial, acknowledgement(conflict));
  const reader = await open(storage, initial);
  reader.startDraft();
  await settle();
  assert.ok(reader.preview().includes(qux.body.body));
  writer.setRead(() => null);
  const outcome = await writer.submitChange('note', qux.id, edited.body, { base: qux.revision });
  assert.deepEqual(writer.requests, ['GET /api/state', 'POST /api/change', 'GET /api/state']);
  assert.deepEqual(writer.posts, [{ changeId, source: 'current', kind: 'note', id: qux.id,
    base: qux.revision, body: edited.body }]);
  assert.equal(outcome.sent, 1);
  assert.equal(outcome.conflicted, conflict);
  assert.ok(writer.state.loadError);
  assert.equal(writer.state.queue.length, 0);


  reader.setRead(() => null);
  await reader.refreshState();
  await settle();
  assert.deepEqual(reader.requests, ['GET /api/state', 'GET /api/state']);
  assert.ok(reader.state.loadError);
  assert.equal(reader.state.online, false);
  assert.equal(reader.state.queue.length, 0);
  const failed = reader.preview();
  reader.type('project', 'Calendar');
  await settle();
  const calendar = reader.preview('Calendar');
  reader.type('project', 'QuxGizmo');
  await settle();
  const revisited = reader.preview();
  // The server now supplies a current, conflict-free head in either case.
  await reader.switchTo({ ...initial, slots: 5, records: [other, edited] });
  await settle();
  return { failed, calendar, revisited, recovered: reader.preview() };
}

test('a surviving tab drops acknowledged context after its own failed refresh',
  { timeout: 5000 }, async t => {
    const cases = { success: await survivingReader(false), conflict: await survivingReader(true) };
    const leaks = Object.keys(cases).filter(name =>
      [cases[name].failed, cases[name].revisited].some(text => text.includes('Use local reminders')));
    t.diagnostic('Old QuxGizmo text visible ' + leaks.length + '/2 ' + JSON.stringify(leaks));
    for (const [name, result] of Object.entries(cases)) {
      assert.ok(result.calendar.includes(other.body.body), name + ' lost Calendar');
      assert.ok(result.recovered.includes(edited.body.body), name + ' lost fresh QuxGizmo');
      assert.ok(!result.recovered.includes('Use local reminders'), name + ' retained old text');
    }
    assert.deepEqual(leaks, []);
  });
