import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = process.env.WORKBENCH_ROOT || join(import.meta.dirname, '..');
const filename = join(root, 'apps/obsidian-plugin/main.js');
const source = readFileSync(filename, 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));

function state(prefix) {
  const records = ['Amber', 'Cobalt', 'Jade'].map((color, i) => ({
    source: 'current', kind: 'task', id: String(9101 + i), revision: 1,
    body: { title: prefix + color, project: 'Fixture', status: 'doing',
      priority: 'high', note: prefix + 'detail-' + i },
  }));
  return { schemaVersion: 1, slots: 3, records, conflicts: [], sessions: [],
    hosts: [], devices: [], capabilities: { sessions: false }, storeId: 'fixture' };
}

// Only attached, exposed DOM descendants count. No frame document or HTML execution.
class Element extends EventTarget {
  children = [];
  dataset = {};
  style = {};
  attrs = {};
  text = '';
  constructor(tag, width, doc) {
    super();
    this.ownerDocument = doc;
    this.tag = tag;
    this.tagName = tag.toUpperCase();
    this.nodeType = tag === '#text' ? 3 : 1;
    this.className = '';
    this.clientWidth = this.offsetWidth = width;
    if (tag === 'iframe') this.contentWindow = {
      get location() { throw new Error('Opaque blocked document'); },
    };
  }
  addClass(name) { this.toggleClass(name, true); }
  toggleClass(name, active) {
    const names = new Set(this.className.split(/\s+/).filter(Boolean));
    if (active) names.add(name);
    else names.delete(name);
    this.className = [...names].join(' ');
  }
  setAttr(key, value) {
    this.attrs[key] = String(value);
    if (key === 'class') this.className = String(value);
    if (key.startsWith('data-')) {
      this.dataset[key.slice(5).replace(/-(.)/g, (_, c) => c.toUpperCase())] = String(value);
    }
  }
  getAttribute(key) { return key === 'class' ? this.className : this.attrs[key] ?? null; }
  get isConnected() { return !!this.ownerDocument?.body?.contains(this); }
  contains(node) { return this.all().includes(node); }
  querySelectorAll(selector) {
    return this.all().slice(1).filter(el => {
      if (selector.startsWith('.')) return el.className.split(/\s+/).includes(selector.slice(1));
      if (/^\[[\w-]+\]$/.test(selector)) return selector.slice(1, -1) in el.attrs;
      throw new Error('Unsupported host selector ' + selector);
    });
  }
  focus() { if (!this.disabled) this.ownerDocument.activeElement = this; }
  replaceChildren(...nodes) {
    this.empty();
    for (const node of nodes) this.appendChild(node);
  }
  setAttribute(key, value) { this.setAttr(key, value); }
  setText(text) { this.textContent = text; }
  set textContent(value) {
    this.empty(); this.text = String(value ?? '');
  }
  get textContent() { return this.text + this.children.map(c => c.textContent).join(''); }
  empty() {
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    this.text = '';
  }
  remove() {
    const parent = this.parentElement;
    if (parent) parent.children = parent.children.filter(c => c !== this);
    this.parentElement = null;
  }
  appendChild(child) {
    child.remove();
    if (child.ownerDocument) child.clientWidth = child.offsetWidth = this.clientWidth;
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  createEl(tag, { text = '', attr = {}, cls = '' } = {}) {
    const child = new Element(tag, this.clientWidth, this.ownerDocument);
    child.className = cls;
    child.setText(text);
    for (const [key, value] of Object.entries(attr)) child.setAttr(key, value);
    return this.appendChild(child);
  }
  createDiv(options) { return this.createEl('div', options); }
  createSpan(options) { return this.createEl('span', options); }
  all() { return [this, ...this.children.flatMap(c => c.all())]; }
  exposed() {
    if (['iframe', 'script', 'style', 'template'].includes(this.tag) ||
        this.hidden || 'hidden' in this.attrs || this.attrs['aria-hidden'] === 'true' ||
        this.style.display === 'none' || this.style.visibility === 'hidden' ||
        String(this.style.opacity) === '0' || this.type === 'hidden' || this.attrs.type === 'hidden') return [];
    return [this, ...this.children.flatMap(c => c.exposed())];
  }
  visible() {
    return this.exposed().map(c => ['input', 'textarea'].includes(c.tag)
      ? c.value ?? c.attrs.value ?? c.text : c.text).join(' ');
  }
  click() {
    const event = new Event('click', { cancelable: true, bubbles: true });
    Object.defineProperty(event, 'target', { value: this });
    const path = [];
    for (let el = this; el; el = el.parentElement) path.push(el);
    for (const el of path) {
      assert.ok(!el.disabled && !('disabled' in el.attrs) && !el.inert &&
        el.attrs['aria-disabled'] !== 'true' && el.style.pointerEvents !== 'none');
      el.dispatchEvent(event);
      el.onclick?.(event);
      if (event.cancelBubble) break;
    }
  }
}

function makeDocument(width) {
  const doc = new Element('#document', width);
  doc.createElement = tag => new Element(tag, width, doc);
  doc.createElementNS = (ns, tag) => Object.assign(doc.createElement(tag), { namespaceURI: ns });
  doc.createTextNode = text => {
    const node = doc.createElement('#text');
    node.setText(text);
    return node;
  };
  doc.body = doc.appendChild(doc.createElement('body'));
  doc.activeElement = doc.body;
  return doc;
}

async function host(t, width) {
  const pending = [], forbidden = [], leaves = [];
  const factories = new Map(), commands = new Map();
  let requests = 0;
  function deny(name) { forbidden.push(name); throw new Error(name); }
  const app = {
    get vault() { return deny('vault'); },
    workspace: {
      getLeavesOfType: type => leaves.filter(leaf => leaf.type === type),
      revealLeaf() {},
      getLeaf: () => deny('unexpected leaf creation'),
      openLinkText: () => deny('link'),
    },
  };
  const obsidian = {
    Notice: class {}, PluginSettingTab: class {}, Platform: { isMobile: width === 360 },
    Plugin: class {
      app = app;
      loadData() { return {}; }
      saveData() { deny('save'); }
      registerView(type, create) { factories.set(type, create); }
      addSettingTab() {}
      addCommand(command) { commands.set(command.id, command); }
      addRibbonIcon() {}
    },
    ItemView: class {
      app = app;
      constructor(leaf) {
        this.leaf = leaf;
        const doc = makeDocument(leaf.width);
        doc.defaultView = window;
        this.containerEl = doc.body.appendChild(doc.createElement('root'));
        this.containerEl.createDiv();
        this.contentEl = this.containerEl.createDiv();
      }
      registerDomEvent(target, type, fn) { target.addEventListener(type, fn); }
      registerInterval() {}
    },
    requestUrl({ method, url }) {
      if (method !== 'GET' || url !== 'http://127.0.0.1:7777/api/state') deny('unexpected request');
      requests++;
      return new Promise(resolve => pending.push(resolve));
    },
  };
  const module = {};
  const window = Object.assign(new EventTarget(), {
    innerWidth: width, setInterval: () => 1, open: () => deny('window.open'),
  });
  vm.runInNewContext(source, {
    module, URL, window, fetch: () => deny('fetch'),
    require: name => name === 'obsidian' ? obsidian : deny(name),
  }, { filename, timeout: 1000, contextCodeGeneration: { strings: false, wasm: false } });
  const plugin = new module.exports();
  await plugin.onload();
  assert.equal(requests, 0, 'plugin startup must be passive');
  assert.ok(commands.has('open-aigentry-workbench'));
  assert.ok(commands.has('open-aigentry-snapshot'));
  t.after(async () => {
    await plugin.onunload();
    assert.deepEqual(forbidden, []);
    assert.equal(pending.length, 0, 'unexpected outstanding GET');
  });
  return async function start(size = width, previous) {
    const leaf = previous || { width: size, type: 'aigentry-workbench-snapshot' };
    // Workspace order makes this restored leaf the command's first candidate.
    if (!previous) leaves.unshift(leaf);
    const view = leaf.view = factories.get(leaf.type)(leaf);
    const before = requests;
    await view.onOpen();
    await settle();
    assert.equal(requests, before, 'restored snapshot must remain passive');
    assert.equal(view.contentEl.all().filter(el => el.tag === 'iframe').length, 0);
    commands.get('open-aigentry-snapshot').callback();
    await settle();
    assert.equal(requests, before + 1, 'one GET per explicit snapshot command');
    const respond = pending.shift();
    assert.ok(respond, 'missing state GET');
    const pane = view.contentEl;
    return { pane, view, leaf, async finish(data) {
      respond({ status: 200, json: structuredClone(data), text: JSON.stringify(data) });
      await settle();
      assert.ok(!pane.all().some(el => el.tag === 'iframe'), 'snapshot must not use framing');
      await settle();
    } };
  };
}

const data = state('Browse-');
async function browse(pane, peer) {
  const before = pane.visible();
  const other = peer?.visible();
  const tasks = data.records.map(record => record.body);
  const missing = tasks.filter(task => !before.includes(task.title));
  assert.equal(missing.length, 0, pane.clientWidth + 'px missing ' +
    missing.map(task => task.title).join(', ') + ' | ' + before.slice(0, 240));
  const target = tasks.find(task => !before.includes(task.note));
  assert.ok(target, 'need an unselected task with distinct detail');
  const label = pane.exposed().find(el => el.text.includes(target.title));
  assert.ok(label, 'no exposed task label');
  label.click();
  await settle();
  const after = pane.visible();
  assert.ok(after.includes(target.title) && after.includes(target.note),
    'selection must reveal the matching task detail');
  assert.equal(peer?.visible(), other, 'selection changed the sibling leaf');
}

for (const width of [1180, 360]) {
  test('browse with framing denied at ' + width, async t => {
    const start = await host(t, width);
    const leaf = await start();
    await leaf.finish(data);
    await browse(leaf.pane);
  });
}

test('independent leaves', async t => {
  const start = await host(t, 1210);
  const left = await start(520);
  const right = await start(690);
  await right.finish(data);
  await left.finish(data);
  await t.test('browse 520', () => browse(left.pane, right.pane));
  await t.test('browse 690', () => browse(right.pane, left.pane));
});

test('late GET cannot remount a closed view or replace its successor', async t => {
  const start = await host(t, 1180);
  const old = await start();
  await old.view.onClose();
  const current = await start(1180, old.leaf);
  await current.finish(data);
  await browse(current.pane);
  const snapshot = () => [old, current].map(({ pane }) =>
    [pane.visible(), pane.all().map(el => el.tag)]);
  assert.ok(!old.pane.all().some(el => el.tag === 'iframe'));
  const before = snapshot();
  await old.finish(state('Retired-'));
  assert.deepEqual(snapshot(), before);
  await current.view.onClose();
  assert.doesNotMatch(current.pane.visible(), /Browse-/);
  assert.ok(!current.pane.all().some(el => el.tag === 'iframe'));
});

test('harness control only: hidden detail and unchanged clicks cannot pass', async () => {
  const pane = new Element('div', 360);
  const detail = pane.createDiv({ text: data.records[0].body.note });
  detail.hidden = true;
  for (const { body } of data.records) {
    const button = pane.createEl('button');
    button.createSpan({ text: body.title });
  }
  await assert.rejects(browse(pane), /selection must reveal/);
  pane.children[1].addEventListener('click', () => { detail.hidden = false; });
  await browse(pane);
});
