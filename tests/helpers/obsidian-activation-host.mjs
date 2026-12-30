import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { clock, documentTransport, layoutReady } from './obsidian-host.mjs';

export const ORIGIN = 'http://127.0.0.1:47913';
export const OTHER = 'http://127.0.0.1:47914';
export const LEGACY = 'aigentry-workbench';
export const SNAPSHOT = 'aigentry-workbench-snapshot';
export const healthy = { schemaVersion: 1, slots: 0, storeId: 'fixture',
  records: [], conflicts: [], sessions: [], hosts: [], devices: [], capabilities: { sessions: false } };
export const settle = () => new Promise(resolve => setImmediate(resolve));

class Element extends EventTarget {
  children = []; dataset = {}; attrs = {}; text = '';
  constructor(tag) { super(); this.tag = tag; }
  addClass() {}
  setAttr(k,v) { this.attrs[k] = v; }
  setAttribute(k,v) { this.setAttr(k,v); }
  setText(text) { this.text = text; }
  empty() { this.children = []; }
  createEl(tag, options = {}) {
    const el = new Element(tag); el.parent = this; el.text = options.text || '';
    el.ownerDocument = this.ownerDocument;
    if (tag === 'iframe') el.contentWindow = { location: { origin: ORIGIN } };
    this.children.push(el); return el;
  }
  createDiv(options) { return this.createEl('div', options); }
  createSpan(options) { return this.createEl('span', options); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(el => el !== this); }
  all() { return [this, ...this.children.flatMap(el => el.all())]; }
}

export async function activationHost(t, { ready = true, deferReveal = false, deferSet = false } = {}) {
  const requests = [], pending = [], leaves = [], commands = new Map(), factories = new Map();
  const ribbons = [], revealed = [], revealWaiters = [], setWaiters = [], forbidden = [];
  const timers = clock(), layout = layoutReady(ready), transport = documentTransport();
  const window = new EventTarget(), cleanups = [];
  const deny = name => { forbidden.push(name); throw Error('Unexpected ' + name); };
  const workspace = {
    onLayoutReady: layout.onLayoutReady,
    getLeavesOfType: type => leaves.filter(leaf => leaf.type === type),
    getLeaf() {
      const leaf = {
        async setViewState({ type }) {
          this.type = type;
          if (deferSet) await new Promise(resolve => setWaiters.push(resolve));
          this.view = factories.get(type)(this);
          await this.view.onOpen();
        },
        async close() {
          await this.view?.onClose();
          for (const cleanup of this.view?.cleanup.splice(0) || []) cleanup();
          const index = leaves.indexOf(this); if (index >= 0) leaves.splice(index, 1);
        },
      };
      leaves.push(leaf); return leaf;
    },
    revealLeaf(leaf) {
      revealed.push(leaf);
      if (deferReveal) return new Promise(resolve => revealWaiters.push(resolve));
    },
  };
  const app = { workspace, get vault() { return deny('vault'); } };
  const obsidian = {
    Notice: class {}, Setting: class {}, PluginSettingTab: class {},
    Plugin: class {
      app = app;
      loadData() { return { serverUrl: ORIGIN, openNotesInVault: false }; }
      saveData() { return deny('saveData'); }
      registerView(type, factory) { factories.set(type, factory); }
      addCommand(command) { commands.set(command.id, command); }
      addRibbonIcon(icon, title, callback) { ribbons.push(callback); }
      addSettingTab() {}
    },
    ItemView: class {
      app = app; cleanup = [];
      constructor(leaf) {
        this.leaf = leaf; this.containerEl = new Element('root');
        this.containerEl.ownerDocument = { defaultView: window };
        this.containerEl.createDiv(); this.contentEl = this.containerEl.createDiv();
      }
      registerDomEvent(target, type, fn) {
        target.addEventListener(type, fn);
        const dispose = () => target.removeEventListener(type, fn);
        this.cleanup.push(dispose); cleanups.push(dispose);
      }
      registerInterval() {}
    },
    requestUrl(options) {
      assert.equal(options.method, 'GET');
      assert.ok([ORIGIN + '/api/state', OTHER + '/api/state'].includes(options.url));
      requests.push(JSON.parse(JSON.stringify(options)));
      return new Promise(resolve => pending.push(resolve));
    },
  };
  Object.assign(window, timers, { setInterval: () => 1 });
  const module = {}, root = process.env.WORKBENCH_ROOT || join(import.meta.dirname, '../..');
  vm.runInNewContext(readFileSync(join(root, 'apps/obsidian-plugin/main.js'), 'utf8'), {
    module, window, URL, TextDecoder, ...timers,
    require: name => name === 'obsidian' ? obsidian : name === 'http' ? transport.http :
      name === 'buffer' ? { Buffer } : deny(name),
    fetch: () => deny('fetch'),
  });
  const plugin = new module.exports(); await plugin.onload();
  assert.equal(requests.length, 0, 'plugin load must be passive');
  async function answer(status = 200) {
    assert.equal(pending.length, 1, 'one explicit state request');
    pending.shift()({ status, json: healthy, text: JSON.stringify(healthy) }); await settle();
  }
  async function drain() {
    for (const resolve of pending.splice(0)) resolve({ status: 503 });
    await settle();
  }
  async function restore(type = LEGACY) {
    const before = requests.length, leaf = workspace.getLeaf();
    const opened = leaf.setViewState({ type });
    await settle();
    // Resolve old-candidate unexpected probes so the failure is explicit, not a hang.
    const unsolicited = requests.slice(before);
    await drain(); await opened;
    assert.deepEqual(unsolicited, [], 'restored leaf issued an unauthorized GET');
    assert.equal(transport.requests.length, 0);
    return leaf;
  }
  function reconnect(leaf) {
    const button = leaf.view.containerEl.all().find(el => el.tag === 'button' && el.text === 'Reconnect');
    assert.ok(button); button.dispatchEvent(new Event('click'));
  }
  t.after(async () => {
    plugin.onunload(); await drain();
    for (const cleanup of cleanups) cleanup();
    assert.deepEqual(forbidden, []);
  });
  return { app, plugin, workspace, requests, pending, transport, commands, ribbons, factories,
    leaves, revealed, layout, timers, restore, reconnect, answer, drain, revealWaiters, setWaiters };
}

