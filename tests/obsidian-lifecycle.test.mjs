import { documentTransport, clock } from './helpers/obsidian-host.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = process.env.WORKBENCH_ROOT || join(import.meta.dirname, '..');
const filename = join(root, 'apps/obsidian-plugin/main.js');
const source = readFileSync(filename, 'utf8');
const local = 'http://127.0.0.1:8787';
const next = 'http://127.0.0.1:7777';
const link = ['notes/fixture.md', '', false];

// Same synthetic DOM and probe contract as obsidian-reconnect.test.mjs.
class Element {
  children = [];
  dataset = {};
  attrs = {};
  events = {};
  constructor(tag, { text = '' } = {}) {
    this.tag = tag;
    this.text = text;
    if (tag === 'iframe') this.contentWindow = { location: { origin: 'null' } };
  }
  toggleClass() {}
  removeEventListener(type, fn) {
    if (this.events[type] === fn) delete this.events[type];
  }
  addClass() {}
  empty() { this.children = []; }
  setText(value) { this.text = value; }
  setAttr(key, value) { this.attrs[key] = value; }
  addEventListener(type, fn) { this.events[type] = fn; }
  createEl(tag, options) {
    const child = new Element(tag, options);
    child.parent = this;
    this.children.push(child);
    return child;
  }
  createDiv(options) { return this.createEl('div', options); }
  createSpan(options) { return this.createEl('span', options); }
  remove() { this.parent.children = this.parent.children.filter(el => el !== this); }
  all() { return [this, ...this.children.flatMap(child => child.all())]; }
}

const healthy = slots => ({ status: 200, json: {
  schemaVersion: 1, slots, records: [], conflicts: [], sessions: [], hosts: [],
  devices: [], capabilities: { sessions: false }, storeId: 'fixture',
} });

async function fixture(t) {
  const requests = [], links = [], forbidden = [], saves = [], leaves = [];
  const controls = {};
  function deny(name) {
    forbidden.push(name);
    throw new Error('Unexpected ' + name);
  }
  t.after(() => {
    assert.deepEqual(forbidden, []);
    for (const { options } of requests) {
      assert.deepEqual(options, { method: 'GET', url: local + '/api/state', throw: false });
    }
  });
  const app = {
    get vault() { return deny('vault'); },
    workspace: {
      openLinkText: (...args) => links.push(args),
      getLeavesOfType: type => leaves.filter(leaf => leaf.view.getViewType() === type),
    },
  };
  class Setting {
    inputEl = new Element('input');
    setName() { return this; }
    setDesc() { return this; }
    setPlaceholder() { return this; }
    setValue() { return this; }
    addText(fn) { this.key = 'url'; fn(this); return this; }
    addToggle(fn) { this.key = 'toggle'; fn(this); return this; }
    onChange(fn) { controls[this.key] = fn; return this; }
  }
  const obsidian = {
    Setting, Notice: class {},
    PluginSettingTab: class { containerEl = new Element('settings'); },
    Plugin: class {
      app = app;
      loadData() { return { serverUrl: local, openNotesInVault: true }; }
      saveData(data) { saves.push({ ...data }); }
      registerView(type, factory) { this.createView = factory; }
      addRibbonIcon() {}
      addCommand() {}
      addSettingTab(tab) { this.tab = tab; }
    },
    ItemView: class {
      app = app;
      containerEl = new Element('root');
      constructor(leaf) { this.leaf = leaf; }
      registerDomEvent(target, type, fn) { this[type] = fn; }
      registerInterval() {}
    },
    requestUrl(options) {
      return new Promise(resolve => requests.push({ options: { ...options }, resolve }));
    },
  };
  const transport = documentTransport();
  const timers = clock();
  const module = {};
  vm.runInNewContext(source, {
    ...timers, TextDecoder,
    module, URL, require: name => name === 'obsidian' ? obsidian : name === 'http' ? transport.http : name === 'buffer' ? { Buffer } : deny(name),
    window: { setInterval: () => 1, open: () => deny('window.open') },
    fetch: () => deny('fetch'),
  }, { filename });
  const plugin = new module.exports();
  await plugin.onload();
  plugin.tab.display();
  function createView() {
    const leaf = {};
    leaves.push(leaf);
    leaf.view = plugin.createView(leaf);
    const before = requests.length;
    void leaf.view.onOpen();
    assert.equal(requests.length, before, 'passive legacy onOpen must not request state');
    return leaf.view;
  }
  const view = createView();
  function start(target = view) {
    const index = requests.length;
    const done = target.mount(); // Explicit connection action after verified passive open.
    assert.equal(requests.length, index + 1);
    return async slots => {
      requests[index].resolve(slots ? healthy(slots) : { status: 503 });
      await done;
    };
  }
  async function change(key, value) {
    await controls[key](value);
    assert.equal(saves.at(-1)[key === 'url' ? 'serverUrl' : 'openNotesInVault'], value);
  }
  function send(frame, target = view) {
    target.message({ source: frame.contentWindow, origin: local,
      data: { type: 'aigentry:open-note', path: link[0] } });
  }
  return { view, plugin, start, change, send, links, createView, requests, saves, controls };
}

