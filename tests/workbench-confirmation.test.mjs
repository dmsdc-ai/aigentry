import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';

const html = readFileSync(new URL('../apps/web/index.html', import.meta.url), 'utf8');
const task = { source: 'current', kind: 'task', id: 'packed', revision: 1,
  body: { title: 'Pack', project: 'demo', status: 'todo', priority: 'mid', note: '' } };
const payload = { changeId: 'edit-a', source: task.source, kind: task.kind, id: task.id,
  base: 1, body: { ...task.body, title: 'Local edit' } };
const prefix = 'aigentry.web.queue.';
function makeDOM() {
  const document = Object.assign(new EventTarget(), { hidden: false, visibilityState: 'visible', activeElement: null });
  class Element extends EventTarget {
    constructor(tag) {
      super();
      this.tagName = tag.toUpperCase();
      this.attrs = {};
      this.dataset = {};
      this.children = [];
      this.scrollTop = this.selectionStart = this.selectionEnd = 0;
      this.disabled = false;
    }
    setAttribute(name, value) {
      this.attrs[name] = value;
      if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value;
    }
    getAttribute(name) { return this.attrs[name] ?? null; }
    appendChild(child) { this.children.push(child); child.parentElement = this; }
    remove() {
      const parent = this.parentElement;
      if (parent) parent.children = parent.children.filter(child => child !== this);
      this.parentElement = null;
    }
    replaceChildren(...children) {
      if (document.activeElement !== this && this.contains(document.activeElement)) document.activeElement = null;
      for (const child of this.children) child.parentElement = null;
      this.children = [];
      for (const child of children) this.appendChild(child);
    }
    contains(node) {
      for (let current = node; current; current = current.parentElement) if (current === this) return true;
      return false;
    }
    querySelectorAll(selector) {
      const result = [];
      for (const child of this.children) {
        if (!(child instanceof Element)) continue;
        if (selector === '*' || (selector.startsWith('[') && child.getAttribute(selector.slice(1, -1)) !== null))
          result.push(child);
        result.push(...child.querySelectorAll(selector));
      }
      return result;
    }
    focus() { if (!this.disabled && root.contains(this)) document.activeElement = this; }
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
    get textContent() { return this.children.map(child => child.textContent).join(''); }
    set textContent(textContent) { this.replaceChildren({ textContent }); }
  }
  const root = new Element('div');
  const live = new Element('div');
  const toasts = new Element('div');
  document.getElementById = id => ({ root, live, toasts })[id] ?? root.querySelectorAll('*').find(el => el.attrs.id === id);
  document.createElement = tag => new Element(tag);
  document.createElementNS = (_, tag) => new Element(tag);
  document.createTextNode = textContent => ({ textContent });
  function field(id) {
    const node = root.querySelectorAll('[data-fid]').find(el => el.dataset.fid === id);
    assert.ok(node, 'missing control ' + id);
    return node;
  }
  function click(id) {
    const node = field(id);
    assert.equal(node.disabled, false, id);
    node.focus();
    node.dispatchEvent(new Event('click'));
  }
  return { root, document, live, field, click };
}

const start = html.indexOf('(() => {', html.indexOf('<script>'));
const end = html.indexOf('boot().catch(', start);
assert.ok(start >= 0 && end > start);
const client = html.slice(start, end) + `
  const read = pGet;
  pGet = async (...args) => {
    const snapshot = await read(...args);
    if (args[0] === 'queue') await pause('queue');
    return snapshot;
  };
  return { boot, state, goView, submitChange, flush, setOnline };
})()`;

const key = prefix + payload.changeId;
const retry = 'q:retry:1';
const manual = ['top:online', 'conn'];
const row = { ...payload, storeId: 'A', seq: 1, at: 1, slot: null,
  fields: ['title'], title: payload.body.title, fatal: '', inflight: false };
const get = 'GET /api/state';
const post = 'POST /api/change';

