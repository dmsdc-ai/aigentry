import { documentTransport, clock, layoutReady } from './helpers/obsidian-host.mjs';
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";

// DOM scaffold adapted from the unchanged coexist suite. It executes no HTML.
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
    this.ownerDocument?.observeText?.(this);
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

const root = process.env.WORKBENCH_ROOT || join(import.meta.dirname, '..');
const filename = join(root, 'apps/obsidian-plugin/main.js');
const source = readFileSync(filename, 'utf8');
const ORIGIN = 'http://127.0.0.1:47913';
const SNAPSHOT = 'open-aigentry-snapshot';
const FRAMED = 'open-aigentry-workbench';
const CONFLICT_GONE = '선택한 충돌을 더 이상 확인할 수 없습니다. 항목은 그대로 표시합니다.';
const ITEM_GONE = '새로고침 후 선택한 항목을 확인할 수 없어 목록으로 돌아왔습니다.';

// Static synthetic scenarios; no server or evidence-directory dependency.
const scenarios = JSON.parse(readFileSync(new URL('./fixtures/obsidian-live.json', import.meta.url), 'utf8'));
const state = name => structuredClone(scenarios[name]);
const INERT_PAGE = '<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>Fixture</title></head><body><p>테스트용 가상 서버입니다. 이 페이지에는 기능이 없습니다.</p></body></html>';
// A delivery opportunity, NOT a screen reader: a polite region must already
// have been exposed empty at a checkpoint before its text mutation counts.
// Connecting a populated node, same-update insertion, hidden nodes and detached
// nodes do not count. The actual VoiceOver acceptance check remains mandatory.
function observeLive(document) {
  let exposed = new Set();
  const delivered = [], mutations = [];
  document.observeText = node => {
    if (node.attrs['aria-live'] !== 'polite' || !node.textContent.trim()) return;
    const text = node.textContent.trim();
    const eligible = exposed.has(node) && document.body.exposed().includes(node);
    mutations.push({ text, eligible });
    if (eligible) delivered.push(text);
  };
  return { delivered, mutations, checkpoint() {
    exposed = new Set(document.body.exposed().filter(node =>
      node.attrs['aria-live'] === 'polite' &&
      (exposed.has(node) || !node.textContent.trim())));
  } };
}

