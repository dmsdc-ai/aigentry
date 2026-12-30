import { documentTransport, clock } from './helpers/obsidian-host.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../apps/obsidian-plugin/main.js', import.meta.url), 'utf8');
const ports = [1024, 7777, 8787, 65535];
const local = port => 'http://127.0.0.1:' + port;
const offline = new Error('ECONNREFUSED');
const healthy = { status: 200, json: {
  schemaVersion: 1, slots: 1, records: [], conflicts: [], sessions: [], hosts: [],
  devices: [], capabilities: { sessions: false }, storeId: 'fixture',
} };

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

async function openView(t, serverUrl, ...answers) {
  const calls = [], links = [], forbidden = [];
  const events = {};
  const deny = name => {
    forbidden.push(name);
    throw new Error('Unexpected ' + name);
  };
  const app = {
    get vault() { return deny('vault'); },
    workspace: { openLinkText: (...args) => links.push(args) },
  };
  const obsidian = {
    Plugin: class {}, PluginSettingTab: class {}, Notice: class {},
    ItemView: class {
      app = app;
      containerEl = new Element('root');
      registerDomEvent(target, type, fn) { events[type] = fn; }
      registerInterval() {}
    },
    async requestUrl(options) {
      calls.push({ ...options });
      if (!answers.length) deny('extra request');
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  const transport = documentTransport();
  const timers = clock();
  const module = {};
  vm.runInNewContext(source, {
    ...timers, TextDecoder,
    module, URL,
    require: name => name === 'obsidian' ? obsidian : name === 'http' ? transport.http : name === 'buffer' ? { Buffer } : deny(name),
    window: { setInterval: () => 1, open: () => deny('window.open') },
    fetch: () => deny('fetch'),
  }, { filename: 'apps/obsidian-plugin/main.js' });
  const settings = { serverUrl, openNotesInVault: true };
  const view = new module.exports.AigentryWorkbenchView({}, { settings, app });
  t.after(() => {
    assert.deepEqual(forbidden, []);
    assert.equal(settings.serverUrl, serverUrl);
    assert.deepEqual(links, []);
  });
  const opened = view.onOpen();
  assert.equal(calls.length, 0, 'passive legacy onOpen must not request state');
  await opened;
  const reconnect = view.containerEl.all().find(el => el.text === 'Reconnect');
  assert.ok(reconnect); reconnect.events.click();
  await new Promise(resolve => setImmediate(resolve));
  function checkRequests(count) {
    assert.deepEqual(calls, Array.from({ length: count }, () => ({
      url: serverUrl + '/api/state', method: 'GET', throw: false,
    })));
  }
  function failureText() {
    assert.equal(view.statusEl.dataset.state, 'error');
    assert.equal(view.frame, null);
    const nodes = view.bodyEl.all();
    assert.ok(nodes.every(el => ['div', 'h3', 'p', 'button'].includes(el.tag)));
    assert.equal(nodes.filter(el => el.tag === 'button').length, 1);
    return nodes.map(el => el.text).join('\n');
  }
  return { view, events, links, settings, checkRequests, failureText };
}

const launcher = /(?:^|[\\/\s])launcher\.mjs\b/i;
const start = /\baigentry\s+start\b/i;

const unifiedStart = /\baigentry\s+workbench\s+start\b/i;

function checkBothHints(text, port) {
  const args = ' --data "/path/to/private-data" --port ' + port;
  const lines = text.split('\n');
  for (const [label, command] of [
    [/unified/i, 'aigentry workbench start'],
    [/standalone/i, 'aigentry start'],
  ]) {
    const index = lines.indexOf(command + args);
    assert.ok(index > 0, 'expected labeled command ' + command);
    assert.match(lines[index - 1], label);
  }
  assert.equal(text.match(/\baigentry\s+workbench\s+start\b/gi)?.length, 1);
  assert.match(text, /only if none is running/i);
  assert.match(text, /manually/i);
}

function checkHint(text, port) {
  assert.doesNotMatch(text, launcher);
  const origins = text.match(/https?:\/\/(?:[\w.-]+|\[[\da-f:]+\]):\d+(?:\/[^\s]*)?/gi) ?? [];
  assert.deepEqual([...new Set(origins.map(url => url.replace(/\/$/, '')))], [local(port)]);
  const command = text.match(/\baigentry start --data ("[^"\n]+"|'[^'\n]+'|[^\s]+) --port (\d+)(?=$|\s|[.,)](?:\s|$))/m);
  assert.ok(command, 'expected installed CLI with explicit data directory and port');
  assert.equal(command[2], String(port));
  const dir = command[1].replace(/^(['"])(.*)\1$/, '$2');
  // Accept a quoted symbolic placeholder or an unmistakable example absolute path.
  const symbolic = /^<[^<>]+>$/.test(dir) && dir !== command[1];
  const example = /^\/(?:path\/to|example|absolute|your|replace)[/_-][\w./-]+$/i.test(dir);
  assert.ok((symbolic || example) && !/[;&|$'"\x60\\]|\.\./.test(dir), 'safe directory placeholder');
  assert.match(text, /exist|already|기존|이미/i);
  assert.match(text, /private|비공개|개인|전용/i);
  if (symbolic) assert.match(text, /absolute|절대/i);
  assert.equal(text.match(/\baigentry\s+start\b/gi)?.length, 1);
}

test('hint check distinguishes examples from incomplete instructions', () => {
  const hint = local(7777) + ' existing private directory\n' +
    'aigentry start --data "/path/to/private-data" --port 7777';
  checkHint(hint, 7777);
  for (const invalid of [hint.replace('--port 7777', '--port 77770'),
    hint.replace(':7777', ':77770'), hint.replace('/path/to/', './'),
    hint.replace('--data', ''), hint + '\nnode apps/desktop/launcher.mjs --port 7777']) {
    assert.throws(() => checkHint(invalid, 7777), assert.AssertionError);
  }
});

test('unavailable IPv4 probe gives usable manual recovery instructions', async t => {
  const failures = [];
  let relativeWithoutData = 0;
  for (const port of ports) {
    const h = await openView(t, local(port), offline);
    h.checkRequests(1);
    const text = h.failureText();
    if (text.split('\n').some(line => launcher.test(line) && !line.includes('--data'))) relativeWithoutData++;
    try {
      checkHint(text, port);
      checkBothHints(text, port);
    } catch (error) {
      failures.push({ port, reason: error.message.split('\n')[0] });
    }
  }
  t.diagnostic(JSON.stringify({ ports, defectiveHints: failures.length, relativeWithoutData }));
  assert.deepEqual(failures, []);
});

function noStart(text) {
  assert.doesNotMatch(text, launcher);
  assert.doesNotMatch(text, start);
  assert.doesNotMatch(text, unifiedStart);
  assert.doesNotMatch(text, /--data\b|--port\b/);
}

test('invalid active URLs fail before any probe or fallback', async t => {
  for (const url of ['https://127.0.0.1:7777', 'http://example.invalid:7777',
    'http://user@localhost:7777', 'http://localhost', local(1023), local(65536),
    local(7777) + '/other', local(7777) + '?x=1', local(7777) + '#x']) {
    const h = await openView(t, url);
    h.checkRequests(0);
    assert.equal(h.view.allowedOrigin, null);
    noStart(h.failureText());
  }
});

for (const [name, answer] of [
  ['redirect', { status: 302, headers: { location: local(7777) }, json: healthy.json }],
  ['HTTP error', { status: 503, json: healthy.json }],
  ['invalid JSON', { status: 200, text: '<html>fixture</html>' }],
  ['wrong schema', { status: 200, json: { ...healthy.json, schemaVersion: 2 } }],
  ['missing records', { status: 200, json: { ...healthy.json, records: null } }],
  ['invalid capabilities', { status: 200, json: { ...healthy.json, capabilities: { sessions: 1 } } }],
]) {
  test(name + ' response never suggests starting another server', async t => {
    const h = await openView(t, local(8787), answer);
    h.checkRequests(1);
    noStart(h.failureText());
  });
}

test('only confirmed IPv4 refusal on the configured endpoint permits both examples', async t => {
  const localhost = 'http://localhost:7777';
  const refused = fields => Object.assign(new Error('ECONNREFUSED'), fields);
  for (const [url, error] of [
    [localhost, offline],
    [local(7777), new Error('ETIMEDOUT')],
    [local(7777), refused({ address: '::1' })],
    [local(7777), refused({ port: 7778 })],
    [local(7777), refused({ status: 503 })],
    [local(7777), refused({ response: {} })],
  ]) {
    const h = await openView(t, url, error);
    h.checkRequests(1);
    noStart(h.failureText());
  }
  const h = await openView(t, localhost, refused({ address: '127.0.0.1', port: 7777 }));
  h.checkRequests(1);
  const text = h.failureText();
  assert.ok(text.includes(localhost));
  checkBothHints(text, 7777);
});

test('IPv6 is accepted by the view but the bundled listener binds only IPv4', async t => {
  const url = 'http://[::1]:8787';
  const h = await openView(t, url, offline);
  h.checkRequests(1);
  assert.equal(h.view.allowedOrigin, url);
  const text = h.failureText();
  assert.ok(text.includes(url));
  noStart(text);
});

test('both retry controls perform a fresh probe and discard stale frames', async t => {
  const url = local(8787);
  const h = await openView(t, url, offline, healthy, offline);
  h.checkRequests(1);
  h.failureText();
  const [reconnect, retry] = h.view.containerEl.all().filter(el => el.tag === 'button');
  retry.events.click();
  await new Promise(resolve => setImmediate(resolve));
  h.checkRequests(2);
  assert.equal(h.view.statusEl.dataset.state, 'ok');
  const frame = h.view.frame;
  assert.equal(frame.attrs.src, url + '/');
  assert.equal(frame.attrs.sandbox, 'allow-scripts allow-forms allow-same-origin');
  assert.equal(frame.attrs.referrerpolicy, 'no-referrer');
  reconnect.events.click();
  assert.equal(h.view.frame, null);
  await new Promise(resolve => setImmediate(resolve));
  h.checkRequests(3);
  h.failureText();
  h.events.message({ origin: url, source: frame.contentWindow,
    data: { type: 'aigentry:open-note', path: 'fixture.md' } });
});

test('only the live configured frame can request an enabled vault link', async t => {
  const origin = 'http://localhost:7777';
  const h = await openView(t, origin, healthy);
  const source = h.view.frame.contentWindow;
  const data = { type: 'aigentry:open-note', path: 'notes/fixture.md' };
  const send = overrides => h.events.message({ origin, source, data, ...overrides });
  send({ origin: local(7777) });
  send({ source: {} });
  send({ data: { ...data, type: 'other' } });
  for (const path of ['../fixture.md', '/fixture.md', '.hidden/file.md', 'fixture.txt']) {
    send({ data: { ...data, path } });
  }
  h.settings.openNotesInVault = false;
  send();
  assert.deepEqual(h.links, []);
  h.settings.openNotesInVault = true;
  send();
  assert.deepEqual(h.links.splice(0), [[data.path, '', false]]);
  source.location.origin = local(7777);
  h.view.guardOrigin();
  noStart(h.failureText());
  send();
  h.checkRequests(1);
});