async function page(control, { storage = new Map(), offline = false, volatile = false } = {}) {
  const { document, click } = makeDOM();
  // The change endpoint remains reachable even if the state endpoint fails.
  const navigator = { onLine: true };
  if (control && !volatile) storage.set(key, JSON.stringify({
    ...row, fatal: control === retry ? 'rejected' : '',
  }));
  const requests = [], posts = [], writes = [];
  const queue = () => [...storage].filter(([name]) => name.startsWith(prefix));
  let gate, serial = 0, record = task;
  function pause(stage) {
    if (gate?.stage !== stage || gate.entered) return;
    gate.entered = true;
    return gate.wait;
  }
  const api = runInNewContext(client, {
    document, window: Object.assign(new EventTarget(), { document }), navigator, pause,
    location: { hostname: 'localhost' }, setTimeout() {}, clearTimeout() {},
    crypto: { randomUUID: () => '00000000-0000-4000-8000-' + String(++serial).padStart(12, '0') },
    localStorage: {
      get length() { return storage.size; }, key: i => [...storage.keys()][i],
      getItem: name => storage.get(name) ?? null,
      setItem(name, value) {
        if (name.startsWith(prefix)) {
          if (volatile) throw new Error('queue quota exceeded');
          writes.push(['put', name, value]);
        }
        storage.set(name, value);
      },
      removeItem(name) {
        if (name.startsWith(prefix)) writes.push(['remove', name]);
        storage.delete(name);
      },
    },
    async fetch(path, { method, body }) {
      const request = method + ' ' + path;
      requests.push(request);
      if (method === 'POST') posts.push([path, JSON.parse(body)]);
      if (request === get) {
        await pause('confirmation');
        if (offline) throw new Error('state unavailable');
        return { ok: true, json: async () => structuredClone({ schemaVersion: 1, slots: record.revision,
          storeId: 'A', records: [record], conflicts: [], hosts: [], sessions: [], devices: [],
          capabilities: { sessions: false } }) };
      }
      if (request !== post) throw new Error(request);
      record = { ...task, revision: 2, body: posts.at(-1)[1].body };
      return { ok: true, json: async () => ({ conflict: false, receipt: 'applied' }) };
    },
  });
  // Boot without Web Locks so the seeded edit waits for explicit input.
  await api.boot();
  assert.deepEqual(requests, [get]);
  assert.equal(api.state.storeId, 'A');
  requests.length = 0;
  if (volatile) {
    api.setOnline(false);
    const result = await api.submitChange('task', task.id, payload.body, { base: 1 });
    assert.equal(result.queued, true);
    assert.deepEqual(queue(), []);
    api.setOnline(true);
  }
  if (control) {
    api.goView('sync');
    assert.equal(api.state.queue.length, 1);
  }
  writes.length = 0;
  // If the client coordinates access, let the peer finish before lock grant.
  // Otherwise hold the first completed asynchronous queue read before use.
  navigator.locks = { async request(name, ...args) {
    if (name.startsWith('aigentry.web.queue')) await pause('queue');
    return args.at(-1)({ name });
  } };
  async function begin(stage) {
    let release;
    gate = { stage, wait: new Promise(resolve => { release = resolve; }) };
    click(control);
    await turn();
    assert.ok(gate.entered, control + ' did not wait for ' + stage);
    assert.deepEqual(posts, []);
    assert.deepEqual(writes, []);
    return async () => { release(); await turn(); };
  }
  function acknowledged(expected, order) {
    assert.deepEqual(posts, [['/api/change', expected]]);
    assert.deepEqual(requests, order);
    assert.equal(api.state.queue.length, 0);
    assert.deepEqual(queue(), []);
  }
  return { api, storage, queue, posts, writes, begin, acknowledged };
}

for (const control of [...manual, retry]) {
  const stages = control === retry ? ['queue'] : ['confirmation', 'queue'];
  for (const stage of stages) {
    for (const action of ['cancel', 'replace']) {
      test(control + ' during ' + stage + ' respects peer ' + action, async () => {
        const p = await page(control);
        const resume = await p.begin(stage);
        const saved = JSON.parse(p.storage.get(key));
        if (action === 'cancel') p.storage.delete(key);
        else p.storage.set(key, JSON.stringify({ ...saved, body: { ...saved.body, title: 'Peer edit' } }));
        const expected = p.queue();
        await resume();
        assert.deepEqual({ posts: p.posts, writes: p.writes, queue: p.queue() },
          { posts: [], writes: [], queue: expected });
      });
    }
  }

  test(control + ' sends one unchanged edit and retires it after ACK', async () => {
    const p = await page(control);
    const resume = await p.begin('queue');
    await resume();
    p.acknowledged(payload, control === retry ? [post, get] : [get, post, get]);
  });
}

for (const control of manual) {
  test(control + ' explicitly sends a memory-only edit after queue storage fails', async () => {
    const p = await page(control, { volatile: true });
    const changeId = p.api.state.queue[0].changeId;
    const resume = await p.begin('confirmation');
    await resume();
    p.acknowledged({ ...payload, changeId }, [get, post, get]);
  });
}

test('explicit flush after cached restart still recovers when the state read fails', async () => {
  const { storage } = await page();
  storage.set(key, JSON.stringify(row));
  const p = await page(null, { storage, offline: true });
  assert.equal(p.api.state.queue.length, 1);
  const result = await p.api.flush();
  assert.equal(result.sent, 1);
  p.acknowledged(payload, [post, get]);
});