async function host(t, width = 360, reply = { headers: { 'content-type': 'text/html' }, body: INERT_PAGE }, { layoutInitiallyReady = true } = {}) {
  const document = makeDocument(width), live = observeLive(document);
  const commands = new Map(), factories = new Map(), leaves = [], requests = [];
  const pending = [], intervals = new Map(), forbidden = [];
  const timers = clock(), transport = documentTransport(reply), layout = layoutReady(layoutInitiallyReady);
  const ribbons = [], revealed = [];
  let sequence = 0;
  const deny = name => { forbidden.push(name); throw Error('Forbidden ' + name); };

  const window = Object.assign(new EventTarget(), {
    document, HTMLElement: Element, innerWidth: width,
    ...timers,
    setInterval: fn => { intervals.set(++sequence, fn); return sequence; },
    clearInterval: id => intervals.delete(id), open: () => deny('window.open'),
  });
  document.defaultView = window;
  const app = {
    get vault() { return deny('vault'); },
    workspace: {
      onLayoutReady: layout.onLayoutReady,
      getLeavesOfType: type => leaves.filter(leaf => leaf.type === type),
      revealLeaf(leaf) { revealed.push(leaf); }, openLinkText: () => deny('unexpected note handoff'),
      getLeaf() {
        const leaf = {
          async setViewState({ type }) {
            assert.ok(factories.has(type));
            this.type = type; this.view = factories.get(type)(this);
            await this.view.onOpen();
          },
          async detach() {
            leaves.splice(leaves.indexOf(this), 1);
            await this.view.onClose();
            for (const cleanup of this.view.cleanup.splice(0)) cleanup();
          },
        };
        leaves.push(leaf); return leaf;
      },
    },
  };
  const cleanups = [];
  const obsidian = {
    Notice: class {}, Setting: class {}, Platform: { isMobile: width === 360 },
    PluginSettingTab: class {},
    Plugin: class {
      app = app;
      loadData() { return { serverUrl: ORIGIN, openNotesInVault: false }; }
      saveData() { deny('saveData'); }
      registerView(type, factory) { factories.set(type, factory); }
      addCommand(command) { commands.set(command.id, command); }
      addRibbonIcon(icon, title, callback) { ribbons.push(callback); } addSettingTab() {}
    },
    ItemView: class {
      app = app;
      cleanup = [];
      constructor(leaf) {
        this.leaf = leaf;
        this.containerEl = document.body.appendChild(document.createElement('div'));
        this.containerEl.createDiv(); this.contentEl = this.containerEl.createDiv();
      }
      registerDomEvent(target, type, fn) {
        target.addEventListener(type, fn);
        const dispose = () => target.removeEventListener(type, fn);
        cleanups.push(dispose); this.cleanup.push(dispose);
      }
      register(fn) { cleanups.push(fn); }
      registerInterval(id) {
        const dispose = () => intervals.delete(id);
        cleanups.push(dispose); this.cleanup.push(dispose);
      }
    },
    requestUrl(options) {
      assert.equal(options.method, 'GET');
      assert.equal(options.url, ORIGIN + '/api/state');
      requests.push({ ...options });
      return new Promise(resolve => pending.push(resolve));
    },
  };
  const module = {};
  vm.runInNewContext(source, {
    module, URL, Event, DOMException, document, window, HTMLElement: Element, Node: Element,
    ...timers, TextDecoder,
    require: name => name === 'obsidian' ? obsidian : name === 'http' ? transport.http : name === 'buffer' ? { Buffer } : deny(name),
    fetch: () => deny('fetch'),
  }, { filename, timeout: 1000, contextCodeGeneration: { strings: false, wasm: false } });
  const plugin = new module.exports();
  await plugin.onload();
  assert.equal(requests.length, 0, 'startup must stay silent');
  assert.ok(commands.has(SNAPSHOT) && commands.has(FRAMED), 'both commands required');
  t.after(async () => {
    await plugin.onunload();
    for (const dispose of cleanups) dispose();
    assert.deepEqual(forbidden, []);
    assert.equal(pending.length, 0);
  });
  async function flush(ms = 100) { await timers.advance(ms, live.checkpoint); }
  async function answer(snapshot, drain = true) {
    assert.equal(pending.length, 1, 'exactly one explicit probe');
    pending.shift()({ status: 200, json: snapshot, text: JSON.stringify(snapshot) });
    await flush(drain ? 100 : 0);
  }
  async function open(command) {
    const before = leaves.length;
    const done = commands.get(command).callback();
    await new Promise(resolve => setImmediate(resolve));
    await answer(state('base')); await done;
    assert.equal(leaves.length, before + 1);
    return leaves.at(-1);
  }
  async function refresh(leaf, name, drain = true) {
    const control = leaf.view.contentEl.exposed().find(el => el.tag === 'button' &&
      el.dataset.fid && /다시 불러오기|새로고침/.test(
        [el.textContent, el.attrs.title, el.attrs['aria-label']].join(' ')));
    assert.ok(control, 'in-view refresh control');
    control.focus(); control.click(); await answer(state(name), drain);
  }
  return { document, live, plugin, open, refresh, flush, requests, intervals, timers, transport, answer, pending, commands, leaves, factories, app, layout, ribbons, revealed };
}

function clickFid(pane, fid) {
  const control = pane.exposed().find(el => el.dataset.fid === fid);
  assert.ok(control, 'missing control ' + fid); control.focus(); control.click();
}