const status = view => [view.statusEl.dataset.state, view.statusEl.text];
const ok = slots => ['ok', '0 records · ' + slots + ' slots · no conflicts · sessions off'];
const frames = view => view.bodyEl.all().filter(el => el.tag === 'iframe');
const retries = view => view.bodyEl.all().filter(el => el.text === 'Try again');

// A and B start probes. Lowercase resolves them, X closes, U changes URL.
for (const order of ['ABba', 'ABab', 'AXa', 'ABbXa', 'AUa', 'ABb then A fails']) {
  test(order, async t => {
    const { view, start, change, send, links } = await fixture(t);
    const a = start();
    const b = order.startsWith('AB') && start();
    let first, latest;
    const observations = [], expected = [];
    function check(owner, line) {
      const id = frame => !frame ? null : frame === latest ? 'B' : frame === first ? 'A' : 'unknown';
      observations.push({ frames: frames(view).map(id), active: id(view.frame),
        status: status(view), retry: retries(view).length, opens: links.length });
      expected.push({ frames: owner ? [owner] : [], active: owner, status: line, retry: 0, opens: 0 });
    }
    if (order === 'ABab') {
      const pending = status(view);
      await a(1);
      first = view.frame;
      if (first) send(first);
      check(null, pending);
    }
    if (b) {
      const before = frames(view);
      await b(2);
      latest = frames(view).find(frame => !before.includes(frame));
      check('B', ok(2));
    }
    if (order.includes('X')) await view.onClose();
    if (order === 'AUa') await change('url', next);
    const invalidated = /[XU]/.test(order);
    const line = invalidated ? status(view) : ok(2);
    if (order !== 'ABab') {
      await a(order.endsWith('fails') ? 0 : 1);
      first = frames(view).find(frame => frame !== latest);
    }
    if (first) send(first);
    if (invalidated && latest) send(latest);
    check(invalidated ? null : 'B', line);
    assert.deepEqual(observations, expected);
    if (!invalidated) {
      send(latest);
      assert.deepEqual(links, [link]);
    }
  });
}

test('normal mount and unrelated view keep separate listeners and frames', async t => {
  const { view, createView, start, send, links } = await fixture(t);
  const other = createView();
  await start()(1);
  await start(other)(2);
  assert.deepEqual(status(view), ok(1));
  assert.equal(view.frame.attrs.src, local + '/');
  send(other.frame);
  send(view.frame, other);
  assert.deepEqual(links, []);
  await view.onClose();
  assert.deepEqual(status(other), ok(2));
  send(other.frame, other);
  assert.deepEqual(links, [link]);
});

test('detached frame message cannot open after reconnect', async t => {
  const { view, start, send, links } = await fixture(t);
  await start()(1);
  const old = view.frame;
  await start()(2);
  assert.deepEqual(frames(view), [view.frame]);
  send(old);
  assert.deepEqual(links, []);
  send(view.frame);
  assert.deepEqual(links, [link]);
});

test('detached load cannot inspect replacement window', async t => {
  const { view, start } = await fixture(t);
  await start()(1);
  const old = view.frame;
  await start()(2);
  let reads = 0;
  Object.defineProperty(view.frame.contentWindow, 'location', {
    get() { reads++; return { origin: local }; },
  });
  old.events.load?.();
  assert.equal(reads, 0);
  view.frame.events.load();
  assert.ok(reads > 0);
});

test('saved URL change retires mounted frame', async t => {
  const { view, start, change, send, links, saves, controls } = await fixture(t);
  await start()(1);
  const old = view.frame;
  await controls.url('invalid');
  assert.deepEqual(saves, []);
  await change('url', next);
  send(old);
  assert.deepEqual([frames(view).length, view.frame === old, links.length], [0, false, 0]);
});

test('toggle off suppresses handoff', async t => {
  const { view, start, change, send, links } = await fixture(t);
  await start()(1);
  const old = view.frame;
  await change('toggle', false);
  send(old);
  assert.deepEqual(links, []);
});

test('off then on cannot restore obsolete callback', async t => {
  const { view, start, change, send, links } = await fixture(t);
  await start()(1);
  const old = view.frame;
  await change('toggle', false);
  await change('toggle', true);
  send(old);
  assert.deepEqual(links, []);
});

test('plugin unload invalidates pending probe before host detach', async t => {
  const { view, plugin, start, send, links } = await fixture(t);
  const a = start();
  await plugin.onunload();
  const line = status(view);
  await a(1);
  if (view.frame) send(view.frame);
  assert.deepEqual([frames(view).length, status(view), links.length], [0, line, 0]);
});

test('retry button starts a fresh probe and clears failure', async t => {
  const { view, start, requests } = await fixture(t);
  await start()(0);
  assert.equal(status(view)[0], 'error');
  assert.equal(retries(view).length, 1);
  retries(view)[0].events.click();
  assert.equal(requests.length, 2);
  requests[1].resolve(healthy(2));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(status(view), ok(2));
  assert.equal(retries(view).length, 0);
  assert.deepEqual(frames(view), [view.frame]);
});
