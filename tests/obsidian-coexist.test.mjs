import { documentTransport, clock, layoutReady } from './helpers/obsidian-host.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { getEventListeners } from 'node:events';
import vm from 'node:vm';
import { createHash } from 'node:crypto';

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
  for (const id of ['alpha', 'beta']) records.push({
    source: 'current', kind: 'note', id, revision: 1,
    body: { title: prefix + id, project: 'Fixture', tags: 'test', body: prefix + 'private-' + id },
  });
  return { schemaVersion: 1, slots: records.length, records, conflicts: [], sessions: [],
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
  set textContent(value) { this.empty(); this.text = String(value ?? ''); }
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
  click() { this.fire('click'); }
  fire(type, key) {
    const event = new Event(type, { cancelable: true, bubbles: true });
    Object.defineProperty(event, 'key', { value: key });
    Object.defineProperty(event, 'target', { value: this });
    const path = [];
    for (let el = this; el; el = el.parentElement) path.push(el);
    for (const el of path) {
      assert.ok(!el.disabled && !('disabled' in el.attrs) && !el.inert &&
        el.attrs['aria-disabled'] !== 'true' && el.style.pointerEvents !== 'none');
      el.dispatchEvent(event);
      el['on' + type]?.(event);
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

const LEGACY_COMMAND = 'open-aigentry-workbench';
const SNAPSHOT_COMMAND = 'open-aigentry-snapshot';
const LEGACY_TYPE = 'aigentry-workbench';
const SNAPSHOT_TYPE = 'aigentry-workbench-snapshot';
const STATE_URL = 'http://127.0.0.1:7777/api/state';
const IDLE_TEXT = '아직 불러오지 않음';
const RELOAD_TEXT = '다시 불러오기';
// Live-sync claims a GET-only snapshot must never make.
const DISHONEST = /온라인|동기화됨|이 기기|내 버전/;

// Obsidian-shaped host with real maps: every addCommand and registerView is kept by id or
// type in any registration order, and a leaf only gets a view through setViewState with a
// registered type. The plugin source runs unchanged; nothing is injected into it.
async function host(t, width, { allowSave = false } = {}) {
  const document = makeDocument(width);
  // Record created elements (host-side only) so renderer roots can be checked after close.
  const made = [];
  const createElement = document.createElement;
  document.createElement = tag => { const el = createElement(tag); made.push(el); return el; };
  const rendererRoots = () => made.filter(el => el.className.split(/\s+/).includes('root') &&
    el.parentElement?.className.split(/\s+/).includes('aigentry-native'));
  const pending = [], forbidden = [], leaves = [], views = [], requests = [];
  const commands = new Map(), factories = new Map(), created = [], revealed = [];
  const widths = [], tabs = [], inputs = [], saved = [];
  function deny(name) { forbidden.push(name); throw new Error(name); }
  function makeLeaf(kind) {
    const leaf = {
      kind, width: widths.shift() ?? width, type: null, view: null, opened: null,
      async setViewState(viewState) {
        const factory = factories.get(viewState?.type);
        assert.ok(factory, 'setViewState with unregistered type ' + viewState?.type);
        assert.equal(leaf.view, null, 'leaf already holds a view');
        const view = factory(leaf);
        assert.equal(view.getViewType(), viewState.type, 'factory built a view of another type');
        Object.assign(leaf, { type: viewState.type, view });
        views.push(view);
        leaf.opened = view.onOpen();
        await leaf.opened;
      },
      getViewState: () => ({ type: leaf.type }),
      async detach() {
        leaves.splice(leaves.indexOf(leaf), 1);
        await leaf.view?.onClose();
        for (const dispose of leaf.view?.cleanup.splice(0) ?? []) dispose();
      },
    };
    leaves.push(leaf);
    return leaf;
  }
  const workspace = {
    ...layoutReady(),
    getLeavesOfType: type => leaves.filter(leaf => leaf.type === type),
    getLeaf: kind => makeLeaf(kind),
    revealLeaf: leaf => { revealed.push(leaf); },
    openLinkText: () => deny('link'),
  };
  const app = {
    get vault() { return deny('vault'); },
    get metadataCache() { return deny('metadataCache'); },
    get fileManager() { return deny('fileManager'); },
    workspace,
  };
  class Setting {
    constructor(parent) { this.el = parent.createDiv(); }
    setName() { return this; }
    setDesc() { return this; }
    addText(build) {
      const inputEl = this.el.createEl('input');
      const text = {
        inputEl, setPlaceholder: () => text,
        setValue: value => { inputEl.value = value; return text; },
        onChange: change => { inputs.push({ inputEl, change }); return text; },
      };
      build(text);
      return this;
    }
    addToggle(build) {
      const toggle = { setValue: () => toggle, onChange: () => toggle };
      build(toggle);
      return this;
    }
  }
  const obsidian = {
    Notice: class {}, Setting, Platform: { isMobile: width === 360 },
    PluginSettingTab: class {
      constructor(app, plugin) {
        this.app = app;
        this.plugin = plugin;
        this.containerEl = document.createElement('div');
      }
    },
    Plugin: class {
      app = app;
      loadData() { return {}; }
      saveData(value) {
        if (!allowSave) return deny('save');
        saved.push(JSON.parse(JSON.stringify(value)));
      }
      registerView(type, create) {
        assert.ok(!factories.has(type), 'duplicate view type ' + type);
        factories.set(type, leaf => { created.push(type); return create(leaf); });
      }
      addSettingTab(tab) { tabs.push(tab); }
      addCommand(command) {
        assert.ok(!commands.has(command.id), 'duplicate command ' + command.id);
        commands.set(command.id, command);
      }
      addRibbonIcon() {}
    },
    ItemView: class {
      app = app;
      cleanup = [];
      constructor(leaf) {
        this.leaf = leaf;
        this.containerEl = document.body.appendChild(document.createElement('div'));
        this.containerEl.clientWidth = this.containerEl.offsetWidth = leaf.width;
        this.containerEl.createDiv();
        this.contentEl = this.containerEl.createDiv();
      }
      registerDomEvent(target, type, fn) {
        target.addEventListener(type, fn);
        this.cleanup.push(() => target.removeEventListener(type, fn));
      }
      register(fn) { this.cleanup.push(fn); }
      registerInterval() {}
    },
    requestUrl({ method, url }) {
      requests.push(method + ' ' + url);
      if (method !== 'GET' || url !== STATE_URL) deny('unexpected request');
      return new Promise(resolve => pending.push(resolve));
    },
  };
  const transport = documentTransport();
  const timers = clock();
  const module = {};
  const window = Object.assign(new EventTarget(), {
    ...timers,
    document, HTMLElement: Element, innerWidth: width, setInterval: () => 1, open: () => deny('window.open'),
  });
  document.defaultView = window;
  window.fetch = () => deny('fetch');
  vm.runInNewContext(source, {
    ...timers, TextDecoder,
    document, HTMLElement: Element, Node: Element, Event,
    module, URL, window, fetch: () => deny('fetch'),
    require: name => name === 'obsidian' ? obsidian : name === 'http' ? transport.http : name === 'buffer' ? { Buffer } : deny(name),
  }, { filename, timeout: 1000, contextCodeGeneration: { strings: false, wasm: false } });
  assert.equal(module.exports.isStateShape(data), true);
  assert.equal(module.exports.VIEW_TYPE, LEGACY_TYPE, 'original view type changed');
  const plugin = new module.exports();
  await plugin.onload();
  t.after(async () => {
    await plugin.onunload();
    for (const view of views) for (const dispose of view.cleanup.splice(0)) dispose();
    for (const target of [window, document, document.body, ...views.map(v => v.contentEl)]) {
      for (const type of ['keydown', 'message', 'resize', 'click']) {
        assert.equal(getEventListeners(target, type).length, 0, 'leaked ' + type);
      }
    }
    for (const el of rendererRoots()) {
      assert.equal(getEventListeners(el, 'keydown').length, 0, 'leaked renderer root keydown');
    }
    assert.deepEqual(forbidden, []);
    assert.equal(pending.length, 0, 'unexpected outstanding GET');
  });

  function opening(leaf, done) {
    const respond = pending.shift();
    assert.ok(respond, 'missing state GET');
    assert.equal(pending.length, 0, 'more than one GET for one open');
    const { view } = leaf;
    const pane = view.contentEl;
    return { leaf, pane, view, async finish(snapshot, { load = true } = {}) {
      respond({ status: 200, json: structuredClone(snapshot), text: JSON.stringify(snapshot) });
      await leaf.opened;
      await done;
      await timers.advance(100);
      await settle();
      if (load) for (const frame of pane.all().filter(el => el.tag === 'iframe')) {
        frame.dispatchEvent(new Event('load'));
      }
      await settle();
    } };
  }
  // Run a registered command exactly as the palette would. A missing id fails here:
  // there is no fallback to another command or view.
  async function run(id, size = width) {
    const command = commands.get(id);
    assert.ok(command, 'missing command ' + id + '; host has: ' + [...commands.keys()].join(', '));
    const before = new Set(leaves);
    widths.push(size);
    const done = command.callback ? command.callback() : command.checkCallback?.(false);
    await settle();
    widths.length = 0;
    const fresh = leaves.filter(leaf => !before.has(leaf));
    assert.equal(fresh.length, 1, id + ' must open exactly one new leaf');
    assert.ok(fresh[0].view, id + ' leaf has no view');
    return opening(fresh[0], done);
  }
  // A second leaf of an already registered type, as a user split or layout restore would
  // create it. setViewState alone must stay idle; the leaf loads from its own header button.
  async function split(type, size) {
    widths.push(size);
    const before = requests.length;
    const leaf = workspace.getLeaf('split');
    const done = leaf.setViewState({ type, active: true });
    await settle();
    assert.deepEqual([requests.length - before, pending.length], [0, 0],
      'setViewState alone must not request state');
    reloadButton(leaf.view.contentEl).click();
    await settle();
    return opening(leaf, done);
  }
  // In-view refresh: click a renderer control, answer its single GET with the given snapshot.
  async function refresh(opened, button, snapshot) {
    const before = requests.length;
    button.click();
    await settle();
    assert.deepEqual([requests.length - before, pending.length], [1, 1], 'refresh must send one GET');
    pending.shift()({ status: 200, json: structuredClone(snapshot), text: JSON.stringify(snapshot) });
    await settle();
    await timers.advance(100);
    await settle();
  }
  return { plugin, commands, factories, created, revealed, leaves, views, requests,
    pending, tabs, inputs, saved, run, split, refresh, workspace, rendererRoots };
}

function reloadButton(pane) {
  const button = pane.exposed().find(el => el.tag === 'button' && el.visible().includes(RELOAD_TEXT));
  assert.ok(button, 'missing "' + RELOAD_TEXT + '" button');
  return button;
}

// Renderer refresh control: a data-fid control inside the rendered view, not the header button.
function inViewRefresh(pane) {
  const button = pane.exposed().find(el => el.tag === 'button' && el.dataset.fid &&
    /다시 불러오기|새로고침/.test([el.visible(), el.attrs.title, el.attrs['aria-label']].join(' ')));
  assert.ok(button, 'missing in-view refresh control');
  return button;
}

function honest(pane, where) {
  const text = pane.exposed().map(el =>
    [el.text, el.attrs['aria-label'], el.attrs.title].filter(Boolean).join(' ')).join(' ');
  assert.doesNotMatch(text, DISHONEST, where + ' shows a live-sync claim');
}

const NAV_LABEL = { bench: '작업대', sess: '세션', know: '지식', sync: '동기화', host: '호스트' };
async function go(pane, id) {
  const nav = pane.exposed().find(el => el.tag === 'button' &&
    (el.dataset.fid === 'nav:' + id || el.visible().trim() === NAV_LABEL[id]));
  assert.ok(nav, 'missing navigation ' + id);
  nav.click();
  await settle();
}

function snapshotType(env, opened) {
  const type = opened.leaf.type;
  assert.notEqual(type, LEGACY_TYPE, SNAPSHOT_COMMAND + ' fell back to the original view type');
  assert.equal(type, SNAPSHOT_TYPE, 'snapshot command opened an unexpected view type');
  assert.ok(env.factories.has(type), 'snapshot view type is not registered');
  assert.equal(opened.view.getViewType(), type);
  assert.ok(!env.created.includes(LEGACY_TYPE), 'snapshot command loaded the original view');
  return type;
}

function noFrame(pane) {
  assert.ok(!pane.all().some(el => el.tag === 'iframe'), 'snapshot view mounted a frame');
}

const data = state('Browse-');
async function browse(pane, peer) {
  const before = pane.visible();
  const other = peer?.visible();
  const tasks = data.records.filter(r => r.kind === 'task').map(record => record.body);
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

function readOnly(pane) {
  for (const el of pane.exposed()) {
    if (el.disabled || 'disabled' in el.attrs || el.attrs['aria-disabled'] === 'true') continue;
    assert.ok(!el.isContentEditable && el.attrs.contenteditable !== 'true');
    if (el.tag === 'input' && el.dataset.fid !== 'search' && (el.type || el.attrs.type) !== 'search' ||
        el.tag === 'textarea') assert.ok(el.readOnly || 'readonly' in el.attrs);
    if (el.tag === 'button') assert.doesNotMatch(
      [el.visible(), el.attrs['aria-label'], el.attrs.title, el.dataset.fid].join(' '),
      /저장하기|저장(?:\s|$)|새 작업|새 노트|삭제|붙이기|떼기|\b(save|new|create|delete|attach|resolve)\b/i);
  }
}

async function journey(pane, peer) {
  const other = peer?.visible();
  readOnly(pane);
  await browse(pane, peer);
  readOnly(pane);
  const nav = pane.exposed().find(el => el.tag === 'button' &&
    (el.dataset.fid === 'nav:know' || el.visible().includes('지식')));
  assert.ok(nav, 'missing Knowledge navigation');
  nav.focus();
  nav.fire('keydown', '3');
  await settle();
  const notes = data.records.filter(r => r.kind === 'note').map(r => r.body);
  const before = pane.visible();
  assert.ok(notes.every(n => before.includes(n.title)), '3 must expose both note titles');
  const note = notes.find(n => !before.includes(n.body));
  assert.ok(note, 'need unselected note');
  const label = pane.exposed().find(el => el.text.includes(note.title));
  assert.ok(label, 'missing note label');
  label.click();
  await settle();
  assert.ok(pane.visible().includes(note.body), 'note click must reveal stored body');
  readOnly(pane);
  assert.equal(peer?.visible(), other, 'knowledge navigation changed sibling');
}

test('load registers both commands and views but opens nothing', async t => {
  const env = await host(t, 1180);
  for (const id of [LEGACY_COMMAND, SNAPSHOT_COMMAND]) {
    assert.ok(env.commands.has(id), 'missing command ' + id + '; host has: ' +
      [...env.commands.keys()].join(', '));
  }
  assert.equal(env.commands.get(LEGACY_COMMAND).name, 'Open Aigentry workbench');
  assert.ok(env.factories.has(LEGACY_TYPE), 'original view type not registered');
  assert.deepEqual([...env.factories.keys()].sort(), [LEGACY_TYPE, SNAPSHOT_TYPE].sort(),
    'exactly the original and the snapshot view types must be registered');
  assert.deepEqual([env.created, env.leaves, env.requests, env.pending.length], [[], [], [], 0]);
});

for (const width of [1180, 360]) {
  test('snapshot command browses natively at ' + width, async t => {
    const env = await host(t, width);
    const leaf = await env.run(SNAPSHOT_COMMAND);
    snapshotType(env, leaf);
    await leaf.finish(data);
    noFrame(leaf.pane);
    assert.ok(env.revealed.includes(leaf.leaf), 'snapshot leaf not revealed');
    honest(leaf.pane, 'initial render');
    await journey(leaf.pane);
    honest(leaf.pane, 'after journey');
    assert.deepEqual(env.requests, ['GET ' + STATE_URL]);
  });
}

test('independent snapshot leaves', async t => {
  const env = await host(t, 1210);
  const left = await env.run(SNAPSHOT_COMMAND, 520);
  const right = await env.split(snapshotType(env, left), 690);
  await right.finish(data);
  await left.finish(data);
  await t.test('browse 520', () => journey(left.pane, right.pane));
  await t.test('browse 690', () => journey(right.pane, left.pane));
  assert.ok(!env.created.includes(LEGACY_TYPE));
  for (const { pane } of [left, right]) honest(pane, 'sibling leaf');
});

test('a leaf created by setViewState alone stays idle and makes no request', async t => {
  const env = await host(t, 1180);
  const leaf = env.workspace.getLeaf('tab');
  const done = leaf.setViewState({ type: SNAPSHOT_TYPE, active: true }).then(() => 'opened');
  await settle();
  assert.deepEqual([env.requests, env.pending.length], [[], 0], 'restored leaf requested state');
  assert.equal(await done, 'opened');
  await settle();
  assert.deepEqual([env.requests, env.pending.length], [[], 0], 'restored leaf requested state');
  assert.deepEqual(env.created, [SNAPSHOT_TYPE]);
  const pane = leaf.view.contentEl;
  assert.match(pane.visible(), new RegExp(IDLE_TEXT));
  assert.doesNotMatch(pane.visible(), /Browse-/);
  reloadButton(pane);
  honest(pane, 'idle leaf');
});

test('closing a snapshot removes the renderer root keydown listener', async t => {
  const env = await host(t, 1180);
  const leaf = await env.run(SNAPSHOT_COMMAND);
  snapshotType(env, leaf);
  await leaf.finish(data);
  const roots = env.rendererRoots();
  assert.equal(roots.length, 1, 'renderer root not found');
  assert.ok(getEventListeners(roots[0], 'keydown').length >= 1, 'renderer root has no keydown handler');
  await leaf.leaf.detach();
  assert.equal(getEventListeners(roots[0], 'keydown').length, 0, 'renderer root keydown leaked after close');
});

test('native snapshot does not subscribe to frame messages or global shortcuts', async t => {
  const env = await host(t, 1180);
  const leaf = await env.run(SNAPSHOT_COMMAND);
  snapshotType(env, leaf);
  await leaf.finish(data);
  const doc = leaf.pane.ownerDocument;
  for (const target of [doc, doc.defaultView]) {
    for (const type of ['keydown', 'message']) {
      assert.equal(getEventListeners(target, type).length, 0, 'global ' + type + ' listener');
    }
    assert.equal(target.onmessage ?? null, null, 'global onmessage');
  }
});

test('late GET cannot remount a closed snapshot or replace its successor', async t => {
  const env = await host(t, 1180);
  const old = await env.run(SNAPSHOT_COMMAND);
  const type = snapshotType(env, old);
  await old.leaf.detach();
  const current = await env.run(SNAPSHOT_COMMAND);
  assert.equal(current.leaf.type, type);
  await current.finish(data);
  const snapshot = () => [old, current].map(({ pane }) =>
    [pane.visible(), pane.all().map(el => el.tag)]);
  noFrame(old.pane);
  const before = snapshot();
  await old.finish(state('Retired-'));
  assert.deepEqual(snapshot(), before);
  await current.leaf.detach();
  assert.doesNotMatch(current.pane.visible(), /Browse-/);
  noFrame(current.pane);
  for (const el of env.rendererRoots()) {
    assert.equal(getEventListeners(el, 'keydown').length, 0, 'renderer root keydown leaked after close');
  }
});

test('original command still opens the original framed view beside the snapshot', async t => {
  const env = await host(t, 1180);
  const native = await env.run(SNAPSHOT_COMMAND, 640);
  const type = snapshotType(env, native);
  await native.finish(data);
  const nativeBefore = native.pane.visible();
  assert.match(nativeBefore, /Browse-Amber/);
  const legacy = await env.run(LEGACY_COMMAND, 640);
  assert.equal(legacy.leaf.type, LEGACY_TYPE, LEGACY_COMMAND + ' opened another view type');
  assert.equal(legacy.view.getViewType(), LEGACY_TYPE);
  assert.equal(legacy.view.getDisplayText(), 'Aigentry workbench');
  await legacy.finish(data, { load: false });
  const frames = legacy.pane.all().filter(el => el.tag === 'iframe');
  assert.equal(frames.length, 1, 'original view must keep its framed workbench');
  assert.equal(frames[0].attrs.sandbox, env.plugin.constructor.FRAME_SANDBOX);
  assert.match(frames[0].attrs.src ?? '', /^http:\/\/127\.0\.0\.1:7777\/?$/);
  assert.deepEqual(env.created, [type, LEGACY_TYPE], 'each command loads only its own view');
  assert.equal(env.leaves.length, 2);
  assert.equal(native.pane.visible(), nativeBefore, 'original view changed the snapshot leaf');
  await legacy.leaf.detach();
  assert.equal(native.pane.visible(), nativeBefore, 'closing original view changed the snapshot');
  assert.deepEqual(env.requests, ['GET ' + STATE_URL, 'GET ' + STATE_URL]);
});

test('settings change drops displayed snapshot data without a new request', async t => {
  const env = await host(t, 1180, { allowSave: true });
  const leaf = await env.run(SNAPSHOT_COMMAND);
  snapshotType(env, leaf);
  await leaf.finish(data);
  assert.match(leaf.pane.visible(), /Browse-/);
  assert.equal(env.tabs.length, 1, 'one settings tab');
  env.tabs[0].display();
  assert.ok(env.inputs.length >= 1, 'missing server URL input');
  await env.inputs[0].change('http://127.0.0.1:7778');
  await settle();
  assert.equal(env.saved.at(-1)?.serverUrl, 'http://127.0.0.1:7778');
  assert.doesNotMatch(leaf.pane.visible(), /Browse-/, 'stale snapshot after settings change');
  assert.deepEqual([env.requests.length, env.pending.length], [1, 0]);
});

// Field shapes follow validSnapshot/normConflict/normSession/normHost in the plugin's main.js.
function richState(prefix) {
  const snapshot = state(prefix);
  const conflict = (slot, changeId, tag) => ({
    source: 'current', kind: 'task', id: '9102', slot, changeId, base: 1, head: 1,
    body: { title: prefix + 'Conflict-' + tag, note: prefix + 'conflict-only-' + tag },
  });
  snapshot.conflicts = [conflict(1, 'chg-a', 'A'), conflict(2, 'chg-b', 'B')];
  snapshot.sessions = [{ id: 'sess-1', role: 'builder', cli: 'fixture-cli', taskId: '9102',
    state: 'running', host: 'host-1', log: [prefix + 'log-line'] }];
  snapshot.hosts = [{ id: 'host-1', name: prefix + 'Host', state: 'reachable', capabilities: ['agent-sessions'] }];
  snapshot.capabilities = { sessions: true };
  return snapshot;
}

test('selected second conflict is not replaced after a refresh removes it', async t => {
  const env = await host(t, 1180);
  const rich = richState('Rich-');
  const leaf = await env.run(SNAPSHOT_COMMAND);
  snapshotType(env, leaf);
  await leaf.finish(rich);
  const { pane } = leaf;
  await go(pane, 'sync');
  const pick = pane.exposed().find(el => el.tag === 'button' &&
    /"chg-b"|cq:2|슬롯 2/.test([el.dataset.owner, el.dataset.fid, el.attrs['aria-label']].join(' ')));
  assert.ok(pick, 'missing control for the second conflict');
  pick.click();
  await settle();
  const before = pane.visible();
  assert.ok(before.includes('Rich-conflict-only-B'), 'second conflict not shown');
  assert.ok(!before.includes('Rich-conflict-only-A'), 'first conflict shown instead of the selected one');
  honest(pane, 'conflict detail');
  const without = structuredClone(rich);
  without.conflicts = without.conflicts.filter(c => c.changeId !== 'chg-b');
  await env.refresh(leaf, inViewRefresh(pane), without);
  const after = pane.visible();
  assert.ok(!after.includes('Rich-conflict-only-B'), 'removed conflict still shown');
  assert.ok(!after.includes('Rich-conflict-only-A'), 'a different conflict was substituted');
  assert.ok(!after.includes(rich.records[0].body.note), 'first record substituted for the selection');
  const head = pane.exposed().find(el => el.dataset.fid === 'detail-head');
  assert.ok(!head || !head.visible().includes(rich.records[0].body.title), 'first record substituted');
  honest(pane, 'after refresh');
  assert.deepEqual(env.requests, ['GET ' + STATE_URL, 'GET ' + STATE_URL]);
});

// exposed() ignores CSS, so drop checks read pane content directly through all()/textContent.
const liveRegion = pane => pane.all().find(el => 'aria-live' in el.attrs);
const detailPane = (pane, label) => pane.all().find(el => el.attrs['aria-label'] === label);
const hasBack = el => el.all().some(b => b.tag === 'button' && (b.dataset.fid === 'back' ||
  /목록|뒤로|back/i.test(b.textContent + ' ' + (b.attrs['aria-label'] ?? ''))));
function currentShell(env, pane) {
  return env.rendererRoots().find(el => pane.contains(el))?.parentElement ?? null;
}
// Agreed announcements: exact wording, one per dropped selection.
const CONFLICT_GONE = '선택한 충돌을 더 이상 확인할 수 없습니다. 항목은 그대로 표시합니다.';
const ITEM_GONE = '새로고침 후 선택한 항목을 확인할 수 없어 목록으로 돌아왔습니다.';
const escapeRe = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const KOREAN_ERROR = /불러오지 못했습니다 · |마지막 오류: /;
const DROP_ANNOUNCEMENT = new RegExp([CONFLICT_GONE, ITEM_GONE].map(escapeRe).join('|'));
async function pickConflictB(pane) {
  await go(pane, 'sync');
  const pick = pane.exposed().find(el => el.tag === 'button' &&
    /"chg-b"|cq:2|슬롯 2/.test([el.dataset.owner, el.dataset.fid, el.attrs['aria-label']].join(' ')));
  assert.ok(pick, 'missing control for the second conflict');
  pick.focus();
  pick.click();
  await settle();
}

// The selected record stays open on its detail pane with no conflict body.
function assertKeptDetail(pane, title, step) {
  const app = pane.all().find(el => el.dataset.pane);
  assert.equal(app?.dataset.pane, 'detail', step + ': pane forced back to the list');
  const head = pane.all().find(el => el.dataset.fid === 'detail-head');
  assert.ok(head && head.textContent.includes(title), step + ': surviving record detail not kept open');
  assert.doesNotMatch(pane.textContent, /Rich-conflict-only-[AB]/, step + ': conflict body shown');
}
// Select conflict B on task 9102 at 360, then refresh once with only that conflict removed.
async function dropSelectedConflict(t) {
  const env = await host(t, 360);
  const rich = richState('Rich-');
  const surviving = rich.records.find(r => r.kind === 'task' && r.id === '9102').body;
  const leaf = await env.run(SNAPSHOT_COMMAND);
  snapshotType(env, leaf);
  await leaf.finish(rich);
  const { pane } = leaf;
  await pickConflictB(pane);
  assert.ok(pane.textContent.includes('Rich-conflict-only-B'), 'second conflict not shown');
  const without = structuredClone(rich);
  without.conflicts = without.conflicts.filter(c => c.changeId !== 'chg-b');
  await env.refresh(leaf, inViewRefresh(pane), without);
  assert.doesNotMatch(pane.textContent, /Rich-conflict-only-[AB]/, 'conflict body after first refresh');
  assertKeptDetail(pane, surviving.title, 'refresh 1');
  const live = liveRegion(pane);
  assert.ok(live, 'refresh 1: missing live region');
  assert.equal(live.textContent.trim(), CONFLICT_GONE, 'refresh 1: conflict-only drop announcement');
  assert.ok(!live.textContent.includes(ITEM_GONE), 'refresh 1: announced a return to the list');
  return { env, leaf, pane, rich, without, surviving, live };
}
function assertSilent(env, pane, step) {
  const shell = currentShell(env, pane);
  assert.ok(shell, step + ': renderer not mounted');
  const live = liveRegion(pane);
  const text = live?.textContent.trim() ?? '';
  assert.ok(!text.includes(CONFLICT_GONE) && !text.includes(ITEM_GONE), step + ': announced a drop again');
}

test('second refresh keeps the surviving record detail open at 360', async t => {
  const { env, leaf, pane, without, surviving, live: firstLive } = await dropSelectedConflict(t);
  const firstText = firstLive?.textContent.trim() ?? '';
  await env.refresh(leaf, inViewRefresh(pane), without);
  assertKeptDetail(pane, surviving.title, 'refresh 2');
  assertSilent(env, pane, 'refresh 2');
  const app = pane.all().find(el => el.dataset.pane);
  assert.equal(app?.dataset.pane, 'detail', 'second refresh forced the pane back to the list');
  const head = pane.all().find(el => el.dataset.fid === 'detail-head');
  assert.ok(head && head.textContent.includes(surviving.title), 'surviving record detail not kept open');
  assert.doesNotMatch(pane.textContent, /Rich-conflict-only-[AB]/, 'conflict body after second refresh');
  const live = liveRegion(pane);
  const text = live?.textContent.trim() ?? '';
  if (live !== firstLive && text) {
    assert.ok(!firstText || !text.includes(firstText), 'dropped selection announced again');
    assert.doesNotMatch(text, DROP_ANNOUNCEMENT, 'dropped selection announced again');
  }
  assert.ok(live === firstLive, 'live region identity changed on refresh');
  assert.equal(text, '', 'unchanged refresh must clear the notice without repeating it');
  assert.equal(env.requests.length, 3);
});

test('a new conflict after a dropped one keeps the detail and never revives the removed body', async t => {
  const { env, leaf, pane, without, surviving } = await dropSelectedConflict(t);
  await env.refresh(leaf, inViewRefresh(pane), without);
  assertKeptDetail(pane, surviving.title, 'refresh 2');
  assertSilent(env, pane, 'refresh 2');
  const fresh = structuredClone(without);
  fresh.conflicts.push({ source: 'current', kind: 'task', id: '9102', slot: 3, changeId: 'chg-c',
    base: 1, head: 1, body: { title: 'Rich-Conflict-C', note: 'Rich-conflict-only-C' } });
  await env.refresh(leaf, inViewRefresh(pane), fresh);
  assert.ok(currentShell(env, pane), 'refresh 3: renderer not mounted');
  assert.doesNotMatch(pane.textContent, /Workbench unavailable|Could not display/,
    'refresh 3: renderer crashed on a new conflict');
  // Korean error path in the plugin's main.js:
  //   state.loadError ? '불러오지 못했습니다 · ' + state.loadError : '불러오는 중…',
  //   state.loadError ? h('p', null, '마지막 오류: ' + state.loadError) : null),
  assert.doesNotMatch(pane.textContent, KOREAN_ERROR, 'refresh 3: renderer reported a load error');
  // Only B is forbidden here: the decision does not fix whether A or C may now be shown.
  assert.equal(pane.all().find(el => el.dataset.pane)?.dataset.pane, 'detail', 'refresh 3: pane left detail');
  const head = pane.all().find(el => el.dataset.fid === 'detail-head');
  assert.ok(head && head.textContent.includes(surviving.title), 'refresh 3: surviving detail not kept');
  assert.ok(!pane.textContent.includes('Rich-conflict-only-B'), 'refresh 3: removed conflict B revived');
  assert.equal(env.requests.length, 4);
});

function withTwoSessions(prefix) {
  const snapshot = richState(prefix);
  snapshot.sessions.push({ id: 'sess-2', role: 'reviewer', cli: 'fixture-cli', taskId: '9101',
    state: 'idle', host: 'host-1', log: [prefix + 'second-log'] });
  return snapshot;
}
const drops = [
  { name: 'task', view: 'bench', fid: 'task:9102', label: '작업 상세',
    shown: s => s.records.find(r => r.id === '9102').body.note,
    remove: s => {
      s.records = s.records.filter(r => !(r.kind === 'task' && r.id === '9102'));
      s.conflicts = s.conflicts.filter(c => c.id !== '9102');
    },
    others: s => s.records.filter(r => r.kind === 'task').flatMap(r => [r.body.title, r.body.note]) },
  { name: 'note', view: 'know', fid: 'note:beta', label: '노트 상세',
    shown: s => s.records.find(r => r.id === 'beta').body.body,
    remove: s => { s.records = s.records.filter(r => !(r.kind === 'note' && r.id === 'beta')); },
    others: s => s.records.filter(r => r.kind === 'note').flatMap(r => [r.body.title, r.body.body]) },
  { name: 'session', view: 'sess', fid: 'sess:sess-2', label: '세션 상세',
    shown: s => s.sessions.find(x => x.id === 'sess-2').log[0],
    remove: s => { s.sessions = s.sessions.filter(x => x.id !== 'sess-2'); },
    others: s => s.sessions.flatMap(x => [x.id, ...x.log]) },
];
for (const drop of drops) {
  test('wide layout: dropped ' + drop.name + ' shows an empty detail with Back and an announcement',
    async t => {
      const env = await host(t, 1180);
      const snapshot = withTwoSessions('Drop-');
      const leaf = await env.run(SNAPSHOT_COMMAND);
      snapshotType(env, leaf);
      await leaf.finish(snapshot);
      const { pane } = leaf;
      await go(pane, drop.view);
      const row = pane.all().find(el => el.tag === 'button' && el.dataset.fid === drop.fid);
      assert.ok(row, 'missing row ' + drop.fid);
      row.focus();
      row.click();
      await settle();
      assert.ok(detailPane(pane, drop.label)?.textContent.includes(drop.shown(snapshot)),
        drop.name + ' detail not shown before the drop');
      const reduced = structuredClone(snapshot);
      drop.remove(reduced);
      await env.refresh(leaf, inViewRefresh(pane), reduced);
      const detail = detailPane(pane, drop.label);
      assert.ok(detail, 'missing ' + drop.label + ' pane');
      assert.ok(!detail.all().some(el => el.dataset.fid === 'detail-head'),
        drop.label + ' shows a record instead of its empty state');
      for (const text of [drop.shown(snapshot), ...drop.others(reduced)]) {
        assert.ok(!detail.textContent.includes(text), drop.label + ' shows another record: ' + text);
      }
      assert.ok(hasBack(detail), drop.label + ' empty state has no Back control');
      const live = liveRegion(pane);
      assert.ok(live, 'missing live region');
      assert.ok(live.textContent.trim(), 'dropped selection was not announced');
      assert.equal(live.textContent.trim(), ITEM_GONE, 'dropped item announcement wording');
      const shell = currentShell(env, pane);
      assert.ok(shell && pane.contains(live),
        'live region is not attached under its leaf pane');
      honest(pane, drop.name + ' drop');
    });
}

// Selectors follow the plugin's main.js: hostsView `hs:<session>`,
// sessionDetailPane `opentask`, noteDetailPane `lt:<task>`.
function carryState(prefix) {
  const snapshot = withTwoSessions(prefix); // sess-2 reports on task 9101
  snapshot.records.find(r => r.kind === 'note' && r.id === 'alpha').body.taskId = '9101';
  return snapshot;
}
async function clickFid(pane, fid) {
  const el = pane.all().find(node => node.tag === 'button' && node.dataset.fid === fid);
  assert.ok(el, 'missing control ' + fid);
  el.focus();
  el.click();
  await settle();
}
function assertNoAnnouncement(pane, step) {
  for (const live of pane.all().filter(el => 'aria-live' in el.attrs)) {
    const text = live.textContent;
    assert.ok(!text.includes(CONFLICT_GONE) && !text.includes(ITEM_GONE), step + ': unexpected announcement');
  }
}
const carryPaths = {
  hosts: async pane => { await go(pane, 'host'); await clickFid(pane, 'hs:sess-2'); await clickFid(pane, 'opentask'); },
  'note link': async pane => { await go(pane, 'know'); await clickFid(pane, 'lt:9101'); },
};
for (const [path, reach] of Object.entries(carryPaths)) {
  for (const removed of [true, false]) {
    test('conflict B carried to another task via ' + path + (removed ? ', B removed' : ', B kept') +
      ': other task detail kept without announcement', async t => {
      const env = await host(t, 360);
      const snapshot = carryState('Carry-');
      const other = snapshot.records.find(r => r.kind === 'task' && r.id === '9101').body;
      const leaf = await env.run(SNAPSHOT_COMMAND);
      snapshotType(env, leaf);
      await leaf.finish(snapshot);
      const { pane } = leaf;
      await pickConflictB(pane);
      assert.ok(pane.textContent.includes('Carry-conflict-only-B'), 'second conflict not shown');
      await reach(pane);
      const before = pane.all().find(el => el.dataset.fid === 'detail-head');
      assert.ok(before && before.textContent.includes(other.title), path + ' did not open task 9101');
      const next = structuredClone(snapshot);
      if (removed) next.conflicts = next.conflicts.filter(c => c.changeId !== 'chg-b');
      await env.refresh(leaf, inViewRefresh(pane), next);
      assert.equal(pane.all().find(el => el.dataset.pane)?.dataset.pane, 'detail', 'other task detail left');
      const head = pane.all().find(el => el.dataset.fid === 'detail-head');
      assert.ok(head && head.textContent.includes(other.title), 'other task detail not kept');
      assert.ok(!pane.textContent.includes('Carry-conflict-only-B'), 'conflict B body shown');
      assertSilent(env, pane, 'after refresh');
      assertNoAnnouncement(pane, 'after refresh');
    });
  }
}

test('first load, command reload and header reload announce nothing', async t => {
  const env = await host(t, 360);
  const rich = richState('Rich-');
  const leaf = await env.run(SNAPSHOT_COMMAND);
  snapshotType(env, leaf);
  await leaf.finish(rich);
  assertNoAnnouncement(leaf.pane, 'first load');
  for (const live of leaf.pane.all().filter(el => 'aria-live' in el.attrs)) {
    assert.equal(live.textContent.trim(), '', 'first load: live region not empty');
  }
  await pickConflictB(leaf.pane);
  const before = env.requests.length;
  const reload = env.commands.get(SNAPSHOT_COMMAND).callback();
  await settle();
  assert.ok(env.requests.length - before <= 1, 'command reload sent more than one GET');
  assert.equal(env.requests.length - before, 1, 'command reload must send exactly one GET');
  if (env.pending.length) {
    env.pending.shift()({ status: 200, json: structuredClone(rich), text: JSON.stringify(rich) });
  }
  await reload;
  await settle();
  await settle();
  for (const { view } of env.workspace.getLeavesOfType(SNAPSHOT_TYPE)) {
    assertNoAnnouncement(view.contentEl, 'command reload');
  }
  await env.refresh(leaf, reloadButton(leaf.pane), rich);
  assertNoAnnouncement(leaf.pane, 'header reload');
  assert.equal(env.pending.length, 0);
});

// richState's sess-1 reports on task 9102, so hs:sess-1 then opentask reopens it without a row click.
const reopenPaths = {
  row: async pane => { await go(pane, 'bench'); await clickFid(pane, 'task:9102'); },
  'hs:sess-1 then opentask': async pane => {
    await go(pane, 'host');
    await clickFid(pane, 'hs:sess-1');
    await clickFid(pane, 'opentask');
  },
};
for (const [path, reopen] of Object.entries(reopenPaths)) {
  test('a removed task that returns shows its real conflict again' + (path === 'row' ? '' : ' via ' + path),
    async t => {
      const env = await host(t, 360);
      const rich = richState('Rich-');
      assert.equal(rich.sessions.find(s => s.id === 'sess-1').taskId, '9102');
      const leaf = await env.run(SNAPSHOT_COMMAND);
      snapshotType(env, leaf);
      await leaf.finish(rich);
      const { pane } = leaf;
      await pickConflictB(pane);
      const gone = structuredClone(rich);
      gone.records = gone.records.filter(r => !(r.kind === 'task' && r.id === '9102'));
      gone.conflicts = [];
      await env.refresh(leaf, inViewRefresh(pane), gone);
      const live = liveRegion(pane);
      assert.equal(live?.textContent.trim(), ITEM_GONE, 'task removal must use the list sentence');
      await env.refresh(leaf, inViewRefresh(pane), rich);
      await reopen(pane);
      const detail = detailPane(pane, '작업 상세');
      assert.ok(detail?.textContent.includes(rich.records[1].body.note), 'returned task detail not shown');
      assert.match(detail.textContent, /Rich-conflict-only-[AB]/,
        'real conflict of the returned task is hidden');
    });
}

test('conflict drop on a current record never switches to its legacy twin', async t => {
  const env = await host(t, 360);
  const twin = richState('Twin-');
  twin.records.push({ source: 'legacy', kind: 'task', id: '9102', revision: 1,
    body: { title: 'Twin-Legacy-Cobalt', project: 'Fixture', status: 'doing', priority: 'high',
      note: 'Twin-legacy-detail' } });
  const current = twin.records.find(r => r.source === 'current' && r.id === '9102').body;
  const leaf = await env.run(SNAPSHOT_COMMAND);
  snapshotType(env, leaf);
  await leaf.finish(twin);
  const { pane } = leaf;
  await pickConflictB(pane);
  assert.ok(pane.textContent.includes('Twin-conflict-only-B'), 'current conflict B not shown');
  const without = structuredClone(twin);
  without.conflicts = without.conflicts.filter(c => c.changeId !== 'chg-b');
  await env.refresh(leaf, inViewRefresh(pane), without);
  assert.equal(pane.all().find(el => el.dataset.pane)?.dataset.pane, 'detail', 'current detail left');
  const head = pane.all().find(el => el.dataset.fid === 'detail-head');
  assert.ok(head && head.textContent.includes(current.title), 'current record detail not kept');
  assert.ok(!head.textContent.includes('Twin-Legacy-Cobalt'), 'switched to the legacy twin');
  const detail = detailPane(pane, '작업 상세');
  assert.ok(!detail?.textContent.includes('Twin-legacy-detail'), 'legacy twin detail shown');
  assert.ok(!pane.textContent.includes('Twin-conflict-only-B'), 'removed conflict B shown');
  const live = liveRegion(pane);
  assert.equal(live?.textContent.trim(), CONFLICT_GONE, 'conflict-only drop announcement');
});

// In the plugin's main.js, knowledgeSection attaches notes whose body.taskId names the task and
// renders `rowFid('kn', n)` chips; rowFid gives 'legacy:task:<id>' to a legacy row
// whose current twin exists.
function announcements(pane, wording) {
  return pane.all().filter(el => 'aria-live' in el.attrs)
    .reduce((count, el) => count + el.textContent.split(wording).length - 1, 0);
}
function twinState(prefix) {
  const twin = richState(prefix);
  twin.records.push({ source: 'legacy', kind: 'task', id: '9102', revision: 1,
    body: { title: prefix + 'Legacy-Cobalt', project: 'Fixture', status: 'doing', priority: 'high',
      note: prefix + 'legacy-detail' } });
  return twin;
}

for (const removed of [true, false]) {
  test('note opened through a kn: chip keeps its detail after conflict B is ' +
    (removed ? 'removed' : 'kept'), async t => {
    const env = await host(t, 360);
    const snapshot = richState('Kn-');
    const note = snapshot.records.find(r => r.kind === 'note' && r.id === 'alpha').body;
    note.taskId = '9102';
    const leaf = await env.run(SNAPSHOT_COMMAND);
    snapshotType(env, leaf);
    await leaf.finish(snapshot);
    const { pane } = leaf;
    await pickConflictB(pane);
    assert.ok(pane.textContent.includes('Kn-conflict-only-B'), 'conflict B not shown on 9102');
    await clickFid(pane, 'kn:alpha');
    const opened = pane.all().find(el => el.dataset.fid === 'detail-head')?.textContent;
    assert.ok(opened?.includes(note.title), 'kn: chip did not open note alpha');
    const next = structuredClone(snapshot);
    if (removed) next.conflicts = next.conflicts.filter(c => c.changeId !== 'chg-b');
    const kept = step => {
      assert.equal(pane.all().find(el => el.dataset.pane)?.dataset.pane, 'detail', step + ': note detail left');
      assert.equal(pane.all().find(el => el.dataset.fid === 'detail-head')?.textContent, opened,
        step + ': note detail head changed');
      assert.ok(!pane.textContent.includes('Kn-conflict-only-B'), step + ': conflict B body shown');
      assert.equal(announcements(pane, ITEM_GONE), 0, step + ': return-to-list sentence');
    };
    await env.refresh(leaf, inViewRefresh(pane), next);
    kept('refresh 1');
    if (removed) {
      assert.ok(announcements(pane, CONFLICT_GONE) <= 1, 'refresh 1: conflict sentence repeated');
      await env.refresh(leaf, inViewRefresh(pane), next);
      kept('refresh 2');
    }
    assertNoAnnouncement(pane, removed ? 'refresh 2' : 'refresh 1');
  });
}

for (const removed of [true, false]) {
  test('legacy twin opened by its own row stays put when the current conflict is ' +
    (removed ? 'removed' : 'kept'), async t => {
    const env = await host(t, 360);
    const twin = twinState('Twin-');
    const leaf = await env.run(SNAPSHOT_COMMAND);
    snapshotType(env, leaf);
    await leaf.finish(twin);
    const { pane } = leaf;
    await pickConflictB(pane);
    assert.ok(pane.textContent.includes('Twin-conflict-only-B'), 'current conflict B not shown');
    await go(pane, 'bench');
    await clickFid(pane, 'legacy:task:9102');
    const legacyHead = () => pane.all().find(el => el.dataset.fid === 'detail-head')?.textContent ?? '';
    assert.ok(legacyHead().includes('Twin-Legacy-Cobalt'), 'legacy row did not open the legacy twin');
    const next = structuredClone(twin);
    if (removed) next.conflicts = next.conflicts.filter(c => c.changeId !== 'chg-b');
    await env.refresh(leaf, inViewRefresh(pane), next);
    assert.equal(pane.all().find(el => el.dataset.pane)?.dataset.pane, 'detail', 'legacy detail left');
    assert.ok(legacyHead().includes('Twin-Legacy-Cobalt'), 'legacy twin detail not kept');
    const detail = detailPane(pane, '작업 상세');
    assert.ok(detail?.textContent.includes('Twin-legacy-detail'), 'legacy twin detail body missing');
    assert.doesNotMatch(detail.textContent, /Twin-conflict-only-[AB]/,
      'current record conflict shown on the legacy twin');
    assertNoAnnouncement(pane, 'after refresh');
  });
}

const duplicates = {
  'session id': s => { s.sessions.push({ ...s.sessions[0], role: 'second' }); },
  'host id': s => { s.hosts.push({ ...s.hosts[0], name: 'Dup-Second host' }); },
  'conflict slot': s => { s.conflicts[1].slot = s.conflicts[0].slot; },
  'conflict changeId': s => { s.conflicts[1].changeId = s.conflicts[0].changeId; },
};
for (const [name, mutate] of Object.entries(duplicates)) {
  test('duplicate ' + name + ' is refused with a visible error and no data', async t => {
    const env = await host(t, 1180);
    const bad = richState('Dup-');
    mutate(bad);
    assert.equal(env.plugin.constructor.isStateShape(bad), true, 'fixture must pass the shape gate');
    const leaf = await env.run(SNAPSHOT_COMMAND);
    snapshotType(env, leaf);
    await leaf.finish(bad);
    const text = leaf.pane.visible();
    assert.doesNotMatch(text, /Dup-|sess-1|host-1/, 'refused snapshot rendered data');
    assert.ok(!leaf.pane.all().some(el => /^(nav|task|note):/.test(el.dataset.fid ?? '')),
      'renderer mounted for a refused snapshot');
    assert.match(text, /unavailable|could not|invalid|refused|error|오류|거부|불러오지 못|잘못|유효하지/i,
      'no visible error');
  });
}

test('empty task, note and session detail panes offer Back', async t => {
  const env = await host(t, 360);
  const empty = { ...state('Empty-'), records: [], slots: 0, capabilities: { sessions: true } };
  const leaf = await env.run(SNAPSHOT_COMMAND);
  snapshotType(env, leaf);
  await leaf.finish(empty);
  const { pane } = leaf;
  for (const [id, label] of [['bench', '작업 상세'], ['know', '노트 상세'], ['sess', '세션 상세']]) {
    await go(pane, id);
    const detail = pane.exposed().find(el => el.attrs['aria-label'] === label);
    assert.ok(detail, 'missing ' + label + ' pane');
    const back = detail.exposed().find(el => el.tag === 'button' && (el.dataset.fid === 'back' ||
      /목록|뒤로|back/i.test(el.visible() + ' ' + (el.attrs['aria-label'] ?? ''))));
    assert.ok(back, label + ' has no Back control');
    honest(pane, id + ' empty');
  }
});

test('no snapshot view claims live sync state', async t => {
  const env = await host(t, 1180);
  const leaf = await env.run(SNAPSHOT_COMMAND);
  snapshotType(env, leaf);
  await leaf.finish(richState('Plain-'));
  for (const id of Object.keys(NAV_LABEL)) {
    await go(leaf.pane, id);
    honest(leaf.pane, id + ' view');
  }
});

const candidateMain = process.env.CANDIDATE_MAIN;
// Full pin copied from tools/release/build-obsidian-native.mjs
// (`pin(original, ...)`): sha256 of apps/obsidian-plugin/main.js without its snapshot blocks.
const CANDIDATE_SHA256 = 'ae4d73f754b33c87162246cafc94f6b8eb1c0e1e2123208bec73ea12d4f2f16b';
test('plugin source equals the pinned plugin source outside snapshot blocks', () => {
  assert.match(CANDIDATE_SHA256, /^ae4d73f7[0-9a-f]{56}$/, 'pinned plugin source digest is not a full sha256');
  const kept = [];
  let open = false, blocks = 0;
  for (const line of source.split('\n')) {
    const marker = line.trim();
    if (marker === '// snapshot begin') {
      assert.ok(!open, 'nested snapshot begin');
      open = true;
      blocks++;
    } else if (marker === '// snapshot end') {
      assert.ok(open, 'snapshot end without begin');
      open = false;
    } else if (!open) kept.push(line);
  }
  assert.ok(!open, 'unterminated snapshot block');
  assert.ok(blocks > 0, 'no snapshot blocks found');
  const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
  if (candidateMain) {
    assert.equal(sha256(readFileSync(candidateMain)), CANDIDATE_SHA256,
      'CANDIDATE_MAIN is not the pinned plugin source (main.js)');
    assert.equal(sha256(kept.join('\n')), sha256(readFileSync(candidateMain)),
      'main.js differs from the pinned plugin source in CANDIDATE_MAIN outside snapshot blocks');
  }
  assert.equal(sha256(kept.join('\n')), CANDIDATE_SHA256,
    'main.js differs from the pinned plugin source outside snapshot blocks');
});

test('harness control only: hidden detail and unchanged clicks cannot pass', async () => {
  const pane = new Element('div', 360);
  const detail = pane.createDiv({ text: data.records[0].body.note });
  detail.hidden = true;
  for (const { body } of data.records.filter(r => r.kind === 'task')) {
    const button = pane.createEl('button');
    button.createSpan({ text: body.title });
  }
  await assert.rejects(browse(pane), /selection must reveal/);
  pane.children[1].addEventListener('click', () => { detail.hidden = false; });
  await browse(pane);
});

// Exercise the local web helpers separately, without booting web or seeding plugin state.
test('real web snapshot validator and renderer DOM primitives', () => {
  const web = readFileSync(join(root, 'apps/web/index.html'), 'utf8');
  const functions = ['uniqueHeads', 'validSnapshot', 'appendKids', 'h', 's', 'listKeys'];
  const snippets = ['str', 'obj', 'sourceOf', 'SVG_NS'].map(name =>
    web.split('\n').find(line => line.startsWith('const ' + name + ' = ')));
  for (const name of functions) {
    const start = web.indexOf('\nfunction ' + name + '(');
    assert.ok(start >= 0, name);
    const end = web.indexOf('\n}', start);
    assert.ok(end > start);
    snippets.push(web.slice(start, end + 2));
  }
  const document = makeDocument(520);
  const { validSnapshot, h, s, listKeys } = vm.runInNewContext(
    snippets.join('\n') + '\n({ validSnapshot, h, s, listKeys })', { document },
    { timeout: 1000, contextCodeGeneration: { strings: false, wasm: false } });
  for (const fixture of [data, state('Retired-')]) {
    assert.equal(validSnapshot(JSON.parse(JSON.stringify(fixture))), true);
    assert.equal(validSnapshot({ ...fixture, records: [...fixture.records, fixture.records[0]] }), false);
  }
  const rows = ['first', 'second'].map(id =>
    h('button', { class: 'row-item', 'data-fid': id }, s('svg', {}), id));
  const list = h('ul', { onkeydown: listKeys }, rows);
  document.body.replaceChildren(list);
  rows[0].focus();
  rows[0].fire('keydown', 'ArrowDown');
  assert.equal(document.activeElement, rows[1]);
  assert.equal(list.querySelectorAll('[data-fid]')[1].dataset.fid, 'second');
  assert.match(document.body.visible(), /second/);
});
