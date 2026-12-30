import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../apps/web/index.html', import.meta.url), 'utf8');
const start = html.indexOf('(() => {', html.indexOf('<script>'));
const end = html.indexOf('boot().catch(', start);
assert.ok(start >= 0 && end > start);
const client = html.slice(start, end) + 'return { boot, state, refreshState }; })()';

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

const initial = { schemaVersion: 1, slots: 0, storeId: 'local', records: [], conflicts: [],
  hosts: [], sessions: [], devices: [], capabilities: { sessions: false } };
const fields = { title: 'Planning notes', project: 'Calendar', tags: 'weekly, review',
  body: 'Keep this line.\nAnd this one.' };
const id = 'weekly-review';

async function open(storage, online = true) {
  const root = new Element('div');
  const posts = [];
  const writes = [];
  let storeId = initial.storeId;
  let sequence = 0;
  const api = runInNewContext(client, {
    crypto: { randomUUID: () => '00000000-0000-4000-8000-' + String(++sequence).padStart(12, '0') },
    navigator: { onLine: online }, location: { hostname: 'localhost' },
    window: { addEventListener() {} }, setTimeout() {},
    document: {
      getElementById: key => key === 'root' ? root : new Element('div'),
      createElement: tag => new Element(tag), createElementNS: (_, tag) => new Element(tag),
      createTextNode: textContent => ({ textContent }), addEventListener() {},
    },
    localStorage: {
      get length() { return storage.size; }, key: i => [...storage.keys()][i],
      getItem: key => storage.get(key) ?? null,
      setItem(key, value) {
        const row = JSON.parse(value);
        if (row?.changeId && row.body) writes.push(row);
        storage.set(key, value);
      },
      removeItem: key => storage.delete(key),
    },
    async fetch(path, options) {
      if (options.method === 'POST') posts.push({ storeId, path, ...JSON.parse(options.body) });
      if (!online) throw new Error('offline');
      if (path === '/api/state') return { ok: true, json: async () => ({ ...initial, storeId }) };
      if (path === '/api/change') return { ok: true, json: async () => ({ conflict: false, receipt: 'created' }) };
      throw new Error('Unexpected request ' + path);
    },
  });
  await api.boot();
  const { state } = api;
  assert.equal(state.loaded, true);
  assert.equal(state.storeId, storeId);
  assert.equal(state.online, online);

  function control(fid) {
    const element = nodes(root).find(n => n.attrs?.['data-fid'] === fid);
    assert.ok(element && !element.disabled, fid);
    return element;
  }
  function type(name, value) {
    const input = control('f-' + name);
    input.value = value;
    input.dispatchEvent(new Event('input'));
  }
  function compose(order, editId = false) {
    control('nav:know').dispatchEvent(new Event('click'));
    control('new:note').dispatchEvent(new Event('click'));
    const firstId = editId ? 'weekly-draft' : id;
    if (order === 'ID first') type('id', firstId);
    type('title', fields.title);
    if (order === 'title first') type('id', firstId);
    type('project', fields.project);
    type('tags', fields.tags);
    type('body', fields.body);
    if (editId) type('id', id);
  }
  function assertDraft() {
    for (const [name, value] of Object.entries({ id, ...fields })) {
      assert.equal(control('f-' + name).value, value, name);
    }
  }
  async function switchStore(next) {
    storeId = next;
    await api.refreshState();
    assert.equal(state.loadError, null);
    assert.equal(state.storeId, next);
  }
  async function save(path) {
    const input = control('f-id');
    const form = nodes(root).find(n => n.tag === 'form' && nodes(n).includes(input));
    assert.ok(form);
    if (path === 'button') {
      const submitter = control('save');
      // EventTarget lacks the browser's default submit action.
      if (submitter.dispatchEvent(new Event('click', { cancelable: true }))) {
        form.dispatchEvent(Object.assign(new Event('submit', { cancelable: true }), { submitter }));
      }
    } else {
      form.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }),
        { ctrlKey: true, key: 'Enter' }));
    }
    await new Promise(resolve => setImmediate(resolve));
  }
  return { compose, assertDraft, save, switchStore, posts, writes, state };
}

function assertNote(rows) {
  assert.equal(rows.length, 1);
  const [op] = rows;
  assert.equal(op.storeId, initial.storeId);
  assert.equal(op.kind, 'note');
  assert.equal(op.source, 'current');
  assert.equal(op.id, id);
  assert.equal(op.base, 0);
  for (const [name, value] of Object.entries(fields)) assert.equal(op.body[name], value, name);
}

function assertSent(page) {
  assertNote(page.writes);
  assertNote(page.posts);
  assert.equal(page.posts[0].path, '/api/change');
  assert.equal(page.posts[0].changeId, page.writes[0].changeId);
  assert.equal(page.state.queue.length, 0);
}

for (const path of ['button', 'keyboard']) {
  for (const order of ['ID first', 'title first']) {
    test('create note with tags, ' + order + ' via ' + path, async () => {
      const page = await open(new Map());
      page.compose(order);
      await page.save(path);
      assertSent(page);
    });
  }

  test('edited note ID survives cached offline save and restart via ' + path, async () => {
    const storage = new Map();
    await open(storage);
    const page = await open(storage, false);
    page.compose('ID first', true);
    await page.save(path);
    assert.deepEqual(page.posts, []);
    assertNote(page.writes);
    assertNote(page.state.queue);
    const restarted = await open(storage, false);
    assert.deepEqual(restarted.posts, []);
    assertNote(restarted.state.queue);
    const connected = await open(storage);
    assertNote(connected.posts);
    assert.equal(connected.posts[0].changeId, page.writes[0].changeId);
    assert.equal(connected.state.queue.length, 0);
    assert.deepEqual((await open(storage)).posts, []);
  });

  test('edited note ID stays bound to store A across A-B-A via ' + path, async () => {
    const page = await open(new Map());
    page.compose('title first', true);
    await page.switchStore('second');
    await page.save(path);
    assert.deepEqual(page.posts, []);
    assert.deepEqual(page.writes, []);
    assert.equal(page.state.queue.length, 0);
    await page.switchStore(initial.storeId);
    page.assertDraft();
    assert.deepEqual(page.posts, []);
    assert.deepEqual(page.writes, []);
    await page.save(path);
    assertSent(page);
  });
}
