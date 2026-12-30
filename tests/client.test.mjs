// Tests for the aigentry clients: the Obsidian plugin, the web
// app shell / service worker and the desktop launcher.
//
// Node >= 18 builtins only (node:test, node:assert, node:fs, node:path, node:url).
// Fully offline and synthetic: no server is started, no port is bound, no
// browser or Obsidian runtime is used, no process is spawned and no file
// outside this repository is read. The Obsidian plugin and the service worker
// are loaded as source into a stub scope, so their runtime branches are
// exercised against fakes rather than against the real hosts.
//
// Run:  node --test tests/

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as launcher from '../apps/desktop/launcher.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const PLUGIN_MAIN = path.join(root, 'apps', 'obsidian-plugin', 'main.js');
const PLUGIN_MANIFEST = path.join(root, 'apps', 'obsidian-plugin', 'manifest.json');
const PLUGIN_STYLES = path.join(root, 'apps', 'obsidian-plugin', 'styles.css');
const WEB_MANIFEST = path.join(root, 'apps', 'web', 'manifest.webmanifest');
const WEB_SW = path.join(root, 'apps', 'web', 'sw.js');
const WEB_ICON = path.join(root, 'apps', 'web', 'icon.svg');

const read = file => fs.readFileSync(file, 'utf8');
const readJson = file => JSON.parse(read(file));

/**
 * Evaluate a CommonJS-style client file in a controlled scope. The file never
 * reaches the real `require`, `self`, `window` or `fetch`: each of those is a
 * parameter supplied here, so loading it cannot start a worker, reach an
 * Obsidian runtime it was not given, or open a socket. `fetch` defaults to a
 * stub that refuses, which is what keeps these tests offline.
 */
function loadClient(file, globals = {}) {
  const names = ['module', 'exports', 'require', 'self', 'window', 'fetch'];
  const module = { exports: {} };
  const defaults = {
    require: name => { throw new Error("Cannot find module '" + name + "'"); },
    fetch: async () => { throw new Error('offline test: the network is not available'); },
  };
  const scope = { ...defaults, ...globals, module, exports: module.exports };
  new Function(...names, read(file))(...names.map(name => scope[name]));
  return module.exports;
}

/** The plugin without an Obsidian runtime: pure helpers only. */
const plugin = loadClient(PLUGIN_MAIN);

/** A GET /api/state body in the shared contract shape. */
function stateFixture(overrides = {}) {
  return {
    schemaVersion: 1,
    slots: 3,
    records: [{ source: 'current', kind: 'task', id: '642.2', revision: 2, body: { title: 'x', project: 'p', status: 'doing', priority: 'high', note: '' } }],
    conflicts: [],
    sessions: [],
    hosts: [],
    devices: [],
    capabilities: { sessions: false },
    storeId: 'store-1',
    ...overrides,
  };
}

/* ================================================================== *
 * Obsidian plugin — loopback URL policy
 * ================================================================== */

test('plugin accepts only a bare loopback origin', () => {
  for (const value of ['http://127.0.0.1:7777', 'http://localhost:7777', 'http://[::1]:7777', 'http://127.0.0.1:1024', 'http://127.0.0.1:65535']) {
    const parsed = plugin.parseLoopbackUrl(value);
    assert.equal(parsed.ok, true, value + ' should be accepted');
    assert.equal(parsed.url, parsed.origin + '/');
    assert.match(parsed.origin, /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/);
  }
  // A trailing slash is the same origin, normalised to one stored form.
  assert.equal(plugin.parseLoopbackUrl('http://127.0.0.1:7777/').origin, 'http://127.0.0.1:7777');
  assert.equal(plugin.parseLoopbackUrl('http://127.0.0.1:7777/').port, 7777);
});

test('plugin refuses every address that is not a fixed loopback origin', () => {
  const refused = [
    'https://127.0.0.1:7777',          // not http
    'http://example.com:7777',         // foreign host
    'http://127.0.0.2:7777',           // loopback range, but not an allowed literal
    'http://0.0.0.0:7777',             // all interfaces
    'http://[::ffff:127.0.0.1]:7777',  // mapped form
    'http://user:pass@127.0.0.1:7777', // credentials
    'http://127.0.0.1:7777@evil.test', // host is evil.test
    'http://127.0.0.1:7777/app',       // carries a path
    'http://127.0.0.1:7777/?x=1',      // carries a query
    'http://127.0.0.1:7777/#f',        // carries a fragment
    'http://127.0.0.1',                // no port
    'http://127.0.0.1:80',             // privileged port
    'http://127.0.0.1:70000',          // out of range
    'http://127.0.0.1:0',
    'file:///etc/hosts',
    'javascript:alert(1)',
    'data:text/html,<b>',
    '//127.0.0.1:7777',
    ' http://127.0.0.1:7777',          // untrimmed
    '',
    'http://127.0.0.1:7777/' + 'a'.repeat(80), // over the length cap
  ];
  for (const value of refused) {
    const parsed = plugin.parseLoopbackUrl(value);
    assert.equal(parsed.ok, false, value + ' must be refused');
    assert.equal(typeof parsed.reason, 'string');
    assert.ok(parsed.reason.length > 0);
    assert.equal(parsed.url, undefined);
  }
  for (const value of [undefined, null, 7777, {}, [], true]) {
    assert.equal(plugin.parseLoopbackUrl(value).ok, false);
  }
});

test('plugin frame sandbox cannot escape the frame', () => {
  const tokens = plugin.FRAME_SANDBOX.split(' ');
  assert.deepEqual(tokens.sort(), ['allow-forms', 'allow-same-origin', 'allow-scripts']);
  for (const escape of ['allow-top-navigation', 'allow-top-navigation-by-user-activation', 'allow-popups', 'allow-modals', 'allow-downloads', 'allow-presentation']) {
    assert.ok(!tokens.includes(escape), 'sandbox must not grant ' + escape);
  }
});

/* ================================================================== *
 * Obsidian plugin — settings, state gate, vault handoff
 * ================================================================== */

