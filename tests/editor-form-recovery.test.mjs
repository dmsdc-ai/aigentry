import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, parse } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { isDeepStrictEqual as equal } from 'node:util';
import { runInNewContext } from 'node:vm';
import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer } from '../apps/server/main.mjs';
import { openDataStore } from '../apps/server/store-api.mjs';
import { openLocalDevice } from '../modules/sync/local-device.mjs';
import { openJournal } from '../modules/sync/journal.mjs';

const cli = fileURLToPath(new URL('../bin/aigentry.js', import.meta.url));
const destination = { serverId: 'linux', storeId: 'journal', generation: 1 };
const pem = key => key.export({ type: key.type === 'private' ? 'pkcs8' : 'spki', format: 'pem' });
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const html = readFileSync(new URL('../apps/web/index.html', import.meta.url), 'utf8');
const client = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const uuid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const task = { source: 'current', kind: 'task', id: 'item-one', base: 0, changeId: uuid(1),
  body: { project: 'Demo', title: 'Pack', status: 'todo', priority: 'mid', note: '' } };
const note = { source: 'current', kind: 'note', id: 'item-two', base: 0, changeId: uuid(2),
  body: { project: 'Demo', title: 'Route', body: 'Maps', tags: 'trip' } };
const denied = { ...note, id: 'denied-note', changeId: 'denied-save',
  body: { ...note.body, body: 'Denied text' } };
const linked = { ...note, id: 'linked-note', changeId: 'linked-save',
  body: { ...note.body, body: 'Linked text', taskId: task.id } };
const changes = [task, note];
const forbidden = /denied-note|denied-save|Denied text|linked-note|linked-save|Linked text|PRIVATE KEY|PUBLIC KEY|privateKey|serverKey|approved-pull-only|offline-pending-only/;
const payload = ({ source, kind, id, base, changeId, body }) => ({ source, kind, id, base, changeId, body });

async function until(predicate) {
  const deadline = performance.now() + 10000;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, 'form did not settle');
    await delay(10);
  }
}

function http(server, path, options) {
  const { address, port } = server.address();
  assert.equal(address, '127.0.0.1');
  const origin = 'http://127.0.0.1:' + port;
  return fetch(origin + path, { ...options, redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { ...options.headers, Origin: origin } });
}

// Minimal DOM as in note-create. Leave form rendering, draft and queue logic intact.
class Element extends EventTarget {
  constructor(tag) { super(); this.tag = tag; this.attrs = {}; this.children = []; }
  setAttribute(key, value) { this.attrs[key] = value; }
  appendChild(child) { this.children.push(child); }
  replaceChildren(...children) { this.children = children; }
  querySelectorAll() { return []; }
  get textContent() { return this.children.map(child => child.textContent).join(''); }
  set textContent(textContent) { this.replaceChildren({ textContent }); }
}
const nodes = el => [el, ...(el.children || []).flatMap(nodes)];

