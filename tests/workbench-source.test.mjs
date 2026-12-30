import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';

const html = readFileSync(new URL('../apps/web/index.html', import.meta.url), 'utf8');
const start = html.indexOf('(() => {', html.indexOf('<script>'));
const end = html.indexOf('boot().catch(', start);
if (start < 0 || end <= start) throw new Error("Cannot load inline workbench");
const client = html.slice(start, end) + 'return { boot, state, refreshState, pGet }; })()';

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

// web-api.test.mjs normalizes current "#642.2" and legacy 642.2 to the same ID.
// Exercise the same collision for notes, with equal revisions and distinct text.
const records = ['current', 'legacy'].flatMap(source =>
  ['task', 'note'].map(kind => {
    const title = source + ' ' + kind;
    const text = title + ' original';
    const fields = kind === 'task' ? { status: 'todo', priority: 'mid', note: text }
      : { tags: [], body: text };
    return { source, kind, id: '642.2', revision: 1, body: { title, project: 'demo', ...fields } };
  }));
const copy = value => JSON.parse(JSON.stringify(value));
const get = ['GET', '/api/state'];

function elements(node) {
  return node instanceof Element ? [node, ...node.children.flatMap(elements)] : [];
}

async function page() {
  const storage = new Map();
  const service = { records };
  const requests = [];
  const root = new Element('div');
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), {
    hidden: false, visibilityState: 'visible',
    getElementById: key => key === 'root' ? root : new Element('div'),
    createElement: tag => new Element(tag), createElementNS: (_, tag) => new Element(tag),
    createTextNode: textContent => ({ textContent }),
  });
  const timers = new Map();
  let sequence = 0;
  let timer = 0;
  const api = runInNewContext(client, {
    window, document, navigator: Object.freeze({ onLine: true }), location: { hostname: 'localhost' },
    crypto: { randomUUID: () => '00000000-0000-4000-8000-' + String(++sequence).padStart(12, '0') },
    setTimeout(fn, delay = 0) { timers.set(++timer, { fn, delay }); return timer; },
    clearTimeout(id) { timers.delete(id); },
    localStorage: {
      get length() { return storage.size; }, key: i => [...storage.keys()][i],
      getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },

    async fetch(path, { method }) {
      requests.push([method, path]);
      // Observe dispatch without fabricating acknowledgements or committing data.
      if (method !== 'GET' || path !== '/api/state') throw new TypeError('connection lost');
      return { ok: true, json: async () => copy({
        schemaVersion: 1, slots: service.records.length, storeId: 'local',
        records: service.records, conflicts: [], hosts: [], sessions: [], devices: [],
        capabilities: { sessions: false },
      }) };
    },
  });
  const { state } = api;
  // Drain VM promise chains and scheduled callbacks without a wall-clock sleep.
  async function settle() {
    for (let i = 0; i < 32; i++) {
      await turn();
      if (!timers.size) return;
      const [id, job] = [...timers].sort((a, b) => a[1].delay - b[1].delay)[0];
      timers.delete(id);
      job.fn();
    }
    assert.fail('workbench timers did not settle');
  }

  await api.boot();
  await settle();
  assert.deepEqual(requests, [get]);
  assert.deepEqual(copy(state.records), records);
  function fid(id) {
    const matches = elements(root).filter(el => el.attrs['data-fid'] === id);
    assert.equal(matches.length, 1, id);
    return matches[0];
  }
  const rows = () => elements(root).filter(el => el.className === 'row-item');
  function select(title) {
    const list = rows();
    assert.equal(list.length, 2);
    const matches = list.filter(row => row.textContent.includes(title));
    assert.equal(matches.length, 1, title);
    matches[0].dispatchEvent(new Event('click'));
  }
  function checkReads(count) {
    assert.deepEqual(requests, Array(count).fill(get));
    assert.equal(state.queue.length, 0);
    assert.equal([...storage.keys()].some(key => key.startsWith('aigentry.web.queue.')), false);
  }
  return { api, service, fid, rows, select, checkReads };
}

for (const kind of ['task', 'note']) {
  const current = 'current ' + kind;
  const legacy = 'legacy ' + kind;
  async function openList() {
    const p = await page();
    if (kind === 'note') p.fid('nav:know').dispatchEvent(new Event('click'));
    return p;
  }

  test(kind + ' selects exactly one source for 642.2 on each click', async () => {
    const p = await openList();
    for (const title of [current, legacy, current]) {
      p.select(title);
      const active = p.rows().filter(row => row.attrs['aria-current'] === 'true');
      assert.equal(active.length, 1, title);
      assert.ok(active[0].textContent.includes(title), title);
    }
    p.checkReads(1);
  });

  test(kind + ' shows each source’s own heading and text after a refresh', async () => {
    const p = await openList();
    const field = kind === 'task' ? 'note' : 'body';
    p.select(legacy);
    const latest = records.map(row => row.kind !== kind ? row : {
      ...row, revision: 2, body: { ...row.body, [field]: row.body.title + ' updated' },
    });
    p.service.records = latest;
    await p.api.refreshState();
    assert.deepEqual(copy(p.api.state.records), latest);
    assert.equal(p.fid('detail-head').textContent, legacy);
    assert.equal(p.fid('f-' + field).value, legacy + ' updated');
    for (const title of [current, legacy]) {
      p.select(title);
      assert.equal(p.fid('detail-head').textContent, title);
      assert.equal(p.fid('f-' + field).value, title + ' updated');
    }
    p.checkReads(2);
  });

  test(kind + ' keeps the current draft out of the read-only legacy form and restores it', async () => {
    const p = await openList();
    p.select(current);
    const input = p.fid('f-title');
    assert.equal(input.value, current);
    assert.ok(!input.disabled);
    input.value = 'unsaved ' + kind;
    input.dispatchEvent(new Event('input'));
    p.select(legacy);
    assert.equal(p.fid('f-title').value, legacy);
    assert.equal(p.fid('f-title').disabled, true);
    assert.equal(p.fid('save').disabled, true);
    p.select(current);
    assert.equal(p.fid('f-title').value, 'unsaved ' + kind);
    assert.ok(!p.fid('f-title').disabled);
    assert.equal(p.fid('save').disabled, false);
    p.checkReads(1);
  });
}

for (const source of ['current', 'legacy']) {
  test('rejects a repeated ' + source + ' task head before display or cache replacement', async () => {
    const p = await page();
    const cached = async () => copy(await p.api.pGet('cache', 'state:local'));
    const before = await cached();
    assert.deepEqual(before.data.records, records);
    p.select('current task');
    const duplicate = records.find(row => row.kind === 'task' && row.source === source);
    p.service.records = [...records, copy(duplicate)];
    await p.api.refreshState();
    p.checkReads(2);
    assert.ok(p.api.state.loadError);
    assert.deepEqual(copy(p.api.state.records), records);
    assert.equal(p.rows().length, 2);
    assert.equal(p.fid('detail-head').textContent, 'current task');
    assert.deepEqual(await cached(), before);
  });
}
