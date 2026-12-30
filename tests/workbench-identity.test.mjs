import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';

const html = readFileSync(new URL('../apps/web/index.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
assert.ok(script, 'inline workbench script');
const task = { source: 'current', kind: 'task', id: 'packed', revision: 1,
  body: { title: 'Pack', project: 'demo', status: 'todo', priority: 'mid', note: '' } };
const note = { source: 'current', kind: 'note', id: 'packing', revision: 1,
  body: { title: 'Checklist', project: 'demo', tags: [], body: 'Shoes' } };
const latest = [
  { ...task, revision: 2, body: { ...task.body, title: 'Packed' } },
  { ...note, revision: 2, body: { ...note.body, body: 'Shoes and socks' } },
];
const payload = { changeId: 'edit-a', source: task.source, kind: task.kind, id: task.id,
  base: 1, body: { ...task.body, title: 'Local edit' } };
const prefix = 'aigentry.web.queue.';
const seed = [prefix + payload.changeId, JSON.stringify({ ...payload, storeId: 'A',
  seq: 1, at: 1, slot: null, fields: ['title'], title: 'Local edit', fatal: '', inflight: false })];
const get = ['GET', '/api/state'];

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

async function page(pending = false) {
  const dom = makeDOM();
  const { document } = dom;
  // A browser without Web Locks defers automatic replay to the manual controls.
  const window = Object.assign(new EventTarget(), { document });
  const storage = new Map(pending ? [seed] : []);
  const mutations = [];
  const requests = [];
  const service = { storeId: 'A', records: [task, note], conflicts: [] };
  const timers = new Map();
  let serial = 0;
  runInNewContext(script, {
    document, window, navigator: { onLine: true }, location: { hostname: 'localhost' },
    crypto: { randomUUID: () => '00000000-0000-4000-8000-' + String(++serial).padStart(12, '0') },
    setTimeout(fn, delay = 0) { timers.set(++serial, { fn, delay }); return serial; },
    clearTimeout(id) { timers.delete(id); },
    localStorage: {
      get length() { return storage.size; }, key: i => [...storage.keys()][i],
      getItem: key => storage.get(key) ?? null,
      setItem(key, value) {
        if (key.startsWith(prefix)) mutations.push(['set', key]);
        storage.set(key, value);
      },
      removeItem(key) {
        if (key.startsWith(prefix)) mutations.push(['remove', key]);
        storage.delete(key);
      },
    },
    async fetch(path, { method, body }) {
      requests.push([method, path, ...(body ? [body] : [])]);
      // Observe dispatch only. Never fabricate an acknowledgement.
      if (method !== 'GET' || path !== '/api/state') throw new TypeError('transport unavailable');
      const { storeId, records, conflicts, failure, gate } = service;
      if (gate) await gate;
      if (failure === 'network') throw new TypeError('disconnected');
      if (failure === 'http') return { ok: false, status: 503, json: async () => ({ error: 'unavailable' }) };
      return { ok: true, json: async () => structuredClone({ schemaVersion: 1, slots: records.length + conflicts.length,
        storeId, records, conflicts, hosts: [], sessions: [], devices: [], capabilities: { sessions: false } }) };
    },
  });
  async function settle() {
    for (let i = 0; i < 32; i++) {
      await turn();
      if (!timers.size) return;
      const [id, job] = [...timers].sort((a, b) => a[1].delay - b[1].delay)[0];
      timers.delete(id);
      job.fn();
    }
    assert.fail('timers did not settle');
  }
  function check(expected) {
    assert.deepEqual(requests, expected);
    assert.deepEqual([...storage].filter(([key]) => key.startsWith(prefix)), pending ? [seed] : []);
    assert.deepEqual(mutations, []);
  }
  function hold() {
    let release;
    service.gate = new Promise(resolve => { release = resolve; });
    return () => { service.gate = null; release(); };
  }
  function fire(type) {
    if (type === 'hide' || type === 'show') {
      document.hidden = type === 'hide';
      document.visibilityState = document.hidden ? 'hidden' : 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
    } else window.dispatchEvent(new Event(type));
  }
  await settle();
  check([get]);
  assert.equal(dom.field('f-title').value, task.body.title);
  assert.ok(dom.root.textContent.includes('저장소 A'));
  requests.length = 0;
  return { ...dom, service, requests, settle, check, hold, fire };
}

for (const control of ['top:online', 'conn']) {
  for (const scenario of ['network', 'http', 'invalid row', 'superseded', 'valid B']) {
    test(control + ' preserves A through ' + scenario + ' and sends only after fresh A', async () => {
      const p = await page(true);
      if (control === 'conn') p.click('nav:sync');
      Object.assign(p.service, { storeId: 'B', records: latest, failure: scenario });
      if (scenario === 'invalid row') p.service.records = [latest[0], { ...note, revision: 0 }];
      const release = p.hold();
      p.click(control);
      await p.settle();
      p.check([get]);
      const reads = [get];
      if (scenario === 'superseded') {
        // A newer failed read leaves cached A visible when the older B read resolves.
        Object.assign(p.service, { gate: null, failure: 'http' });
        p.fire('online');
        await p.settle();
        reads.push(get);
        p.check(reads);
      }
      release();
      await p.settle();
      p.check(reads);
      assert.ok(p.root.textContent.includes('저장소 ' + (scenario === 'valid B' ? 'B' : 'A')));
      assert.ok(p.field('top:queue'));

      Object.assign(p.service, { storeId: 'A', records: [task, note], failure: null });
      const confirm = p.hold();
      p.click(control);
      await p.settle();
      reads.push(get);
      p.check(reads);
      confirm();
      await p.settle();
      assert.deepEqual(p.requests.slice(0, reads.length), reads);
      assert.equal(p.requests.length, reads.length + 1);
      const [method, path, body] = p.requests.at(-1);
      assert.deepEqual([method, path], ['POST', '/api/change']);
      assert.deepEqual(JSON.parse(body), payload);
    });
  }
}

const paths = [['hide', 'show'], ['pagehide', 'pageshow']];
for (const [leave, resume] of paths) {
  test(resume + ' refreshes the active task and note displays', async t => {
    const observed = [];
    for (const kind of ['task', 'note']) {
      const p = await page();
      if (kind === 'note') p.click('nav:know');
      const id = kind === 'task' ? 'f-title' : 'f-body';
      const before = kind === 'task' ? task.body.title : note.body.body;
      assert.equal(p.field(id).value, before);
      p.fire(leave);
      p.service.records = latest;
      p.fire('focus');
      await p.settle();
      p.check([]);
      assert.equal(p.field(id).value, before);
      p.fire(resume);
      await p.settle();
      observed.push(p.field(id).value);
      p.check([get]);
    }
    const expected = [latest[0].body.title, latest[1].body.body];
    const stale = observed.filter((value, i) => value !== expected[i]).length;
    t.diagnostic(resume + ' stale active displays ' + stale + '/2');
    assert.deepEqual(observed, expected);
  });

  for (const scenario of ['same task', 'removed task', 'same ID in B', 'conflict', 'stale Save']) {
    test(resume + ' restores focus by identity for ' + scenario, async () => {
      const p = await page();
      const detail = () => p.root.querySelectorAll('[data-scroll]').find(el => el.contains(p.field('f-title')));
      const title = p.field('f-title');
      title.focus();
      title.setSelectionRange(1, 3);
      detail().scrollTop = 73;
      if (scenario === 'stale Save') {
        title.value = 'My draft';
        title.dispatchEvent(new Event('input'));
        assert.equal(p.field('save').disabled, false);
        p.field('save').focus();
      }
      assert.equal(p.document.activeElement, scenario === 'stale Save' ? p.field('save') : title);
      const priorMessage = p.live.textContent;
      p.fire(leave);
      p.service.records = latest;
      if (scenario === 'removed task') p.service.records = [{ ...latest[0], id: 'other' }, latest[1]];
      if (scenario === 'same ID in B') p.service.storeId = 'B';
      if (scenario === 'conflict') p.service.conflicts = [{ ...task, slot: 3, base: 1, head: 2, changeId: 'other-edit' }];
      p.fire(resume);
      await p.settle();
      p.check([get]);
      assert.equal(p.field('detail-head').textContent, 'Packed');
      const current = p.field('f-title');
      assert.equal(current.value, scenario === 'stale Save' ? 'My draft' : 'Packed');
      if (scenario === 'same task') {
        assert.equal(p.document.activeElement, current);
        assert.deepEqual([current.selectionStart, current.selectionEnd, detail().scrollTop], [1, 3, 73]);
      } else if (scenario === 'conflict' || scenario === 'stale Save') {
        const disabled = scenario === 'conflict' ? current : p.field('save');
        assert.equal(disabled.disabled, true);
        assert.ok(p.root.contains(p.document.activeElement), 'focus must stay on an attached control or heading');
        assert.equal(p.document.activeElement.disabled, false);
      } else {
        assert.ok(p.root.textContent.includes('저장소 ' + p.service.storeId));
        assert.equal(p.document.activeElement, p.field('detail-head'));
        assert.notDeepEqual([current.selectionStart, current.selectionEnd], [1, 3]);
        assert.equal(detail().scrollTop, 0);
        assert.ok(p.live.textContent.trim() && p.live.textContent !== priorMessage, 'announce replacement');
      }
    });
  }
}

test('overlapping lifecycle signals coalesce and settled focus does not reread', async () => {
  const p = await page();
  for (const signal of ['pageshow', 'focus', 'hide', 'pagehide', 'pageshow', 'focus']) {
    p.fire(signal);
    await p.settle();
    p.check([]);
  }
  p.service.records = latest;
  const release = p.hold();
  for (const signal of ['show', 'focus', 'pageshow', 'focus']) {
    p.fire(signal);
    await p.settle();
    p.check([get]);
    assert.equal(p.field('f-title').value, 'Pack');
  }
  release();
  await p.settle();
  p.fire('pageshow');
  p.fire('focus');
  await p.settle();
  p.check([get]);
  assert.equal(p.field('f-title').value, 'Packed');
});