async function page(browser, online) {
  const root = new Element('div');
  const document = Object.assign(new EventTarget(), {
    hidden: false, visibilityState: 'visible',
    getElementById: id => id === 'root' ? root : new Element('div'),
    createElement: tag => new Element(tag), createElementNS: (_, tag) => new Element(tag),
    createTextNode: textContent => ({ textContent }),
  });
  const window = Object.assign(new EventTarget(), { document });
  const { storage } = browser;
  let owned = false, refreshes = 0;
  const navigator = { onLine: online, locks: {
    async request(name, run) {
      if (name !== 'aigentry.web.queue') return run({ name });
      owned = true;
      try { return await run({ name }); } finally { owned = false; }
    },
  } };
  runInNewContext(client, {
    window, document, navigator, location: { hostname: '127.0.0.1' }, setTimeout() {},
    crypto: { randomUUID: () => uuid(++browser.sequence) },
    localStorage: {
      get length() { return storage.size; }, key: i => [...storage.keys()][i],
      getItem: k => storage.get(k) ?? null, setItem(k, v) {
        storage.set(k, v);
        if (k === 'aigentry.web.cache.lastStore') refreshes++;
      },
      removeItem: k => storage.delete(k),
    },
    async fetch(path, options) {
      const post = options.method === 'POST';
      if (post) browser.sent.push(JSON.parse(options.body));
      if (!navigator.onLine) {
        browser.offline++;
        throw Error('offline');
      }
      try {
        assert.ok(post ? owned && path === '/api/change' :
          options.method === 'GET' && path === '/api/state');
        const response = await http(browser.server, path, options);
        assert.equal(response.status, 200);
        const data = await response.clone().json();
        if (post) {
          assert.equal(data.conflict, false);
          browser.receipts.push(data.receipt);
        } else {
          assert.equal(data.storeId, browser.storeId);
          browser.reads++;
        }
        return response;
      } catch (error) {
        browser.error ??= error;
        throw error;
      }
    },
  });
  await until(() => browser.error || (online ? refreshes > 0 : browser.offline > 0));
  if (browser.error) throw browser.error;
  await turn();
  function find(fid) {
    const el = nodes(root).find(n => n.attrs?.['data-fid'] === fid);
    assert.ok(el && !el.disabled, fid);
    return el;
  }
  return {
    busy: () => owned,
    async connect(value) {
      const before = refreshes;
      navigator.onLine = value;
      window.dispatchEvent(new Event(value ? 'online' : 'offline'));
      if (value) await until(() => browser.error || (refreshes > before && !owned));
      await turn();
    },
    async save({ kind, id, body }) {
      find(kind === 'task' ? 'nav:bench' : 'nav:know').dispatchEvent(new Event('click'));
      find('new:' + kind).dispatchEvent(new Event('click'));
      const { status, priority, ...text } = body;
      for (const [key, value] of Object.entries({ id, ...text })) {
        const input = find('f-' + key);
        input.value = value;
        input.dispatchEvent(new Event('input'));
      }
      const submitter = find('save');
      const form = nodes(root).find(n => n.tag === 'form' && nodes(n).includes(submitter));
      form.dispatchEvent(Object.assign(new Event('submit', { cancelable: true }), { submitter }));
      await turn();
    },
  };
}

function pin(directory) {
  const { dev, ino } = statSync(directory, { bigint: true });
  return String(dev) + ':' + String(ino);
}

function createRoot() {
  const tmp = realpathSync.native(tmpdir());
  assert.ok(isAbsolute(tmp));
  assert.notEqual(tmp, parse(tmp).root);
  return mkdtempSync(join(tmp, 'editor-form-'));
}