test('framed view: allowed fixture frame survives its load under an app-origin parent', async t => {
  const env = await host(t);
  const snapshot = await env.open(SNAPSHOT);
  const before = snapshot.view.contentEl.textContent;
  const leaf = await env.open(FRAMED);
  assert.equal(leaf.type, 'aigentry-workbench');
  const frame = leaf.view.frame;
  assert.ok(frame && frame.tag === 'iframe', 'real framed view required');
  if (frame.attrs.srcdoc) {
    assert.equal(frame.attrs.src, undefined);
    assert.equal(frame.attrs.sandbox, '');
    assert.match(frame.attrs.srcdoc, /테스트용 가상 서버입니다/);
    assert.match(frame.attrs.srcdoc, /default-src &#39;none&#39;/);
  } else {
    assert.equal(frame.attrs.src, ORIGIN + '/');
    assert.equal(frame.attrs.sandbox, 'allow-scripts allow-forms allow-same-origin');
  }
  assert.equal(frame.attrs.referrerpolicy, 'no-referrer');
  // Model a successful local commit whose WindowProxy is cross-origin to the
  // parent. This is a positive functional case; no foreign page is executed.
  Object.defineProperty(frame.contentWindow, 'location', {
    get() { throw new DOMException('Cross-origin frame location is not readable', 'SecurityError'); },
  });
  frame.dispatchEvent(new Event('load'));
  for (const guard of env.intervals.values()) guard();
  assert.equal(snapshot.view.contentEl.textContent, before, 'snapshot leaf changed');
  assert.equal(env.requests.length, 2, 'no automatic probe on frame load');
  assert.ok(leaf.view.frame === frame && frame.parentElement,
    'allowed local frame was removed after load: ' + leaf.view.statusEl.textContent);
  assert.equal(leaf.view.statusEl.dataset.state, 'ok');
});

test('framed view control: readable local location remains framed through load and timer', async t => {
  const env = await host(t, 360, { headers: { 'content-type': 'text/html' }, body: '<html><body><main>Dynamic fixture</main></body></html>' }), leaf = await env.open(FRAMED), frame = leaf.view.frame;
  Object.defineProperty(frame.contentWindow, 'location', { value: { origin: ORIGIN } });
  frame.dispatchEvent(new Event('load'));
  for (const guard of env.intervals.values()) guard();
  assert.equal(leaf.view.frame, frame);
  assert.equal(leaf.view.statusEl.dataset.state, 'ok');
});

test('framed view negative control: an unexplained read failure cannot be blanket-suppressed', async t => {
  const env = await host(t, 360, { headers: { 'content-type': 'text/html' }, body: '<html><body><main>Dynamic fixture</main></body></html>' }), leaf = await env.open(FRAMED), frame = leaf.view.frame;
  Object.defineProperty(frame.contentWindow, 'location', {
    get() { throw Error('Unexpected location access failure'); },
  });
  frame.dispatchEvent(new Event('load'));
  assert.equal(leaf.view.frame, null, 'unknown failure must fail closed');
  assert.equal(frame.parentElement, null);
  assert.equal(leaf.view.statusEl.dataset.state, 'error');
  assert.equal(env.requests.length, 1);
});

for (const scenario of ['conflict-removed', 'task-removed']) {
  test('removal notice: ' + scenario + ' mutates an exposed polite region exactly once', async t => {
    const env = await host(t), leaf = await env.open(SNAPSHOT), pane = leaf.view.contentEl;
    assert.equal(leaf.type, 'aigentry-workbench-snapshot');
    assert.equal(pane.all().some(el => el.tag === 'iframe'), false);
    assert.deepEqual(env.live.delivered, [], 'initial load must not announce a drop');
    if (scenario === 'conflict-removed') {
      clickFid(pane, 'nav:sync');
      const pick = pane.exposed().find(el => el.tag === 'button' &&
        /"chg-b"|cq:2|슬롯 2/.test([el.dataset.owner, el.dataset.fid, el.attrs['aria-label']].join(' ')));
      assert.ok(pick); pick.focus(); pick.click();
      assert.ok(pane.textContent.includes('충돌 B 전용 본문'));
    } else {
      clickFid(pane, 'task:9102');
      assert.equal(pane.all().find(el => el.dataset.pane)?.dataset.pane, 'detail');
    }
    await env.flush();
    env.live.delivered.length = 0; env.live.mutations.length = 0;
    await env.refresh(leaf, scenario);
    const first = [...env.live.delivered];
    const mutations = [...env.live.mutations];
    if (scenario === 'conflict-removed') {
      assert.equal(pane.all().find(el => el.dataset.pane)?.dataset.pane, 'detail');
      assert.ok(pane.textContent.includes('가상 작업 B'));
      assert.doesNotMatch(pane.textContent, /충돌 [AB] 전용 본문/);
    } else {
      assert.equal(pane.all().find(el => el.dataset.pane)?.dataset.pane, 'list');
      assert.ok(!pane.textContent.includes('가상 작업 B'));
    }
    env.live.delivered.length = 0;
    await env.refresh(leaf, scenario);
    assert.deepEqual(env.live.delivered, [], 'repeat refresh must not repeat the notice');
    assert.equal(env.requests.length, 3);
    const wording = scenario === 'conflict-removed' ? CONFLICT_GONE : ITEM_GONE;
    assert.deepEqual(first, [wording],
      'expected one exposed live-region update; observed mutations: ' + JSON.stringify(mutations));
  });
}

test('removal notice negative control: unchanged selection refresh is silent', async t => {
  const env = await host(t), leaf = await env.open(SNAPSHOT);
  clickFid(leaf.view.contentEl, 'task:9102');
  await env.flush(); await env.refresh(leaf, 'base');
  assert.deepEqual(env.live.delivered, []);
  assert.ok(leaf.view.contentEl.textContent.includes('가상 작업 B'));
});

test('observer controls: attachment/text presence alone cannot satisfy delivery', () => {
  const document = makeDocument(360), live = observeLive(document);
  const region = () => {
    const el = document.createElement('div'); el.setAttr('aria-live', 'polite'); return el;
  };
  const detached = region(); detached.textContent = ITEM_GONE;
  document.body.appendChild(detached); live.checkpoint();
  assert.deepEqual(live.delivered, [], 'prepopulated region must not count');
  const immediate = document.body.appendChild(region()); immediate.textContent = ITEM_GONE;
  live.checkpoint(); assert.deepEqual(live.delivered, [], 'same-update insertion must not count');
  const hidden = document.body.appendChild(region()); hidden.hidden = true;
  live.checkpoint(); hidden.textContent = ITEM_GONE;
  assert.deepEqual(live.delivered, [], 'hidden region must not count');
  const valid = document.body.appendChild(region()); live.checkpoint();
  valid.textContent = ITEM_GONE;
  assert.deepEqual(live.delivered, [ITEM_GONE], 'exposed empty region must accept a later update');
  valid.remove(); valid.textContent = CONFLICT_GONE;
  assert.deepEqual(live.delivered, [ITEM_GONE], 'detached old region must not count');
});


const regions = pane => pane.all().filter(el => el.attrs['aria-live'] === 'polite');
const dynamicReply = { headers: { 'content-type': 'text/html' }, body: '<html><body><main>Dynamic fixture</main></body></html>' };

test('framed view: static document uses one fixed loopback GET and reconnect replaces it', async t => {
  const env = await host(t), leaf = await env.open(FRAMED);
  assert.equal(env.transport.requests.length, 1);
  const request = env.transport.requests[0].options;
  assert.deepEqual(request, { hostname: '127.0.0.1', port: '47913', path: '/', method: 'GET',
    agent: false, maxHeaderSize: 16384,
    headers: { Host: '127.0.0.1:47913', Accept: 'text/html', 'Accept-Encoding': 'identity' } });
  const old = leaf.view.frame;
  const reconnect = leaf.view.contentEl.all().find(el => el.tag === 'button' && el.textContent === 'Reconnect');
  assert.ok(reconnect); reconnect.click();
  await env.answer(state('base'));
  assert.equal(env.transport.requests.length, 2);
  assert.notEqual(leaf.view.frame, old);
  assert.equal(old.parentElement, null);
  old.dispatchEvent(new Event('load'));
  for (const guard of env.intervals.values()) guard();
  assert.equal(leaf.view.statusEl.dataset.state, 'ok');
  const counts = [env.requests.length, env.transport.requests.length];
  await leaf.view.onClose(); await env.flush(6000);
  for (const guard of env.intervals.values()) guard();
  assert.ok(leaf.view.frame === null, 'frame must be absent');
  assert.deepEqual([env.requests.length, env.transport.requests.length], counts);
});

for (const [name, reply] of [
  ['redirect status', { statusCode: 302 }],
  ['location header', { headers: { 'content-type': 'text/html', location: 'http://example.invalid/' } }],
  ['refresh header', { headers: { 'content-type': 'text/html', refresh: '0' } }],
  ['X-Frame-Options', { headers: { 'content-type': 'text/html', 'x-frame-options': 'DENY' } }],
  ['CSP frame ancestors', { headers: { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'; frame-ancestors 'none'" } }],
  ['wrong content type', { headers: { 'content-type': 'application/json' } }],
  ['incomplete body', { complete: false }],
]) {
  test('framed view: refuses ' + name + ' without a follow-up document request', async t => {
    const env = await host(t, 360, reply), leaf = await env.open(FRAMED);
    assert.ok(leaf.view.frame === null, 'frame must be absent');
    assert.equal(leaf.view.statusEl.dataset.state, 'error');
    assert.equal(env.requests.length, 1);
    assert.equal(env.transport.requests.length, 1);
  });
}

for (const end of ['close', 'reconnect']) {
  test('framed view: stale document response after ' + end + ' cannot mount', async t => {
    const env = await host(t);
    env.transport.manual();
    const opening = env.commands.get(FRAMED).callback();
    await new Promise(resolve => setImmediate(resolve));
    await env.answer(state('base'), false);
    const leaf = env.leaves.at(-1), old = env.transport.waiting.shift();
    assert.ok(old);
    if (end === 'close') await leaf.view.onClose();
    else {
      void leaf.view.mount();
      await env.answer(state('base'), false);
    }
    env.transport.respond(old, { body: INERT_PAGE });
    await env.flush(0); await opening;
    assert.equal(old.request.destroyed, true);
    assert.equal(leaf.view.frame, null, 'stale root response mounted a frame');
    if (end === 'reconnect') {
      const current = env.transport.waiting.shift();
      env.transport.respond(current, { body: INERT_PAGE });
      await env.flush();
      assert.ok(leaf.view.frame?.attrs.srcdoc);
    }
  });
}

test('framed view: dynamic guard rejects foreign navigation; message controls retain provenance checks', async t => {
  const env = await host(t, 360, dynamicReply), leaf = await env.open(FRAMED);
  const frame = leaf.view.frame;
  assert.equal(frame.attrs.src, ORIGIN + '/');
  assert.equal(frame.attrs.sandbox, 'allow-scripts allow-forms allow-same-origin');
  env.plugin.settings.openNotesInVault = true;
  for (const event of [
    { origin: 'http://example.invalid', source: frame.contentWindow, data: { type: 'aigentry:open-note', path: 'notes/fixture.md' } },
    { origin: ORIGIN, source: {}, data: { type: 'aigentry:open-note', path: 'notes/fixture.md' } },
    { origin: ORIGIN, source: frame.contentWindow, data: { type: 'unrecognized' } },
  ]) leaf.view.onFrameMessage(event);
  Object.defineProperty(frame.contentWindow, 'location', { value: { origin: 'http://example.invalid' } });
  for (const guard of env.intervals.values()) guard();
  assert.ok(leaf.view.frame === null, 'frame must be absent');
  assert.equal(leaf.view.statusEl.dataset.state, 'error');
  leaf.view.onFrameMessage({ origin: ORIGIN, source: frame.contentWindow,
    data: { type: 'aigentry:open-note', path: 'notes/fixture.md' } });
  assert.equal(env.transport.requests.length, 1);
});

test('framed view: inert frame ignores note messages and does not execute document markup', async t => {
  const env = await host(t, 360, { headers: { 'content-type': 'text/html' },
    body: '<html><body><p>&lt;script&gt;fixture marker&lt;/script&gt;</p></body></html>' });
  const leaf = await env.open(FRAMED), frame = leaf.view.frame;
  assert.ok(frame.attrs.srcdoc);
  assert.equal(frame.attrs.sandbox, '');
  assert.doesNotMatch(frame.attrs.srcdoc, /<script[\s>]/i);
  assert.match(frame.attrs.srcdoc, /&lt;script&gt;fixture marker&lt;\/script&gt;/);
  env.plugin.settings.openNotesInVault = true;
  leaf.view.onFrameMessage({ origin: ORIGIN, source: frame.contentWindow,
    data: { type: 'aigentry:open-note', path: 'notes/fixture.md' } });
});

function selectLoss(leaf, scenario) {
  const pane = leaf.view.contentEl;
  if (scenario === 'task-removed') clickFid(pane, 'task:9102');
  else {
    clickFid(pane, 'nav:sync');
    const pick = pane.exposed().find(el => el.tag === 'button' &&
      /"chg-b"|cq:2|슬롯 2/.test([el.dataset.owner, el.dataset.fid, el.attrs['aria-label']].join(' ')));
    assert.ok(pick); pick.focus(); pick.click();
  }
}

for (const scenario of ['task-removed', 'conflict-removed']) {
  test('removal notice: ' + scenario + ' retains one region, focus and other leaf across timed delivery', async t => {
    const env = await host(t), leaf = await env.open(SNAPSHOT);
    const other = env.app.workspace.getLeaf();
    await other.setViewState({ type: 'aigentry-workbench-snapshot' });
    const otherLoad = other.view.load(); await env.answer(state('base')); await otherLoad;
    const pane = leaf.view.contentEl, [region] = regions(pane);
    assert.ok(region); assert.equal(regions(pane).length, 1);
    const otherText = other.view.contentEl.textContent, otherRegion = regions(other.view.contentEl)[0];
    selectLoss(leaf, scenario); await env.flush();
    await env.flush((16 - env.timers.now % 16) % 16);
    env.live.delivered.length = 0;
    await env.refresh(leaf, scenario, false);
    assert.ok(regions(pane)[0] === region, 'live region identity changed');
    assert.equal(regions(pane).length, 1);
    assert.ok(region.isConnected);
    const focused = env.document.activeElement;
    assert.ok(pane.contains(focused), 'focus fell outside the refreshed leaf');
    assert.ok(focused.dataset.fid, 'replacement focus target missing');
    assert.deepEqual(env.live.delivered, [], 'notice delivered before animation frames');
    await env.flush(16); assert.deepEqual(env.live.delivered, []);
    await env.flush(16); assert.deepEqual(env.live.delivered, []);
    await env.flush(49); assert.deepEqual(env.live.delivered, []);
    await env.flush(1);
    assert.deepEqual(env.live.delivered, [scenario === 'task-removed' ? ITEM_GONE : CONFLICT_GONE]);
    assert.equal(env.document.activeElement, focused, 'announcement moved focus');
    assert.equal(other.view.contentEl.textContent, otherText);
    assert.ok(regions(other.view.contentEl)[0] === otherRegion, 'other leaf region changed');
    await env.refresh(leaf, scenario);
    assert.ok(regions(pane)[0] === region, 'live region identity changed');
    assert.equal(env.live.delivered.length, 1, 'second refresh repeated notice');
  });

  for (const cancel of ['close', 'settings', 'refresh', 'interaction']) {
    test('removal notice: ' + scenario + ' pending notice is cancelled by ' + cancel, async t => {
      const env = await host(t), leaf = await env.open(SNAPSHOT);
      selectLoss(leaf, scenario); await env.flush();
    await env.flush((16 - env.timers.now % 16) % 16);
    env.live.delivered.length = 0;
      await env.refresh(leaf, scenario, false);
      await env.flush(32);
      assert.deepEqual(env.live.delivered, []);
      if (cancel === 'close') await leaf.view.onClose();
      if (cancel === 'settings') leaf.view.settingsChanged();
      if (cancel === 'refresh') await env.refresh(leaf, scenario, false);
      if (cancel === 'interaction') clickFid(leaf.view.contentEl, 'nav:bench');
      await env.flush(200);
      assert.deepEqual(env.live.delivered, []);
      assert.equal(env.timers.jobs.size, 0);
    });
  }
}