test('plugin settings fall back to the default instead of trusting stored data', () => {
  for (const stored of [undefined, null, [], 'nonsense', 42]) {
    const { settings, notes } = plugin.sanitizeSettings(stored);
    assert.deepEqual(settings, { ...plugin.DEFAULT_SETTINGS });
    assert.deepEqual(notes, []);
  }

  const valid = plugin.sanitizeSettings({ serverUrl: 'http://localhost:8123/', openNotesInVault: false });
  assert.deepEqual(valid.settings, { serverUrl: 'http://localhost:8123', openNotesInVault: false });
  assert.deepEqual(valid.notes, []);

  const repaired = plugin.sanitizeSettings({ serverUrl: 'http://evil.test:7777', openNotesInVault: 'yes' });
  assert.equal(repaired.settings.serverUrl, plugin.DEFAULT_SETTINGS.serverUrl);
  assert.equal(repaired.settings.openNotesInVault, plugin.DEFAULT_SETTINGS.openNotesInVault);
  assert.equal(repaired.notes.length, 2);

  // Unknown fields are dropped, not carried forward.
  const extra = plugin.sanitizeSettings({ serverUrl: 'http://127.0.0.1:7777', vaultPath: '/Users/x/vault', token: 'secret' });
  assert.deepEqual(Object.keys(extra.settings).sort(), ['openNotesInVault', 'serverUrl']);
});

test('plugin state gate accepts the contract and refuses anything else', () => {
  assert.equal(plugin.isStateShape(stateFixture()), true);
  assert.equal(plugin.isStateShape(stateFixture({ capabilities: { sessions: true } })), true);

  const broken = [
    stateFixture({ schemaVersion: 2 }),
    stateFixture({ schemaVersion: '1' }),
    stateFixture({ slots: '3' }),
    stateFixture({ records: {} }),
    stateFixture({ conflicts: undefined }),
    stateFixture({ sessions: null }),
    stateFixture({ hosts: 'none' }),
    stateFixture({ devices: 0 }),
    stateFixture({ capabilities: {} }),
    stateFixture({ capabilities: { sessions: 'false' } }),
    stateFixture({ capabilities: null }),
    stateFixture({ storeId: 7 }),
    null, undefined, [], 'ok', 1,
  ];
  for (const value of broken) assert.equal(plugin.isStateShape(value), false, JSON.stringify(value));
});

test('plugin status line reports records, slots and conflicts', () => {
  assert.equal(plugin.describeState(stateFixture()), '1 records · 3 slots · no conflicts · sessions off');
  assert.equal(
    plugin.describeState(stateFixture({ conflicts: [{ slot: 4 }], capabilities: { sessions: true } })),
    '1 records · 3 slots · 1 conflict · sessions live');
  assert.match(plugin.describeState(stateFixture({ conflicts: [{ slot: 4 }, { slot: 5 }] })), /2 conflicts/);
});

test('plugin only ever opens a safe vault-relative markdown path', () => {
  for (const value of ['N-07.md', 'Notes/N-07.md', 'a/b/c/note.md', 'note with spaces.md', '작업.md', 'Notes/N-07.MD']) {
    assert.equal(plugin.isOpenableVaultPath(value), true, value + ' should be openable');
  }
  const refused = [
    '../outside.md', 'a/../../b.md', '/abs/note.md', 'C:\\vault\\note.md', 'a\\b.md',
    'http://evil.test/note.md', 'file:///note.md', 'a//b.md', '.hidden/note.md', '.obsidian/config.md',
    'note.txt', 'note', '', ' note.md', 'note.md ', 'a/./b.md', 'a/b//x.md',
    'x'.repeat(260) + '.md', 'note\u0000.md', 'note\n.md',
  ];
  for (const value of refused) assert.equal(plugin.isOpenableVaultPath(value), false, JSON.stringify(value) + ' must be refused');
  for (const value of [undefined, null, 5, {}, ['a.md']]) assert.equal(plugin.isOpenableVaultPath(value), false);
});

test('plugin reads only a well formed open-note message', () => {
  assert.deepEqual(plugin.readOpenNoteMessage({ type: plugin.OPEN_NOTE_MESSAGE, path: 'Notes/N-07.md' }), { path: 'Notes/N-07.md' });
  // Extra fields are ignored rather than forwarded.
  assert.deepEqual(plugin.readOpenNoteMessage({ type: plugin.OPEN_NOTE_MESSAGE, path: 'N-07.md', write: true }), { path: 'N-07.md' });
  for (const data of [
    null, undefined, 'aigentry:open-note', 42, [],
    { type: 'aigentry:read-note', path: 'N-07.md' },
    { type: plugin.OPEN_NOTE_MESSAGE },
    { type: plugin.OPEN_NOTE_MESSAGE, path: '../../.ssh/id_rsa.md' },
    { type: plugin.OPEN_NOTE_MESSAGE, path: 42 },
  ]) {
    assert.equal(plugin.readOpenNoteMessage(data), null, JSON.stringify(data));
  }
});

/* ================================================================== *
 * Obsidian plugin — delivered source invariants
 * ================================================================== */

