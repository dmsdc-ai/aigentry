import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { documentTransport, clock } from './helpers/obsidian-host.mjs';

// Separate diagnostic: a workspace restore calls onOpen without a palette action.
class Element {
  children = []; dataset = {}; attrs = {};
  constructor(tag) { this.tag = tag; }
  addClass() {}
  empty() { this.children = []; }
  setText(text) { this.text = text; }
  setAttr(key, value) { this.attrs[key] = value; }
  addEventListener() {}
  createEl(tag, options = {}) {
    const el = new Element(tag); el.text = options.text ?? '';
    el.parent = this; this.children.push(el); return el;
  }
  createDiv(options) { return this.createEl('div', options); }
  createSpan(options) { return this.createEl('span', options); }
  remove() { this.parent.children = this.parent.children.filter(el => el !== this); }
}
test('diagnostic: restoring a legacy leaf must not automatically fetch', async t => {
  const requests = [], transport = documentTransport({ body: '<html><body><p>Fixture</p></body></html>' });
  const timers = clock(), app = { workspace: {} };
  const obsidian = {
    Plugin: class {}, PluginSettingTab: class {}, Setting: class {}, Notice: class {},
    ItemView: class {
      containerEl = new Element('root'); app = app;
      registerDomEvent() {} registerInterval() {}
    },
    requestUrl(options) {
      requests.push(JSON.parse(JSON.stringify(options)));
      return Promise.resolve({ status: 200, json: { schemaVersion: 1, slots: 0,
        storeId: 'fixture', records: [], conflicts: [], sessions: [], hosts: [], devices: [],
        capabilities: { sessions: false } } });
    },
  };
  const root = process.env.WORKBENCH_ROOT || join(import.meta.dirname, '..');
  const source = readFileSync(join(root, 'apps/obsidian-plugin/main.js'), 'utf8'), module = {};
  vm.runInNewContext(source, { module, URL, TextDecoder, ...timers,
    window: { setInterval: () => 1 },
    require: name => {
      if (name === 'obsidian') return obsidian;
      if (name === 'http') return transport.http;
      if (name === 'buffer') return { Buffer };
      throw Error('Unexpected module ' + name);
    },
  });
  const view = new module.exports.AigentryWorkbenchView({}, {
    app, settings: { serverUrl: 'http://127.0.0.1:47913', openNotesInVault: false },
  });
  await view.onOpen();
  t.diagnostic(JSON.stringify({ explicitCommands: 0, stateRequests: requests,
    rootRequests: transport.requests.map(r => r.options) }));
  await view.onClose();
  assert.deepEqual(requests, [], 'restored legacy leaf sent a state probe without an explicit command');
  assert.equal(transport.requests.length, 0, 'restored legacy leaf read the root without an explicit command');
});

