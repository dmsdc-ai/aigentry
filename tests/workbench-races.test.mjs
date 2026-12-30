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
const draft = 'Keep my unsaved text';
const copy = value => JSON.parse(JSON.stringify(value));
const bounded = { timeout: 3000 };

// Same VM, DOM, local storage and timer model as workbench-resume.
async function page(kind = 'task') {
  const original = { source: 'current', kind, id: 'existing', revision: 1,
    body: kind === 'task' ? task : note };
  const storage = new Map();
  const queue = () => [...storage].filter(([key]) => key.startsWith('aigentry.web.queue.'))
    .map(([, value]) => JSON.parse(value));
  const root = new Element('div');
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), {
    hidden: false, visibilityState: 'visible',
    getElementById: key => key === 'root' ? root : new Element('div'),
    createElement: tag => new Element(tag), createElementNS: (_, tag) => new Element(tag),
    createTextNode: textContent => ({ textContent }),
  });
  const service = { store: 'A', records: [original], hold: null };
  const requests = [];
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
    async fetch(path, { method, body }) {
      const storeId = service.store;
      const payload = body && JSON.parse(body);
      requests.push({ method, path, storeId, payload });
      if (method === 'GET' && path === '/api/state') {
        // Freeze the response at dispatch, even if the service changes before delivery.
        const records = copy(service.records);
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
  function control(fid) {
    const el = nodes(root).find(n => n.attrs?.['data-fid'] === fid);
    assert.ok(el && !el.disabled, fid);
    return el;
  }
  const click = fid => control(fid).dispatchEvent(new Event('click'));
  function hide(hidden) {
    document.hidden = hidden;
    document.visibilityState = hidden ? 'hidden' : 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
  }
  const fire = type => window.dispatchEvent(new Event(type));
  await api.boot();
  await settle();
  assert.equal(state.storeId, 'A');
  assert.deepEqual(copy(state.records), [original]);
  requests.length = 0;
  fire('offline');
  const result = await api.submitChange('task', 'other', copy(task),
    { base: 0, title: task.title, fields: Object.keys(task) });
  await settle();
  assert.equal(result.queued, true);
  assert.deepEqual(requests, []);
  const pending = queue();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].storeId, 'A');
  assert.deepEqual(copy(state.queue), pending);
  return { root, control, click, fire, hide, service, state, requests, settle, queue, pending,
    original, writes: () => requests.filter(r => r.method !== 'GET') };
}

test('show before delayed A response requires a fresh B check and retains A edit', bounded, async () => {
  const p = await page();
  let release;
  p.service.hold = new Promise(resolve => { release = resolve; });
  p.fire('focus');
  await p.settle();
  const trace = () => p.requests.map(r => [r.method, r.path, r.storeId]);
  assert.deepEqual(trace(), [['GET', '/api/state', 'A']]);
  p.hide(true);
  p.service.store = 'B';
  p.service.hold = null;
  p.hide(false);
  await p.settle();
  assert.deepEqual(p.writes(), []);
  release();
  await p.settle();
  assert.deepEqual(p.writes(), [], 'obsolete A response authorized a write to B');
  assert.ok(trace().slice(1).some(([method, path, store]) =>
    method === 'GET' && path === '/api/state' && store === 'B'), 'missing post-return GET');
  assert.equal(p.state.storeId, 'B');
  assert.deepEqual(p.queue(), p.pending);
  assert.deepEqual(copy(p.state.queue), p.pending);
});

for (const kind of ['task', 'note']) {
  for (const scenario of ['different store', 'newer revision', 'unchanged']) {
    test(`existing ${kind} draft after focus refresh with ${scenario}`, bounded, async () => {
      const p = await page(kind);
      if (kind === 'note') p.click('nav:know');
      p.click(kind + ':existing');
      const input = p.control('f-title');
      assert.equal(input.value, p.original.body.title);
      input.value = draft;
      input.dispatchEvent(new Event('input'));
      p.control('save');
      const switched = scenario === 'different store';
      const unchanged = scenario === 'unchanged';
      const current = unchanged ? p.original : { ...p.original, revision: switched ? 1 : 2,
        body: { ...p.original.body, title: 'Server edit' } };
      p.service.store = switched ? 'B' : 'A';
      p.service.records = [current];
      p.fire('focus');
      await p.settle();
      assert.equal(p.requests[0]?.path, '/api/state');
      assert.equal(p.state.storeId, p.service.store);
      assert.deepEqual(copy(p.state.records.find(r => r.id === 'existing')), current);
      assert.deepEqual(p.writes().map(r => [r.storeId, r.payload.changeId]),
        switched ? [] : [['A', p.pending[0].changeId]]);
      assert.deepEqual(p.queue(), switched ? p.pending : []);

      // Use the newly rendered form. A guarded editor can disable or remove Save.
      const save = nodes(p.root).find(n => n.attrs?.['data-fid'] === 'save');
      if (unchanged) p.control('save');
      if (save && !save.disabled) {
        const form = nodes(p.root).find(n => n.tag === 'form' && nodes(n).includes(save));
        assert.ok(form);
        form.dispatchEvent(new Event('submit', { cancelable: true }));
        await p.settle();
      }
      const edits = p.writes().filter(r => r.payload.id !== 'other');
      if (switched) {
        assert.deepEqual(p.writes(), [], 'draft sent to another store');
        assert.deepEqual(p.queue(), p.pending);
        p.service.store = 'A';
        p.service.records = [p.original];
        p.fire('online');
        await p.settle();
        assert.equal(p.state.storeId, 'A');
        assert.deepEqual(p.writes().map(r => r.payload.id), ['other']);
      }
      if (unchanged) assert.equal(edits.length, 1);
      assert.ok(edits.length <= 1);
      for (const { storeId, path, payload } of edits) {
        assert.equal(path, '/api/change');
        assert.equal(storeId, 'A');
        assert.equal(payload.base, 1, 'Save silently adopted the newer revision');
        assert.equal(payload.kind, kind);
        assert.equal(payload.id, 'existing');
        assert.equal(payload.body.title, draft);
      }
      // A guarded draft stays editable, or an original-base attempt survives connection loss.
      const saved = p.queue().filter(op => op.id === 'existing');
      if (saved.length) {
        assert.deepEqual(saved.map(op => [op.storeId, op.kind, op.base, op.body.title]),
          [['A', kind, 1, draft]]);
      } else {
        assert.equal(p.control('f-title').value, draft, 'user text lost after refresh');
      }
    });
  }
}