test('plugin source reads no vault contents and reaches no network beyond the fixed loopback address', () => {
  const source = read(PLUGIN_MAIN);
  for (const pattern of [
    /vault\s*\.\s*read/, /vault\s*\.\s*adapter/, /cachedRead/, /getMarkdownFiles/, /getAllLoadedFiles/,
    /\bfetch\s*\(/, /XMLHttpRequest/, /WebSocket/, /require\s*\(\s*['"]node:/, /child_process/,
    /allow-top-navigation/, /allow-popups/,
  ]) {
    assert.ok(!pattern.test(source), 'plugin source must not contain ' + pattern);
  }
  // Exactly the host API and two Node modules, once each and only by fixed name.
  const required = [...source.matchAll(/require\s*\(\s*['"]([^'"]+)['"]\s*\)/g)].map(m => m[1]);
  assert.deepEqual(required.sort(), ['buffer', 'http', 'obsidian']);
  assert.equal(source.match(/\brequire\b/g).length, required.length, 'every require must be one of those calls');
  assert.ok(!/\bimport\b/.test(source), 'plugin source must not import');
  // http may only open the one local request, and buffer may only join its bytes.
  const count = text => source.split(text).length - 1;
  assert.equal(count("require('http').request("), 1);
  assert.equal(count("require('buffer').Buffer.concat("), 1);
  // The SVG namespace is a name, not an address: one constant with one use.
  const namespace = "const SVG_NS = 'http://www.w3.org/2000/svg';";
  assert.equal(count(namespace), 1);
  assert.equal(count('document.createElementNS(SVG_NS, tag)'), 1);
  assert.equal(source.match(/\bSVG_NS\b/g).length, 2);
  // Every other absolute URL is http on a loopback host. The host name must end
  // there, and nothing may turn it into user info for another host.
  for (const url of source.replace(namespace, '').match(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi) ?? []) {
    assert.match(url, /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?=[:/]|$)[^@]*$/, url + ' is not loopback');
  }
});

test('plugin manifest is a valid Obsidian manifest', () => {
  const manifest = readJson(PLUGIN_MANIFEST);
  assert.equal(manifest.id, 'aigentry-workbench');
  assert.equal(typeof manifest.name, 'string');
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.match(manifest.minAppVersion, /^\d+\.\d+\.\d+$/);
  assert.equal(typeof manifest.description, 'string');
  // The view embeds a loopback http frame, which only the desktop app can do.
  assert.equal(manifest.isDesktopOnly, true);
});

test('plugin styles only theme the frame chrome', () => {
  const css = read(PLUGIN_STYLES);
  assert.match(css, /\.aigentry-view/);
  assert.match(css, /\.aigentry-frame/);
  assert.match(css, /\.aigentry-status\[data-state='error'\]/);
  // No external resource of any kind.
  assert.ok(!/@import/.test(css));
  assert.ok(!/url\(\s*['"]?(https?:|\/\/)/.test(css));
});

/* ================================================================== *
 * Obsidian plugin — wiring against a stub Obsidian runtime
 * ================================================================== */

/** The smallest Obsidian API surface the plugin actually touches. */
function stubObsidian(calls) {
  class Plugin {
    constructor(app, manifest) { this.app = app; this.manifest = manifest; }
    async loadData() { return calls.stored; }
    async saveData(data) { calls.saved.push(data); }
    registerView(type, factory) { calls.views.push({ type, factory }); }
    addRibbonIcon(icon, title, callback) { calls.ribbons.push({ icon, title, callback }); return {}; }
    addCommand(command) { calls.commands.push(command); }
    addSettingTab(tab) { calls.tabs.push(tab); }
  }
  class ItemView {
    constructor(leaf) { this.leaf = leaf; this.containerEl = { children: [] }; }
    registerDomEvent() {}
    registerInterval() {}
  }
  class PluginSettingTab {
    constructor(app, plugin) { this.app = app; this.plugin = plugin; }
  }
  class Setting {
    constructor() { calls.settings.push(this); }
    setName() { return this; }
    setDesc() { return this; }
    addText() { return this; }
    addToggle() { return this; }
  }
  const Notice = class { constructor(message) { calls.notices.push(message); } };
  const requestUrl = async request => { calls.requests.push(request); throw new Error('offline test: no request is performed'); };
  return { Plugin, ItemView, PluginSettingTab, Setting, Notice, requestUrl };
}

/** Resolves only the modules given here and records every name the plugin asks for. */
function stubRequire(modules, loaded) {
  return name => {
    loaded.push(name);
    if (!Object.hasOwn(modules, name)) throw new Error("Cannot find module '" + name + "'");
    return modules[name];
  };
}

/** Delivers one prepared response. Nothing follows a destroyed response. */
function answerRequest(call, { statusCode = 200, headers = {}, complete = true, body = ['<html><body><p>Local page</p></body></html>'] }) {
  const listeners = {};
  let destroyed = false;
  call.args[1]({
    statusCode,
    complete,
    headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
    on(name, listener) { listeners[name] = listener; },
    destroy() { destroyed = true; },
  });
  for (const part of body) {
    if (destroyed || !listeners.data) break;
    call.partsRead++;
    listeners.data(Buffer.from(part));
  }
  if (!destroyed) listeners.end?.();
}

/**
 * A recording stand-in for Node's http module. It answers from memory and opens
 * no socket. Every property read on the module or on a request is recorded, so
 * any use beyond the one expected request is visible to the test.
 */
function stubHttp(reply = {}) {
  const used = [];
  const requests = [];
  const recorded = (target, names) => new Proxy(target, {
    get(object, name) { names.push(String(name)); return object[name]; },
  });
  const module = recorded({
    request(...args) {
      const call = { args, used: [], written: [], ended: [], partsRead: 0 };
      requests.push(call);
      return recorded({
        on() {},
        write(...data) { call.written.push(data); },
        end(...data) { call.ended.push(data); queueMicrotask(() => answerRequest(call, reply)); },
        destroy() {},
      }, call.used);
    },
  }, used);
  return { module, used, requests };
}

/** The few element methods the views call. It renders nothing and loads nothing. */
function stubElement() {
  return {
    children: [], attrs: {}, dataset: {}, textContent: '',
    empty() { this.children = []; },
    remove() {},
    addClass() {},
    addEventListener() {},
    setText(text) { this.textContent = text; },
    setAttr(name, value) { this.attrs[name] = value; },
    setAttribute(name, value) { this.attrs[name] = value; },
    createEl() { const child = stubElement(); this.children.push(child); return child; },
    createDiv() { return this.createEl(); },
    createSpan() { return this.createEl(); },
  };
}

/** Runs the plugin's own open and connect steps for one view, answered from memory. */
async function connectView(type, serverUrl, reply) {
  const calls = { stored: {}, saved: [], views: [], ribbons: [], commands: [], tabs: [], settings: [], notices: [], requests: [] };
  const http = stubHttp(reply);
  const modules = [];
  const requestUrl = async request => { calls.requests.push(request); return { status: 200, json: stateFixture() }; };
  const PluginClass = loadClient(PLUGIN_MAIN, {
    require: stubRequire({ obsidian: { ...stubObsidian(calls), requestUrl }, http: http.module, buffer: { Buffer } }, modules),
    window: { setInterval: () => 0 },
  });
  const instance = new PluginClass({}, {});
  await instance.onload();
  // Set after loading, because loading would already repair a refused address.
  instance.updateSetting('serverUrl', serverUrl);
  const view = calls.views.find(entry => entry.type === type).factory({});
  view.containerEl = stubElement();
  await view.onOpen();
  assert.deepEqual([calls.requests, http.used, modules], [[], [], ['obsidian']], 'opening a view must not send anything');
  await (type === 'aigentry-workbench' ? view.activateFrame() : view.load());
  return { calls, http, modules, view };
}

test('plugin exports a plugin class that registers exactly two views and two commands', async () => {
  const calls = { stored: { serverUrl: 'http://127.0.0.1:7777' }, saved: [], views: [], ribbons: [], commands: [], tabs: [], settings: [], notices: [], requests: [] };
  const api = stubObsidian(calls);
  const http = stubHttp();
  const modules = [];
  const PluginClass = loadClient(PLUGIN_MAIN, { require: stubRequire({ obsidian: api, http: http.module, buffer: { Buffer } }, modules) });

  assert.equal(typeof PluginClass, 'function');
  // Obsidian accepts either shape; both must point at the same class.
  assert.equal(PluginClass.default, PluginClass);
  assert.equal(typeof PluginClass.parseLoopbackUrl, 'function');
  assert.equal(PluginClass.VIEW_TYPE, 'aigentry-workbench');

  const instance = new PluginClass({}, {});
  await instance.onload();

  // Exactly these two views and two commands, in any order.
  assert.deepEqual(calls.views.map(entry => entry.type).sort(), ['aigentry-workbench', 'aigentry-workbench-snapshot']);
  assert.deepEqual(calls.commands.map(command => [command.id, command.name]).sort(), [
    ['open-aigentry-snapshot', '작업대 스냅샷 열기 (읽기 전용)'],
    ['open-aigentry-workbench', 'Open Aigentry workbench'],
  ]);
  assert.equal(calls.tabs.length, 1);
  assert.equal(calls.ribbons.length, 1);
  assert.deepEqual(instance.settings, { serverUrl: 'http://127.0.0.1:7777', openNotesInVault: true });
  // A clean load is silent; no request is made until a view opens.
  assert.deepEqual(calls.notices, []);
  assert.deepEqual(calls.requests, []);

  // Each registered factory builds its own view without touching the vault or network.
  const build = type => calls.views.find(entry => entry.type === type).factory({});
  const view = build('aigentry-workbench');
  assert.ok(view instanceof PluginClass.AigentryWorkbenchView);
  assert.equal(view.getViewType(), 'aigentry-workbench');
  assert.equal(typeof view.getDisplayText(), 'string');
  assert.equal(typeof view.guardOrigin, 'function');
  // With no frame mounted the guard is a no-op rather than an error.
  view.guardOrigin();
  const snapshot = build('aigentry-workbench-snapshot');
  assert.ok(snapshot instanceof PluginClass.AigentrySnapshotView);
  assert.equal(snapshot.getViewType(), 'aigentry-workbench-snapshot');
  assert.equal(typeof snapshot.getDisplayText(), 'string');

  // Each command opens its own view, and the ribbon icon opens the workbench.
  const opened = [];
  instance.activateView = async () => { opened.push('workbench'); };
  instance.activateSnapshotView = async () => { opened.push('snapshot'); };
  for (const id of ['open-aigentry-workbench', 'open-aigentry-snapshot']) calls.commands.find(command => command.id === id).callback();
  calls.ribbons[0].callback();
  assert.deepEqual(opened, ['workbench', 'snapshot', 'workbench']);

  // The plugin would swallow an error from http, so the recorder is what proves it was never used.
  assert.deepEqual([calls.notices, calls.requests, http.used, modules], [[], [], [], ['obsidian']]);
});

test('plugin warns once when stored settings had to be repaired', async () => {
  const calls = { stored: { serverUrl: 'http://evil.test:7777' }, saved: [], views: [], ribbons: [], commands: [], tabs: [], settings: [], notices: [], requests: [] };
  const api = stubObsidian(calls);
  const PluginClass = loadClient(PLUGIN_MAIN, { require: () => api });
  const instance = new PluginClass({}, {});
  await instance.onload();
  assert.equal(calls.notices.length, 1);
  assert.match(calls.notices[0], /refused/);
  assert.equal(instance.settings.serverUrl, 'http://127.0.0.1:7777');
});

test('plugin reads the local document with one fixed loopback GET for each allowed address', async () => {
  for (const [serverUrl, hostname, host] of [
    ['http://127.0.0.1:7777', '127.0.0.1', '127.0.0.1:7777'],
    ['http://localhost:7777', '127.0.0.1', 'localhost:7777'], // the name is never looked up
    ['http://[::1]:7777', '::1', '[::1]:7777'],
  ]) {
    const { calls, http, modules, view } = await connectView('aigentry-workbench', serverUrl);
    assert.deepEqual(calls.requests, [{ url: serverUrl + '/api/state', method: 'GET', throw: false }]);
    assert.deepEqual(modules, ['obsidian', 'http', 'buffer']);
    assert.deepEqual(http.used, ['request']);
    assert.equal(http.requests.length, 1);
    const [call] = http.requests;
    assert.equal(call.args.length, 2);
    assert.deepEqual(call.args[0], {
      hostname, port: '7777', path: '/', method: 'GET', agent: false, maxHeaderSize: 16384,
      headers: { Host: host, Accept: 'text/html', 'Accept-Encoding': 'identity' },
    });
    // Nothing is written, and the request is used for nothing else.
    assert.deepEqual([call.written, call.ended], [[], [[]]]);
    assert.deepEqual(call.used.filter(name => !['on', 'end', 'destroy'].includes(name)), []);
    // The answer is shown as inert text in a frame that has no address.
    assert.equal(view.statusEl.dataset.state, 'ok');
    assert.equal(view.frame.attrs.sandbox, '');
    assert.equal(view.frame.attrs.src, undefined);
    assert.ok(view.frame.attrs.srcdoc.endsWith('<pre>Local page</pre>'));
  }
});

test('plugin refuses redirects, framing limits and unverifiable answers without a second request', async () => {
  for (const [name, reply] of [
    ['redirect', { statusCode: 302, headers: { location: 'http://example.invalid/' } }],
    ['location header', { headers: { location: 'http://example.invalid/' } }],
    ['refresh header', { headers: { refresh: '0; url=http://example.invalid/' } }],
    ['X-Frame-Options', { headers: { 'x-frame-options': 'DENY' } }],
    ['frame-ancestors', { headers: { 'content-security-policy': "default-src 'none'; frame-ancestors 'none'" } }],
    ['other content type', { headers: { 'content-type': 'application/json' } }],
    ['incomplete answer', { complete: false }],
  ]) {
    const { calls, http, modules, view } = await connectView('aigentry-workbench', 'http://127.0.0.1:7777', reply);
    assert.deepEqual([calls.requests.length, http.used, http.requests.length], [1, ['request'], 1], name);
    assert.deepEqual(modules, ['obsidian', 'http'], name);
    assert.equal(view.statusEl.dataset.state, 'error', name);
    assert.equal(view.frame, null, name + ' must not mount a frame');
  }
});

test('plugin leaves a coded or oversized document to the sandboxed frame', async () => {
  const limit = 64 * 1024;
  const page = size => ['<p>', 'a'.repeat(size - 7), '</p>'];
  const exact = await connectView('aigentry-workbench', 'http://127.0.0.1:7777', { body: page(limit) });
  assert.equal(exact.view.statusEl.dataset.state, 'ok');
  assert.ok(exact.view.frame.attrs.srcdoc.endsWith('<pre>' + 'a'.repeat(limit - 7) + '</pre>'), 'the limit itself is allowed');

  for (const [name, reply, partsRead] of [
    ['coded', { headers: { 'content-encoding': 'gzip' } }, 0],
    ['oversized', { body: page(limit + 1) }, 3],
  ]) {
    const { calls, http, modules, view } = await connectView('aigentry-workbench', 'http://127.0.0.1:7777', reply);
    assert.deepEqual([calls.requests.length, http.used, http.requests.length], [1, ['request'], 1], name);
    assert.equal(http.requests[0].partsRead, partsRead, name);
    assert.deepEqual(modules, ['obsidian', 'http'], name + ' must not be joined or decoded');
    assert.equal(view.frame.attrs.src, 'http://127.0.0.1:7777/', name);
    assert.equal(view.frame.attrs.sandbox, plugin.FRAME_SANDBOX, name);
    assert.equal(view.frame.attrs.srcdoc, undefined, name);
  }
});

test('plugin sends nothing for a refused address', async () => {
  for (const serverUrl of [
    'http://example.com:7777', 'https://127.0.0.1:7777', 'http://127.0.0.2:7777', 'http://0.0.0.0:7777',
    'http://localhost.example.invalid:7777', 'http://127.0.0.1:7777@evil.test', 'http://127.0.0.1:7777/app',
  ]) {
    for (const type of ['aigentry-workbench', 'aigentry-workbench-snapshot']) {
      const { calls, http, modules, view } = await connectView(type, serverUrl);
      assert.deepEqual([calls.requests, http.used, modules], [[], [], ['obsidian']], type + ' with ' + serverUrl);
      assert.equal(view.statusEl.dataset.state, 'error');
    }
  }
});

test('plugin snapshot view makes one state check and no direct request', async () => {
  // Drawing the snapshot needs a document, which the Obsidian suites provide. Only the traffic is checked here.
  const { calls, http, modules } = await connectView('aigentry-workbench-snapshot', 'http://127.0.0.1:7777');
  assert.deepEqual(calls.requests, [{ url: 'http://127.0.0.1:7777/api/state', method: 'GET', throw: false }]);
  assert.deepEqual([http.used, modules], [[], ['obsidian']]);
});

/* ================================================================== *
 * Web client — service worker
 * ================================================================== */

/**
 * An in-memory stand-in for Cache Storage, keyed by path. Everything the worker
 * stores lands in `store`, so a test can assert what was - and was not - cached.
 */
function stubCaches(entries = {}, names = []) {
  const store = new Map(Object.entries(entries));
  const keyOf = request => (typeof request === 'string' ? request : new URL(request.url).pathname);
  const cache = {
    async match(request) { return store.get(keyOf(request)); },
    async put(request, response) { store.set(keyOf(request), response); },
    async add() { throw new Error('offline test: the network is not available'); },
  };
  const deleted = [];
  return {
    store,
    deleted,
    api: {
      open: async () => cache,
      keys: async () => names,
      delete: async name => { deleted.push(name); return true; },
    },
  };
}

/** A stub service worker scope that records what the worker registers. */
function stubScope(origin = 'http://127.0.0.1:7777', caches = stubCaches()) {
  const listeners = new Map();
  return {
    location: { origin, href: origin + '/sw.js' },
    registration: {},
    clients: { claim: async () => {} },
    caches: caches.api,
    cacheStub: caches,
    skipWaiting() { this.skipWaitingCalls = (this.skipWaitingCalls ?? 0) + 1; },
    addEventListener(type, handler) { listeners.set(type, handler); },
    listeners,
  };
}

/** A fetch event the worker can classify, recording respondWith. */
function fetchEvent(url, { method = 'GET', mode = 'no-cors', headers = {} } = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const event = {
    request: { url, method, mode, headers: { has: name => Object.hasOwn(lower, name.toLowerCase()), get: name => lower[name.toLowerCase()] ?? null } },
    responded: false,
    respondWith(promise) { this.responded = true; this.promise = promise; },
    waitUntil() {},
  };
  return event;
}

const sw = loadClient(WEB_SW, { self: stubScope() });

test('service worker classifies requests, and API traffic is never ours', () => {
  const origin = 'http://127.0.0.1:7777';
  const cases = [
    ['document', origin + '/', { mode: 'navigate' }],
    ['document', origin + '/anything', { mode: 'navigate' }],
    ['asset', origin + '/', {}],
    ['asset', origin + '/manifest.webmanifest', {}],
    ['asset', origin + '/icon.svg', {}],
    ['bypass', origin + '/api/state', {}],
    ['bypass', origin + '/api/change', { method: 'POST' }],
    ['bypass', origin + '/api/resolve', { method: 'POST' }],
    ['bypass', origin + '/api/session', { method: 'POST' }],
    ['bypass', origin + '/api/session-state', {}],
    ['bypass', origin + '/api', {}],
    ['bypass', origin + '/api/state', { mode: 'navigate' }],
    ['bypass', origin + '/sw.js', {}],
    ['bypass', origin + '/index.html', {}],
    ['bypass', origin + '/icon.svg?v=2', {}],
    ['bypass', origin + '/other.js', {}],
    ['bypass', 'https://cdn.example.com/x.js', {}],
    ['bypass', 'http://127.0.0.1:9999/icon.svg', {}],
    ['bypass', origin + '/', { method: 'POST' }],
    ['bypass', origin + '/', { method: 'HEAD' }],
    ['bypass', origin + '/icon.svg', { headers: { Range: 'bytes=0-10' } }],
  ];
  for (const [expected, url, init] of cases) {
    assert.equal(sw.classify(fetchEvent(url, init).request, origin), expected, url + ' ' + JSON.stringify(init));
  }
  assert.equal(sw.classify(null, origin), 'bypass');
  assert.equal(sw.classify({ method: 'GET', url: 'not a url' }, origin), 'bypass');
});

test('service worker caches only complete, storable shell responses', () => {
  const response = (overrides = {}) => ({
    status: 200, redirected: false, type: 'basic',
    headers: { get: name => (overrides.cacheControl !== undefined && name === 'cache-control' ? overrides.cacheControl : null) },
    ...overrides,
  });
  assert.equal(sw.isCacheable(response()), true);
  assert.equal(sw.isCacheable(response({ status: 404 })), false);
  assert.equal(sw.isCacheable(response({ status: 206 })), false);
  assert.equal(sw.isCacheable(response({ redirected: true })), false);
  assert.equal(sw.isCacheable(response({ type: 'opaque' })), false);
  assert.equal(sw.isCacheable(response({ type: 'cors' })), false);
  assert.equal(sw.isCacheable(response({ cacheControl: 'no-store' })), false);
  assert.equal(sw.isCacheable(response({ cacheControl: 'private, No-Store' })), false);
  assert.equal(sw.isCacheable(response({ cacheControl: 'no-cache' })), true);
  assert.equal(sw.isCacheable(null), false);
});

test('service worker only precaches the shell, and the API prefix is excluded', () => {
  assert.equal(sw.SHELL_DOCUMENT, '/');
  assert.deepEqual(sw.CACHEABLE_PATHS, ['/', '/manifest.webmanifest', '/icon.svg']);
  assert.equal(sw.API_PREFIX, '/api/');
  for (const cacheable of sw.CACHEABLE_PATHS) assert.ok(!cacheable.startsWith('/api'));
  assert.equal(sw.SHELL_CACHE, sw.CACHE_PREFIX + sw.VERSION);
});

test('service worker removes its own old versions and nothing else', () => {
  const names = ['aigentry-shell-v0', 'aigentry-shell-v1', 'other-app-cache', 'workbox-precache'];
  assert.deepEqual(sw.staleCaches(names, 'aigentry-shell-v1'), ['aigentry-shell-v0']);
  assert.deepEqual(sw.staleCaches(names, 'aigentry-shell-v9'), ['aigentry-shell-v0', 'aigentry-shell-v1']);
  assert.deepEqual(sw.staleCaches([], 'aigentry-shell-v1'), []);
});

test('service worker takes over only when the page asks for it', () => {
  assert.equal(sw.isSkipWaitingMessage({ type: 'aigentry:skip-waiting' }), true);
  assert.equal(sw.isSkipWaitingMessage('aigentry:skip-waiting'), true);
  for (const data of [null, undefined, {}, { type: 'SKIP_WAITING' }, 'skip', [], { type: 'aigentry:version' }]) {
    assert.equal(sw.isSkipWaitingMessage(data), false, JSON.stringify(data));
  }
  assert.equal(sw.isVersionMessage({ type: 'aigentry:version' }), true);
  assert.equal(sw.isVersionMessage({ type: 'aigentry:skip-waiting' }), false);

  // The install handler must not promote itself.
  const source = read(WEB_SW);
  const skipCalls = [...source.matchAll(/skipWaiting\s*\(/g)];
  assert.equal(skipCalls.length, 1, 'skipWaiting is called from exactly one place');
  const installBody = source.slice(source.indexOf("addEventListener('install'"), source.indexOf("addEventListener('activate'"));
  assert.ok(!/skipWaiting/.test(installBody), 'install must not skip waiting');
});

test('service worker registers its handlers and bypasses API fetches without responding', async () => {
  const scope = stubScope();
  sw.register(scope);
  assert.deepEqual([...scope.listeners.keys()].sort(), ['activate', 'fetch', 'install', 'message']);

  const fetchHandler = scope.listeners.get('fetch');
  const api = fetchEvent('http://127.0.0.1:7777/api/state');
  fetchHandler(api);
  assert.equal(api.responded, false, 'an API request must be left to the browser');

  const post = fetchEvent('http://127.0.0.1:7777/api/change', { method: 'POST' });
  fetchHandler(post);
  assert.equal(post.responded, false);

  const foreign = fetchEvent('https://cdn.example.com/x.js');
  fetchHandler(foreign);
  assert.equal(foreign.responded, false);

  const navigation = fetchEvent('http://127.0.0.1:7777/', { mode: 'navigate' });
  fetchHandler(navigation);
  assert.equal(navigation.responded, true, 'a navigation must get the offline-capable shell');
  await Promise.resolve(navigation.promise).catch(() => {});

  const message = scope.listeners.get('message');
  message({ data: { type: 'aigentry:version' }, ports: [] });
  assert.equal(scope.skipWaitingCalls, undefined);
  message({ data: { type: 'aigentry:skip-waiting' } });
  assert.equal(scope.skipWaitingCalls, 1);
});

test('service worker serves the cached shell offline and stores no API data', async () => {
  // The network is the default refusing stub, so this is the offline case.
  const cachedShell = { status: 200, type: 'basic', body: 'shell', headers: { get: () => null } };
  const cachedIcon = { status: 200, type: 'basic', body: 'icon', headers: { get: () => null } };
  const caches = stubCaches({ '/': cachedShell, '/icon.svg': cachedIcon });
  const scope = stubScope('http://127.0.0.1:7777', caches);
  sw.register(scope);
  const fetchHandler = scope.listeners.get('fetch');

  const navigation = fetchEvent('http://127.0.0.1:7777/', { mode: 'navigate' });
  fetchHandler(navigation);
  assert.equal(await navigation.promise, cachedShell, 'offline navigation must get the precached shell');

  const icon = fetchEvent('http://127.0.0.1:7777/icon.svg');
  fetchHandler(icon);
  assert.equal(await icon.promise, cachedIcon);

  // An API request was never handled, so it cannot have been stored either.
  fetchHandler(fetchEvent('http://127.0.0.1:7777/api/state'));
  fetchHandler(fetchEvent('http://127.0.0.1:7777/api/session-state'));
  assert.deepEqual([...caches.store.keys()].sort(), ['/', '/icon.svg']);
  for (const key of caches.store.keys()) assert.ok(!key.startsWith('/api'));
});

test('service worker activation removes only its own stale caches', async () => {
  const caches = stubCaches({}, ['aigentry-shell-v0', sw.SHELL_CACHE, 'unrelated-cache']);
  const scope = stubScope('http://127.0.0.1:7777', caches);
  sw.register(scope);
  let pending;
  scope.listeners.get('activate')({ waitUntil: promise => { pending = promise; } });
  await pending;
  assert.deepEqual(caches.deleted, ['aigentry-shell-v0']);
});

test('service worker source has no external reference', () => {
  const source = read(WEB_SW);
  assert.ok(!/importScripts/.test(source));
  for (const url of source.match(/https?:\/\/[^\s'"]+/g) ?? []) {
    assert.fail('absolute URL in the service worker: ' + url);
  }
});

/* ================================================================== *
 * Web client — manifest and icon
 * ================================================================== */

test('web manifest is installable and stays inside its own origin', () => {
  const manifest = readJson(WEB_MANIFEST);
  assert.equal(typeof manifest.name, 'string');
  assert.ok(manifest.short_name.length <= 12);
  assert.equal(manifest.start_url, './');
  assert.equal(manifest.scope, './');
  assert.equal(manifest.display, 'standalone');
  assert.ok(manifest.display_override.includes('standalone'));
  assert.match(manifest.theme_color, /^#[0-9a-f]{6}$/);
  assert.match(manifest.background_color, /^#[0-9a-f]{6}$/);
  assert.equal(manifest.prefer_related_applications, false);
  assert.ok(!Object.hasOwn(manifest, 'related_applications'));

  const purposes = manifest.icons.map(icon => icon.purpose);
  assert.ok(purposes.includes('any') && purposes.includes('maskable'));
  for (const icon of manifest.icons) {
    assert.equal(icon.src, './icon.svg');
    assert.equal(icon.type, 'image/svg+xml');
    assert.equal(icon.sizes, 'any');
    assert.ok(fs.existsSync(path.join(path.dirname(WEB_MANIFEST), icon.src)), 'icon file must exist');
  }
  // Nothing may point off-origin.
  assert.ok(!/https?:\/\//.test(read(WEB_MANIFEST)));
});

test('icon is self-contained and inside the maskable safe zone', () => {
  const svg = read(WEB_ICON);
  assert.match(svg, /viewBox="0 0 512 512"/);
  for (const pattern of [/<script/i, /<image/i, /xlink:href/i, /\bhref=/i, /@import/, /url\(/, /<foreignObject/i, /font-family/i]) {
    assert.ok(!pattern.test(svg), 'icon must not contain ' + pattern);
  }
  // A full-bleed background is what makes the same file safe as a maskable icon.
  assert.match(svg, /<rect width="512" height="512"/);

  // The mark is drawn in a 32-unit space scaled by 12 about the centre; every
  // dot must stay within the central 80% circle (radius 204.8) that a platform
  // mask may keep.
  const scale = 12;
  const circles = [...svg.matchAll(/<circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)"/g)];
  assert.ok(circles.length >= 10, 'expected the full brand mark');
  for (const [, cx, cy, r] of circles) {
    const x = (Number(cx) - 16) * scale;
    const y = (Number(cy) - 16) * scale;
    const reach = Math.hypot(x, y) + Number(r) * scale;
    assert.ok(reach <= 204.8, 'dot at ' + cx + ',' + cy + ' reaches ' + reach.toFixed(1) + 'px, outside the safe zone');
  }
});

/* ================================================================== *
 * Desktop launcher
 * ================================================================== */

test('launcher defaults to a loopback address and foreground behaviour', () => {
  const { options, errors } = launcher.parseArgs([], {});
  assert.deepEqual(errors, []);
  assert.equal(options.host, '127.0.0.1');
  assert.equal(options.port, launcher.DEFAULT_PORT);
  assert.equal(options.open, true);
  assert.equal(options.timeout, launcher.DEFAULT_TIMEOUT_MS);
  assert.equal(options.server, null);
  assert.equal(options.help, false);
});

test('launcher parses the documented flags and environment', () => {
  const parsed = launcher.parseArgs(['--port', '8123', '--host', '::1', '--server', 'apps/server/server.mjs', '--timeout', '5000', '--no-open'], {});
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.options, { port: 8123, host: '::1', server: 'apps/server/server.mjs', timeout: 5000, open: false, help: false });

  assert.equal(launcher.parseArgs([], { AIGENTRY_PORT: '9001' }).options.port, 9001);
  assert.equal(launcher.parseArgs([], { AIGENTRY_SERVER: '/srv/s.mjs' }).options.server, '/srv/s.mjs');
  // An explicit flag wins over the environment.
  assert.equal(launcher.parseArgs(['--port', '8123'], { AIGENTRY_PORT: '9001' }).options.port, 8123);
  assert.equal(launcher.parseArgs(['--help'], {}).options.help, true);
  assert.equal(launcher.parseArgs(['-h'], {}).options.help, true);
});

test('launcher refuses any non-loopback host and any malformed option', () => {
  for (const host of ['0.0.0.0', '::', '192.168.1.10', 'example.com', 'LOCALHOST', '']) {
    const { errors } = launcher.parseArgs(['--host', host], {});
    assert.equal(errors.length, 1, host + ' must be refused');
    assert.match(errors[0], /loopback-only/);
  }
  for (const argv of [['--port', '80'], ['--port', '70000'], ['--port', 'abc'], ['--port'], ['--port', '-1']]) {
    assert.equal(launcher.parseArgs(argv, {}).errors.length, 1, argv.join(' '));
  }
  for (const argv of [['--timeout', '10'], ['--timeout', '999999'], ['--timeout', 'soon']]) {
    assert.equal(launcher.parseArgs(argv, {}).errors.length, 1, argv.join(' '));
  }
  assert.match(launcher.parseArgs(['--daemon'], {}).errors[0], /Unknown argument/);
  assert.match(launcher.parseArgs([], { AIGENTRY_PORT: 'nope' }).errors[0], /AIGENTRY_PORT/);
  // Refusals accumulate instead of stopping at the first one.
  assert.equal(launcher.parseArgs(['--host', 'evil.test', '--port', '1'], {}).errors.length, 2);
});

test('launcher formats only loopback URLs, bracketing IPv6', () => {
  assert.equal(launcher.buildUrl('127.0.0.1', 7777), 'http://127.0.0.1:7777/');
  assert.equal(launcher.buildUrl('localhost', 8123), 'http://localhost:8123/');
  assert.equal(launcher.buildUrl('::1', 7777), 'http://[::1]:7777/');
  // Whatever it formats must satisfy the plugin's own URL policy.
  for (const host of launcher.LOOPBACK_HOSTS) {
    assert.equal(plugin.parseLoopbackUrl(launcher.buildUrl(host, 7777)).ok, true, host);
  }
});

test('launcher opens a browser through argv, never a shell string', () => {
  const url = 'http://127.0.0.1:7777/';
  assert.deepEqual(launcher.openCommand('darwin', url), { command: 'open', args: [url] });
  assert.deepEqual(launcher.openCommand('linux', url), { command: 'xdg-open', args: [url] });
  assert.deepEqual(launcher.openCommand('win32', url), { command: 'rundll32', args: ['url.dll,FileProtocolHandler', url] });
  assert.equal(launcher.openCommand('aix', url), null);
  for (const platform of ['darwin', 'linux', 'win32']) {
    const opener = launcher.openCommand(platform, url);
    assert.ok(opener.args.includes(url), 'the URL must be one argv entry');
    assert.ok(!/\s/.test(opener.command), 'the command must not be a shell line');
  }
});

test('launcher resolves the server entry or reports exactly where it looked', () => {
  const fakeRoot = '/repo';
  const exists = target => target === path.resolve(fakeRoot, 'apps/server/index.mjs');

  const found = launcher.resolveServerEntry(fakeRoot, null, exists);
  assert.equal(found.ok, true);
  assert.equal(found.path, path.resolve(fakeRoot, 'apps/server/index.mjs'));

  const explicit = launcher.resolveServerEntry(fakeRoot, 'apps/server/index.mjs', exists);
  assert.equal(explicit.ok, true);
  assert.equal(explicit.path, path.resolve(fakeRoot, 'apps/server/index.mjs'));

  const missing = launcher.resolveServerEntry(fakeRoot, 'apps/server/nope.mjs', exists);
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /not found/);
  assert.match(missing.reason, /nope\.mjs/);

  const none = launcher.resolveServerEntry(fakeRoot, null, () => false);
  assert.equal(none.ok, false);
  for (const candidate of launcher.SERVER_CANDIDATES) {
    assert.ok(none.reason.includes(path.resolve(fakeRoot, candidate)), candidate + ' should be listed');
  }
  assert.match(none.reason, /--server/);
});

test('launcher and plugin agree on what a valid /api/state answer is', () => {
  const samples = [
    stateFixture(), stateFixture({ capabilities: { sessions: true } }), stateFixture({ records: [] }),
    stateFixture({ schemaVersion: 2 }), stateFixture({ storeId: null }), stateFixture({ hosts: {} }),
    stateFixture({ capabilities: { sessions: 1 } }), stateFixture({ slots: NaN }),
    null, undefined, [], 'state', 0,
  ];
  for (const sample of samples) {
    assert.equal(launcher.isStateShape(sample), plugin.isStateShape(sample),
      'the two state gates disagree on ' + JSON.stringify(sample));
  }
  assert.equal(launcher.isStateShape(stateFixture()), true);
});

test('launcher source starts no background service and adds no dependency', () => {
  const source = read(path.join(root, 'apps', 'desktop', 'launcher.mjs'));
  assert.ok(!/detached\s*:\s*true/.test(source), 'the server must stay a foreground child');
  assert.ok(!/unref\s*\(/.test(source));
  assert.ok(!/shell\s*:\s*true/.test(source), 'no command may go through a shell');
  assert.ok(!/execSync|exec\s*\(/.test(source));
  assert.match(source, /stdio:\s*'inherit'/);
  // Builtins only.
  for (const specifier of [...source.matchAll(/from\s+'([^']+)'/g)].map(m => m[1])) {
    assert.match(specifier, /^node:/, specifier + ' is not a Node builtin');
  }
});
