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
const rival = { ...context('QuxGizmo', 'd0001', 'Use remote reminders'), revision: 3 };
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
  const api = runInNewContext(client, {
    crypto: { randomUUID: () => changeId },
    navigator: { onLine: !!snapshot }, location: { hostname: 'offline.invalid' },
    window: { addEventListener() {} }, setTimeout() {},
    document: {
      getElementById: id => id === 'root' ? root : new Element('div'),
      createElement: tag => new Element(tag), createElementNS: (_, tag) => new Element(tag),
      createTextNode: textContent => ({ textContent }), addEventListener() {},
    },
    localStorage: {
      get length() { return storage.size; }, key: i => [...storage.keys()][i],
      getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    async fetch(path, options) {
      const request = options.method + ' ' + path;
      requests.push(request);
      if (request === 'GET /api/state' && snapshot) {
        return { ok: true, json: async () => structuredClone(snapshot) };
      }
      if (request === 'POST /api/change' && ack) {
        requests.push(JSON.parse(options.body));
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
  function checkOther() {
    type('project', 'Calendar');
    assert.ok(preview('Calendar').includes(other.body.body));
    type('project', 'QuxGizmo');
  }
  async function refresh(data) {
    snapshot = data;
    await api.refreshState();
    assert.equal(state.loadError, null);
    assert.equal(state.storeId, data.storeId);
  }
  return { ...api, startDraft, preview, checkOther, refresh, requests };
}

async function restart(conflict) {
  const storage = new Map();
  const seed = await open(storage, initial);
  seed.startDraft();
  assert.ok(seed.preview().includes(qux.body.body));

  const offline = await open(storage);
  offline.startDraft();
  assert.ok(offline.preview().includes(qux.body.body));
  const result = await offline.submitChange('note', qux.id, edited.body, { base: qux.revision });
  assert.equal(result.queued, true);
  assert.equal(offline.preview(), '');

  // Reload the persisted queue. Only the change endpoint is reachable.
  const sender = await open(storage, null, acknowledgement(conflict));
  assert.equal(sender.state.queue.length, 1);
  const outcome = await sender.flush();
  assert.deepEqual(sender.requests, ['GET /api/state', 'POST /api/change',
    { changeId, source: 'current', kind: 'note', id: qux.id, base: 2, body: edited.body },
    'GET /api/state']);
  assert.equal(outcome.sent, 1);
  assert.equal(outcome.conflicted, conflict);
  assert.ok(sender.state.loadError);
  assert.equal(sender.state.queue.length, 0);
  sender.startDraft();
  assert.equal(sender.preview(), '');

  const page = await open(storage);
  assert.equal(page.state.queue.length, 0);
  page.startDraft();
  const stale = page.preview();
  page.checkOther();
  assert.equal(page.preview(), stale);

  if (conflict) {
    const collision = { slot: 5, changeId, source: 'current', kind: 'note', id: qux.id,
      base: 2, head: 3, body: edited.body };
    await page.refresh({ ...initial, slots: 5, records: [other, rival], conflicts: [collision] });
    assert.equal(page.preview(), '');
    page.checkOther();
  }
  await page.refresh({ ...initial, slots: conflict ? 6 : 4,
    records: [other, conflict ? { ...edited, revision: 4 } : edited] });
  assert.ok(page.preview().includes(edited.body.body));
  assert.ok(!page.preview().includes(qux.body.body));
  return stale;
}

test('acknowledged context edits stay hidden across a failed refresh and offline restart', async t => {
  const previews = { success: await restart(false), conflict: await restart(true) };
  const stale = Object.entries(previews).filter(([, text]) => text.includes(qux.body.body));
  t.diagnostic('Stale QuxGizmo previews after offline restart: ' + stale.length + '/2 (' +
    (stale.map(([name]) => name).join(', ') || 'none') + ')');
  assert.equal(stale.length, 0);
  assert.deepEqual(previews, { success: '', conflict: '' });
});

test('a task draft survives a store switch without borrowing same-name context', async () => {
  const page = await open(new Map(), initial);
  page.startDraft();
  assert.ok(page.preview().includes(qux.body.body));
  await page.refresh({ ...initial, storeId: 'second', slots: 4, records: [other, rival] });
  assert.ok(page.state.records.some(row => row.body.body === rival.body.body));
  assert.equal(page.preview(), '');
});
