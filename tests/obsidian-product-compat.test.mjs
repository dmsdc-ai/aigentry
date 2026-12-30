import { EventEmitter } from 'node:events';
import { serveStatic } from '../apps/server/static.mjs';
import { sendJson } from '../apps/server/http.mjs';
import { clock, layoutReady } from './helpers/obsidian-host.mjs';
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";

// DOM scaffold copied from the supplied live regression suite. It executes no HTML.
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

// Static synthetic scenarios; no server or evidence-directory dependency.
const scenarios = JSON.parse(readFileSync(new URL('./fixtures/obsidian-live.json', import.meta.url), 'utf8'));
const state = name => structuredClone(scenarios[name]);
// Real static/HTTP formatters; synthetic state, no router or socket.
function productResponse(path, method = 'GET', snapshot = state('base')) {
  const res = {
    req: { method },
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = Buffer.from(body ?? ''); },
  };
  if (path === '/api/state') sendJson(res, 200, snapshot);
  else serveStatic(res, join(root, 'apps/web'), path);
  return res;
}
function documentTransport() {
  const requests = [], responses = [];
  const http = { request(options, callback) {
    assert.equal(options.method, 'GET');
    assert.equal(options.hostname, '127.0.0.1');
    assert.equal(options.path, '/');
    assert.equal(options.port, '47913');
    requests.push(options);
    const request = new EventEmitter();
    request.destroy = () => { request.destroyed = true; };
    request.end = () => queueMicrotask(() => {
      const actual = productResponse(options.path, options.method);
      responses.push(actual);
      const response = Object.assign(new EventEmitter(), {
        statusCode: actual.status, complete: true,
        headers: Object.fromEntries(Object.entries(actual.headers).map(([k,v]) => [k.toLowerCase(), v])),
        destroy() { this.destroyed = true; },
      });
      callback(response);
      if (!response.destroyed) {
        response.emit('data', actual.body);
        response.emit('end');
      }
    });
    return request;
  } };
  return { http, requests, responses };
}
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

async function host(t, width = 360) {
  const document = makeDocument(width), live = observeLive(document);
  const commands = new Map(), factories = new Map(), leaves = [], requests = [];
  const pending = [], intervals = new Map(), forbidden = [];
  const timers = clock(), transport = documentTransport(), layout = layoutReady(true);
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
    const actual = productResponse('/api/state', 'GET', snapshot);
    pending.shift()({ status: actual.status, headers: actual.headers, json: JSON.parse(actual.body), text: actual.body.toString('utf8') });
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
  return { document, live, plugin, open, flush, requests, intervals, timers, transport, answer, pending, commands, leaves, factories, app, layout, ribbons, revealed };
}

function selectTask(pane) {
  const tasks = state('base').records.filter(r => r.kind === 'task');
  const before = pane.visible();
  for (const task of tasks) assert.ok(before.includes(task.body.title), 'task list must expose ' + task.id);
  const task = tasks.find(r => before.includes(r.body.title) && !before.includes(r.body.note));
  assert.ok(task, 'must expose a task whose detail is not already displayed');
  const label = pane.exposed().find(el => el.text === task.body.title);
  assert.ok(label, 'task title must be exposed');
  label.click();
  assert.ok(pane.visible().includes(task.body.note), 'click must expose matching task detail');
}

test('actual web bytes and response policy remain intact for GET and HEAD', () => {
  const bytes = readFileSync(join(root, 'apps/web/index.html'));
  for (const path of ['/', '/index.html']) {
    const get = productResponse(path);
    assert.equal(get.status, 200);
    assert.deepEqual(get.body, bytes);
    assert.match(get.headers['Content-Security-Policy'], /(?:^|; )frame-ancestors 'none'(?:;|$)/);
    assert.equal(get.headers['Cross-Origin-Resource-Policy'], 'same-origin');
    assert.equal(get.headers['Access-Control-Allow-Origin'], undefined);
    const head = productResponse(path, 'HEAD');
    assert.equal(head.body.length, 0);
    assert.equal(head.headers['Content-Length'], bytes.length);
  }
});

for (const width of [1180, 360]) {
  test('actual product policy: legacy denial then explicit native selection at ' + width, async t => {
    const env = await host(t, width);
    const legacy = await env.open(FRAMED);
    const pane = legacy.view.contentEl;
    assert.equal(legacy.view.statusEl.dataset.state, 'error');
    assert.equal(legacy.view.statusEl.textContent, 'Local document unavailable');
    assert.match(pane.visible(), /The local document could not be displayed safely/);
    assert.match(pane.visible(), /Redirects, framing restrictions and unverifiable transports are refused/);
    assert.equal(legacy.view.frame, null);
    assert.equal(pane.all().some(el => el.tag === 'iframe'), false);
    assert.equal(env.leaves.length, 1, 'no automatic snapshot switch');
    assert.equal(env.requests.length, 1);
    assert.equal(env.transport.requests.length, 1);
    assert.deepEqual(env.transport.responses[0].body, readFileSync(join(root, 'apps/web/index.html')));
    for (const task of state('base').records.filter(r => r.kind === 'task')) {
      assert.ok(!pane.visible().includes(task.body.title), 'legacy denial is not task browsing');
    }
    const before = pane.visible();
    const native = await env.open(SNAPSHOT);
    assert.equal(native.view.statusEl.dataset.state, 'ok');
    assert.equal(native.type, 'aigentry-workbench-snapshot');
    assert.equal(native.view.contentEl.all().some(el => el.tag === 'iframe'), false);
    selectTask(native.view.contentEl);
    assert.equal(pane.visible(), before, 'native selection must leave legacy leaf unchanged');
    assert.equal(env.requests.length, 2, 'one state GET per explicit command');
    for (const request of env.requests) {
      assert.deepEqual(request, { url: ORIGIN + '/api/state', method: 'GET', throw: false });
    }
    assert.equal(env.plugin.settings.openNotesInVault, false);
    assert.equal(env.transport.requests.length, 1, 'native view never requests a document');
    await env.flush(6000);
    assert.equal(env.requests.length, 2, 'no automatic retry');
    assert.equal(env.leaves.length, 2);
    t.diagnostic('Legacy: Local document unavailable; no task browsing. Explicit native: task selected with matching detail.');
  });
  test('native command alone browses without a dynamic frame at ' + width, async t => {
    const env = await host(t, width), leaf = await env.open(SNAPSHOT);
    assert.equal(leaf.view.statusEl.dataset.state, 'ok');
    selectTask(leaf.view.contentEl);
    assert.equal(env.transport.requests.length, 0);
    assert.equal(env.requests.length, 1);
    assert.equal(env.document.all().some(el => el.tag === 'iframe'), false);
  });
}

