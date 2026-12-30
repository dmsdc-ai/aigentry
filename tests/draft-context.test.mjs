import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { contextNoteRecord, projectContext } from '../modules/knowledge/context.mjs';

function context(project, id, summary) {
  const decisions = [{ id, revision: 1, date: '2026-12-15', project, source: 'plan-v2', summary }];
  return { ...contextNoteRecord(projectContext({ version: 1, project, decisions })), revision: 2 };
}
const qux = context('QuxGizmo', 'd0001', 'Use local reminders');
const other = context('Calendar', 'd0002', 'Use weekly calendars');
const ordinary = { kind: 'note', source: 'current', id: 'memo', revision: 1,
  body: { project: 'QuxGizmo', title: 'Ordinary memo', tags: 'memo', body: 'Ordinary text' } };
const records = [ordinary, other, qux];
const title = 'Unsaved reminder';

const html = readFileSync(new URL('../apps/web/index.html', import.meta.url), 'utf8');
const start = html.indexOf('(() => {', html.indexOf('<script>'));
const end = html.indexOf('boot().catch(', start);
assert.ok(start >= 0 && end > start);
const client = html.slice(start, end) + 'return { boot, state }; })()';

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

async function draft(storage, snapshot) {
  const root = new Element('div');
  const requests = [];
  const { boot, state } = runInNewContext(client, {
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
      requests.push([options.method, path]);
      if (!snapshot || options.method !== 'GET' || path !== '/api/state') throw new Error('offline');
      return { ok: true, json: async () => structuredClone(snapshot) };
    },
  });
  await boot();
  assert.equal(state.loaded, true);
  assert.equal(state.online, !!snapshot);
  const before = JSON.stringify(state.records);
  const button = label => nodes(root).find(n => n.tag === 'button' && n.textContent.startsWith(label));
  const field = name => nodes(root).find(n => n.attrs?.id === 'f-' + name);
  function type(name, value) {
    const input = field(name);
    assert.ok(input && !input.disabled, name);
    input.value = value;
    input.dispatchEvent(new Event('input'));
  }
  button('QuxGizmo').dispatchEvent(new Event('click'));
  button('새 작업').dispatchEvent(new Event('click'));
  assert.equal(field('project').value, 'QuxGizmo');
  type('title', title);
  async function inspect(project) {
    await nextTurn();
    assert.equal(field('title')?.value, title);
    assert.equal(field('project')?.value, project);
    assert.equal(field('note')?.value, '');
    assert.equal(JSON.stringify(state.records), before);
    assert.equal(state.queue.length, 0);
    assert.deepEqual(requests, [['GET', '/api/state']]);
    const sections = nodes(root).filter(n => n.attrs?.['aria-label'] === '컨텍스트 지식');
    assert.ok(sections.length <= 1);
    const panel = sections.flatMap(nodes);
    assert.ok(!panel.some(n => n.checked || n.attrs?.['data-fid']?.startsWith('kn:')));
    return panel.filter(n => n.tag === 'details' && !n.textContent.includes('지식 선택'));
  }
  return { inspect, change: project => type('project', project) };
}

async function preview(page, note) {
  const controls = await page.inspect(note.body.project);
  assert.equal(controls.length, 1);
  const [control] = controls;
  const summary = control.children.find(n => n.tag === 'summary');
  assert.ok(summary?.textContent.trim());
  assert.ok(control.children.some(n => n !== summary && n.textContent.includes(note.body.body)));
  assert.doesNotMatch(control.textContent, /승인됨|승인된|검증됨|신뢰됨|\b(approved|trusted|verified)\b/i);
  for (const excluded of records.filter(row => row !== note)) {
    assert.ok(!control.textContent.includes(excluded.body.body));
  }
  assert.ok(!nodes(control).some(n => ['a', 'button', 'input', 'textarea', 'select'].includes(n.tag)
    || n.attrs?.contenteditable === 'true'));
  summary.dispatchEvent(new Event('click'));
  control.open = true;
  control.dispatchEvent(new Event('toggle'));
  await page.inspect(note.body.project);
}

test('new task previews local project context before saving, including a cold offline restart', async t => {
  assert.equal(qux.id, 'work-context-quxgizmo');
  const data = { schemaVersion: 1, slots: 3, storeId: 'local', records, conflicts: [],
    hosts: [], sessions: [], devices: [], capabilities: { sessions: false } };
  const storage = new Map();
  const fresh = await draft(storage, data);
  const offline = await draft(storage);
  const pages = [fresh, offline];
  const initial = await Promise.all(pages.map(page => page.inspect('QuxGizmo')));
  const misses = initial.filter(group => !group.some(n =>
    n.children.some(child => child.tag === 'summary' && child.textContent.trim()) &&
    n.textContent.includes(qux.body.body))).length;
  t.diagnostic('Missing QuxGizmo previews before first save: ' + misses + '/2');
  assert.equal(misses, 0);

  for (const page of pages) {
    await preview(page, qux);
    page.change('Calendar');
    await preview(page, other);
    for (const project of ['', 'Unknown']) {
      page.change(project);
      assert.equal((await page.inspect(project)).length, 0);
    }
    page.change('QuxGizmo');
    await preview(page, qux);
  }
  const conflict = { kind: 'note', id: qux.id, source: 'current', slot: 1,
    changeId: 'collision', base: 1, head: 2, body: { ...qux.body, body: 'Conflicting text' } };
  for (const variant of [
    { records: [ordinary, other] },
    { conflicts: [conflict] },
    { records: [ordinary, other, { ...qux, body: { ...qux.body, project: 'Calendar' } }] },
  ]) {
    const page = await draft(new Map(), { ...data, ...variant });
    assert.equal((await page.inspect('QuxGizmo')).length, 0);
  }
});