function closeServer(server) {
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

async function readEditor(server, storeId) {
  const { address, port } = server.address();
  assert.equal(address, '127.0.0.1');
  const origin = 'http://127.0.0.1:' + port;
  const response = await fetch(origin + '/api/state', {
    headers: { Origin: origin }, redirect: 'error', signal: AbortSignal.timeout(3000),
  });
  assert.equal(response.status, 200);
  const state = await response.json();
  assert.equal(state.storeId, storeId);
  assert.deepEqual(state.conflicts, []);
  assert.ok(!forbidden.test(JSON.stringify(state)));
  return state.records;
}

// Only this fixture's joined child exits. Release its device lease normally,
// then exit inside the guard without returning permission to publish the slot.
async function interrupt() {
  setTimeout(() => process.exit(90), 15000);
  const [{ options, data, expected, scope: grant }] = await once(process, 'message');
  options.privateKey = createPrivateKey(options.privateKey);
  options.serverKey = createPublicKey(options.serverKey);
  const device = openLocalDevice({ ...options, async exchange(frame) {
    const reply = once(process, 'message');
    process.send(frame);
    return (await reply)[0];
  } });
  const scope = Object.freeze(grant);
  assert.equal(openDataStore(data, { existing: true }).storeId, scope.originStoreId);
  let calls = 0;
  const replicaImport = Object.freeze({ device, scope, authorize(actual, side) {
    if (!equal(actual, scope) || !equal(side, expected[calls])) process.exit(91);
    if (++calls === 2) {
      device.close();
      process.exit(72);
    }
    return true;
  } });
  await startServer({ data, port: 0, replicaImport });
  await device.start();
  process.exit(92);
}

function peer(root, verb, directory, config) {
  const child = spawn(process.execPath, [cli, 'peer', verb, '--dir', directory], {
    cwd: root, env: { HOME: root, TMPDIR: root }, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    timeout: 20000,
  });
  const done = once(child, 'close');
  let stderr = '', failed = false;
  for (const stream of child.stdio) stream.on('error', () => { failed = true; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  child.stdio[3].end(JSON.stringify(config));
  return {
    write(frame) { child.stdin.write(JSON.stringify(frame) + '\n'); },
    async read() {
      const line = await lines.next();
      assert.ok(!line.done && !forbidden.test(line.value), 'missing or unsafe frame');
      return JSON.parse(line.value);
    },
    async finish(lost = false) {
      child.stdin.end();
      const exit = await done;
      assert.deepEqual(exit, [lost ? 1 : 0, null]);
      assert.ok(!failed && stderr.trim() === (lost ? 'aigentry peer: operation refused' : ''));
      assert.equal((await lines.next()).done, true);
    },
  };
}

function verifyFrame(frame, type, device, key) {
  assert.ok(!forbidden.test(JSON.stringify(frame)));
  const { signature, request, response, ...header } = frame;
  assert.equal(header.type, type);
  assert.equal(header.deviceId, device.deviceId);
  for (const k of Object.keys(destination)) assert.equal(header[k], destination[k]);
  assert.ok(verify(null, Buffer.from(JSON.stringify(header)), key, Buffer.from(signature, 'base64')));
  if (request) assert.equal(header.requestDigest, digest(request));
  if (response) assert.equal(header.responseDigest, digest(response));
}

async function recover(t, { senderId, recipientId, session, label } = {
  senderId: 'linux-editor', recipientId: 'mac', session: 'fake006', label: 'Linux editor to Mac',
}) {
  const deliveries = changes.map(change => ({ device: senderId, ...change }));
  const pending = deliveries.map(delivery => ({ status: 'pending', delivery }));
  const root = createRoot();
  const rootId = pin(root);
  t.after(() => {
    assert.equal(realpathSync(root), root);
    assert.equal(pin(root), rootId);
    rmSync(root, { recursive: true, force: true });
  });
  const data = join(root, 'editor');
  const canonical = mkdtempSync(join(root, 'canonical-'));
  const directoryId = pin(canonical);
  const owner = generateKeyPairSync('ed25519');
  const devices = new Map();
  function provision(deviceId) {
    const directory = mkdtempSync(join(root, deviceId + '-'));
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    devices.set(deviceId, publicKey);
    const options = { ...destination, deviceId, source: 'current', privateKey,
      serverKey: owner.publicKey, directory, directoryId: pin(directory) };
    openLocalDevice({ ...options, initialize: true }).close();
    return options;
  }
  const writerDevice = provision(senderId);
  const readerDevice = provision(recipientId);
  assert.notEqual(senderId, recipientId);
  assert.notEqual(recipientId, destination.serverId);
  const source = openDataStore(data);
  const originStoreId = source.storeId;
  const scope = Object.freeze({ ...destination, deviceId: senderId, source: 'current', originStoreId,
    user: 'synthetic', task: '1368', session, attempt: 1, purpose: 'offline-pending-only' });
  const decisions = new Set();
  const browser = { storage: new Map(), storeId: originStoreId, sent: [], receipts: [],
    reads: 0, offline: 0, sequence: 0 };
  const queue = () => [...browser.storage].filter(([k]) => k.startsWith('aigentry.web.queue.'))
    .map(([, v]) => JSON.parse(v)).sort((a, b) => a.seq - b.seq);
  const snapshot = path => openDataStore(path, { existing: true }).store.snapshot();
  const publicRow = ({ source, kind, id, body }) => ({ source, kind, id, body, revision: 1 });
  let cut = false;
  async function edit(restart) {
    const offline = openLocalDevice(writerDevice);
    let server;
    try {
      const editorIntent = Object.freeze({ scope,
        device: Object.freeze({ snapshot: offline.snapshot, enqueue: offline.enqueue }),
        authorize(actual, row) {
          if (!equal(actual, scope)) return false;
          decisions.add(row.changeId);
          if (!deliveries.some(expected => equal(expected, row))) return false;
          // Withhold only the post-commit handoff until the owner reopens.
          if (!restart && row.changeId === note.changeId &&
              source.store.snapshot().records.some(record => record.changeId === note.changeId)) {
            cut = true;
            return false;
          }
          return true;
        },
      });
      assert.deepEqual((await offline.snapshot()).edits, restart ? pending.slice(0, 1) : []);
      server = await startServer({ data, port: 0, editorIntent });
      browser.server = server;
      if (!restart) {
        const writer = await page(browser, true);
        await writer.connect(false);
        for (const change of changes) await writer.save(change);
        const saved = queue();
        assert.deepEqual(saved.map(payload), changes);
        assert.ok(saved.every(row => row.storeId === originStoreId));
        browser.offline = 0;
        const reader = await page(browser, false);
        assert.deepEqual(queue(), saved);
        assert.deepEqual(browser.sent, []);
        assert.deepEqual(snapshot(data).records, []);
        await reader.connect(true);
        await until(() => browser.error || (!reader.busy() && !queue().length));
        if (browser.error) throw browser.error;
        assert.ok(cut);
        assert.deepEqual(browser.receipts.map(r => [r.changeId, r.status, r.durable, r.duplicate]),
          changes.map(c => [c.changeId, 'applied', true, false]));
        assert.deepEqual((await offline.snapshot()).edits, pending.slice(0, 1));
      } else {
        assert.deepEqual((await offline.snapshot()).edits, pending);
        const reads = browser.reads;
        const reader = await page(browser, true);
        await until(() => browser.reads > reads);
        await turn();
        await reader.connect(true);
        await until(() => browser.reads > reads + 1 && !reader.busy());
        for (const change of [denied, linked]) {
          const response = await http(server, '/api/change', { method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Aigentry': '1' }, body: JSON.stringify(change) });
          assert.equal(response.status, 200);
          const { receipt } = await response.json();
          assert.ok(receipt.durable && !receipt.duplicate && receipt.status === 'applied');
          assert.equal(receipt.changeId, change.changeId);
        }
        assert.deepEqual((await offline.snapshot()).edits, pending);
      }
      if (browser.error) throw browser.error;
      assert.deepEqual(browser.sent, changes);
      assert.deepEqual(queue(), []);
    } finally {
      try { if (server) await closeServer(server); } finally { offline.close(); }
    }
  }
  await edit(false);
  const saved = snapshot(data);
  assert.deepEqual(saved.records.map(publicRow), changes.map(publicRow));
  assert.deepEqual(saved.records.map(row => row.changeId), changes.map(row => row.changeId));
  await edit(true);
  assert.deepEqual(decisions, new Set([task.changeId, note.changeId, denied.changeId]));
  const local = snapshot(data);
  const all = [...changes, denied, linked];
  assert.equal(local.history.length, all.length);
  assert.equal(local.records.length, all.length);
  for (const change of all) {
    const record = local.records.find(r => r.changeId === change.changeId);
    assert.equal(record.revision, 1);
    assert.deepEqual(publicRow(record), publicRow(change));
  }
  const receiverData = join(root, recipientId + '-editor');
  const receiver = openDataStore(receiverData);
  assert.notEqual(receiver.storeId, originStoreId);
  assert.deepEqual(snapshot(receiverData).records, []);
  const importScope = Object.freeze({ ...destination, deviceId: recipientId, source: 'current',
    originStoreId: receiver.storeId, user: 'synthetic', task: '1368', session, attempt: 1,
    purpose: 'approved-pull-only' });
  const approved = new Set();

  // A separate synthetic decision gates the exchange itself. No editor grant is reused.
  const transfer = Object.freeze({ ...destination, originStoreId, source: 'current',
    sender: writerDevice.deviceId, recipient: readerDevice.deviceId, purpose: 'canonical-transfer',
    rows: structuredClone(deliveries) });
  const registry = Array.from(devices, ([deviceId, key]) => ({ deviceId, source: 'current',
    publicKey: key.export({ type: 'spki', format: 'pem' }) }));
  const expected = changes.map(({ changeId, ...change }, i) => ({
    ...publicRow(change), changeId, seq: 3 + i, key: 'current/' + change.kind + '/s:' + change.id,
  }));

  function link(device, approval, since, initialize = false) {
    assert.equal(approval, transfer);
    assert.equal(approval.purpose, 'canonical-transfer');
    assert.equal(approval.originStoreId, openDataStore(data, { existing: true }).storeId);
    assert.equal(device.deviceId, device === writerDevice ? approval.sender : approval.recipient);
    assert.equal(device.source, approval.source);
    assert.deepEqual(approval.rows, deliveries);
    const server = peer(root, 'serve', canonical, { ...destination, directoryId,
      privateKey: pem(owner.privateKey), devices: registry, initialize });
    const responses = [];
    let hello, challenge;
    return {
      responses, finish: server.finish,
      async exchange(frame) {
        const push = device === writerDevice && responses.length < 2;
        verifyFrame(frame, hello ? 'commit' : 'hello', device, devices.get(device.deviceId));
        assert.ok(responses.length < (device === writerDevice ? 3 : 1));
        if (!hello) {
          assert.equal(frame.request, undefined);
          hello = frame;
          server.write(frame);
          challenge = await server.read();
          verifyFrame(challenge, 'challenge', device, owner.publicKey);
          assert.equal(challenge.clientNonce, hello.clientNonce);
          return challenge;
        }
        assert.equal(frame.clientNonce, hello.clientNonce);
        assert.equal(frame.challenge, challenge.challenge);
        assert.equal(frame.request.op, push ? 'push' : 'pull');
        assert.deepEqual(Object.keys(frame.request).sort(), push ? ['delivery', 'op'] : ['op', 'query']);
        if (push) {
          const { proof, ...delivery } = frame.request.delivery;
          assert.equal(typeof proof, 'string');
          assert.deepEqual(delivery, approval.rows[responses.length]);
        } else {
          const { proof, ...query } = frame.request.query;
          assert.equal(typeof proof, 'string');
          assert.deepEqual(query, { device: device.deviceId, since });
        }
        server.write(frame);
        const result = await server.read();
        verifyFrame(result, 'result', device, owner.publicKey);
        assert.equal(result.clientNonce, hello.clientNonce);
        assert.equal(result.challenge, challenge.challenge);
        assert.equal(result.requestDigest, frame.requestDigest);
        const { response } = result;
        if (push) {
          assert.equal(response.status, 'committed');
          assert.equal(response.ack.changeId, frame.request.delivery.changeId);
        } else {
          assert.equal(response.status, 'ok');
          assert.equal(response.cursor, 4);
          assert.deepEqual(response.changes, since ? [] : expected);
        }
        responses.push(response);
        hello = undefined;
        return result;
      },
    };
  }

  async function upload(drop) {
    const inspection = openLocalDevice(writerDevice);
    try {
      assert.deepEqual(await inspection.snapshot(), { version: 1, deviceId: writerDevice.deviceId,
        source: 'current', since: 0, blocked: false, edits: pending });
      assert.deepEqual(await inspection.changes(), []);
    } finally { inspection.close(); }
    const wire = link(writerDevice, transfer, 0, drop);
    const { directory, privateKey, serverKey, ...identity } = writerDevice;
    const sender = peer(root, 'once', directory, { ...identity,
      privateKey: pem(privateKey), serverKey: pem(serverKey) });
    try {
      for (let i = 0; i < (drop ? 2 : 6); i++) {
        const reply = await wire.exchange(await sender.read());
        if (drop && i === 1) break; // EOF after the signed commit, before sender receives it.
        sender.write(reply);
      }
    } finally {
      await Promise.allSettled([sender.finish(drop), wire.finish()]).then(results => {
        for (const result of results) if (result.status === 'rejected') throw result.reason;
      });
    }
    return wire.responses;
  }

  const journal = () => openJournal(join(canonical, 'device-sync'), undefined, 'existing');
  const [lost] = await upload(true);
  const partial = journal();
  assert.equal(partial.read().seq, 3);
  assert.equal(partial.tokenForSeq(3), lost.ack.commit);
  assert.ok(partial.receipt(lost.ack.commit));
  const [first, second, pull] = await upload(false);
  assert.equal(first.replayed, true);
  assert.deepEqual(first.ack, lost.ack);
  assert.deepEqual(pull.changes, expected);
  const acks = [first.ack, second.ack];
  const sent = openLocalDevice(writerDevice);
  try {
    const state = await sent.snapshot();
    assert.equal(state.since, 4);
    assert.equal(state.blocked, false);
    assert.deepEqual(state.edits, deliveries.map((delivery, i) =>
      ({ delivery, status: 'committed', ack: acks[i] })));
    assert.deepEqual(await sent.changes(), expected);
  } finally { sent.close(); }
  const full = journal();
  const doc = full.read();
  const history = full.store.snapshot().history;
  assert.equal(doc.seq, 4);
  assert.equal(Object.keys(doc.entities).length, 2);
  assert.equal(Object.keys(doc.changes).length, 2);
  assert.deepEqual(doc.conflicts, []);
  assert.ok(!forbidden.test(JSON.stringify(doc)));
  for (const [i, { key, changeId, seq, body }] of expected.entries()) {
    assert.equal(acks[i].seq, seq);
    assert.equal(full.tokenForSeq(seq), acks[i].commit);
    assert.ok(full.receipt(acks[i].commit));
    assert.deepEqual(doc.entities[key].history, [{ revision: 1, changeId, seq }]);
    assert.deepEqual(doc.entities[key].head.body, body);
    assert.deepEqual(doc.entities[key].retained, []);
  }

  const initial = link(readerDevice, transfer, 0);
  try {
    const child = fork(new URL(import.meta.url), ['--interrupt'], {
      cwd: root, execArgv: [], env: {}, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], timeout: 20000,
    });
    const joined = once(child, 'close');
    let wireError;
    child.on('message', async frame => {
      try { child.send(await initial.exchange(frame)); }
      catch (error) { wireError = error; child.kill(); }
    });
    child.send({ data: receiverData, expected, scope: importScope, options: { ...readerDevice,
      privateKey: pem(readerDevice.privateKey), serverKey: pem(readerDevice.serverKey) } });
    const exit = await joined;
    if (wireError) throw wireError;
    assert.deepEqual(exit, [72, null]);
    assert.equal(initial.responses.length, 1);
  } finally { await initial.finish(); }

  function persisted(count) {
    const state = snapshot(receiverData);
    assert.deepEqual(state.conflicts, []);
    assert.equal(state.history.length, count);
    assert.deepEqual(state.history.map(({ changeId, status, revision }) => [changeId, status, revision]),
      changes.slice(0, count).map(change => [change.changeId, 'applied', 1]));
    assert.equal(state.records.length, count);
    for (const side of expected.slice(0, count)) {
      const row = state.records.find(r => r.changeId === side.changeId);
      assert.equal(row.revision, 1);
      assert.deepEqual(publicRow(row), publicRow(side));
    }
    return state;
  }
  persisted(1);
  async function receive(since) {
    const wire = link(readerDevice, transfer, since);
    let device, server;
    try {
      device = openLocalDevice({ ...readerDevice, exchange: wire.exchange });
      assert.deepEqual(await device.snapshot(), { version: 1, deviceId: recipientId,
        source: 'current', since, blocked: false, edits: [] });
      assert.deepEqual(await device.changes(), expected);
      const replicaImport = Object.freeze({ device, scope: importScope, authorize(actual, side) {
        if (!equal(actual, importScope) || !expected.some(row => equal(row, side)) ||
            !wire.responses.some(p => p.changes.some(row => equal(row, side)))) return false;
        approved.add(side.changeId);
        return true;
      } });
      server = await startServer({ data: receiverData, port: 0, replicaImport });
      async function check(count) {
        const rows = await readEditor(server, receiver.storeId);
        assert.equal(rows.length, count);
        for (const side of expected.slice(0, count)) assert.ok(rows.some(r => equal(r, publicRow(side))));
      }
      await check(since ? 2 : 1);
      assert.equal(await device.reconnect(), 'ok');
      assert.equal(wire.responses.length, 1);
      const state = await device.snapshot();
      assert.equal(state.since, 4);
      assert.equal(state.blocked, false);
      assert.deepEqual(state.edits, []);
      assert.deepEqual(await device.changes(), expected);
      await check(2);
    } finally {
      device?.stop();
      try { if (server) await closeServer(server); }
      finally { try { device?.close(); } finally { await wire.finish(); } }
    }
  }
  await receive(0);
  assert.ok(approved.has(note.changeId));
  const recovered = persisted(2);
  await receive(4);
  assert.deepEqual(persisted(2), recovered);
  assert.deepEqual(snapshot(data), local);
  assert.deepEqual(journal().read(), doc);
  assert.deepEqual(journal().store.snapshot().history, history);
  t.diagnostic(label + ': two creations, three interruptions, reopened GET and history checked');
}

if (process.argv[2] === '--interrupt' && process.send) {
  await interrupt();
} else {
  test('offline forms survive deferred enqueue, lost peer result and partial editor import',
    { timeout: 120000 }, recover);
  test('Mac to Linux editor recovery after deferred enqueue, lost peer result and partial import',
    { timeout: 120000 }, t => recover(t, {
      senderId: 'mac', recipientId: 'linux-editor', session: 'fake025', label: 'Mac to Linux editor',
    }));
}
