import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, parse } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { isDeepStrictEqual as equal } from 'node:util';
import { runInNewContext } from 'node:vm';
import { applyChange, buildState, editorService, openDataStore, prepareReplicaImport } from '../apps/server/store-api.mjs';
import { openLocalDevice } from '../modules/sync/local-device.mjs';
import { createDeviceSync } from '../apps/server/device-sync.mjs';
import { createPeerServer } from '../modules/sync/peer-channel.mjs';
import { openJournal } from '../modules/sync/journal.mjs';

const html = readFileSync(new URL('../apps/web/index.html', import.meta.url), 'utf8');
const start = html.indexOf('(() => {', html.indexOf('<script>'));
const end = html.indexOf('boot().catch(', start);
assert.ok(start >= 0 && end > start);
const client = html.slice(start, end) + 'return { boot, state }; })()';
const view = { hosts: [], sessions: [], devices: [], capabilities: { sessions: false } };
const uuid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const task = { source: 'current', kind: 'task', id: 'item-one', base: 0, changeId: uuid(1),
  body: { project: 'Demo', title: 'Pack', status: 'todo', priority: 'mid', note: '' } };
const note = { source: 'current', kind: 'note', id: 'item-two', base: 0, changeId: uuid(2),
  body: { project: 'Demo', title: 'Route', body: 'Maps', tags: 'trip' } };
const control = { ...note, id: 'control-note', changeId: 'control-save' };
const denied = { ...note, id: 'denied-note', changeId: 'denied-save' };
const linked = { ...note, id: 'linked-note', changeId: 'linked-save', body: { ...note.body, taskId: task.id } };
const delivery = change => ({ device: 'linux-editor', ...change });
const pending = change => ({ status: 'pending', delivery: delivery(change) });
const payload = ({ source, kind, id, base, changeId, body }) => ({ source, kind, id, base, changeId, body });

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
  let owned = false;
  const navigator = { onLine: online, locks: {
    async request(name, run) {
      if (name !== 'aigentry.web.queue') return run({ name });
      owned = true;
      try { return await run({ name }); } finally { owned = false; }
    },
  } };
  const { boot, state } = runInNewContext(client, {
    window, document, navigator, location: { hostname: 'localhost' }, setTimeout() {},
    crypto: { randomUUID: () => uuid(++browser.sequence) },
    localStorage: {
      get length() { return storage.size; }, key: i => [...storage.keys()][i],
      getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v),
      removeItem: k => storage.delete(k),
    },
    async fetch(path, { method, body }) {
      const reply = data => ({ ok: true, status: 200, json: async () => structuredClone(data) });
      if (method === 'POST') {
        const change = JSON.parse(body);
        browser.sent.push(change);
        if (!owned || !navigator.onLine || path !== '/api/change' || browser.target !== browser.source)
          throw Error('unexpected POST');
        const result = await applyChange(browser.source, change);
        browser.receipts.push(result.receipt);
        return reply(result);
      }
      if (!navigator.onLine) throw Error('offline');
      if (method !== 'GET' || path !== '/api/state') throw Error('unexpected request');
      return reply(buildState(browser.target, view));
    },
  });
  await boot();
  assert.equal(state.online, online);
  assert.equal(state.storeId, browser.source.storeId);
  function find(fid) {
    const el = nodes(root).find(n => n.attrs?.['data-fid'] === fid);
    assert.ok(el && !el.disabled, fid);
    return el;
  }
  return {
    state,
    async connect(value) {
      navigator.onLine = value;
      window.dispatchEvent(new Event(value ? 'online' : 'offline'));
      await turn();
      assert.equal(owned, false);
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

function checkLocal(source, changes) {
  const reopened = openDataStore(source.root, { existing: true });
  const state = buildState(reopened, view);
  const records = reopened.store.snapshot().records;
  assert.equal(state.slots, changes.length);
  assert.deepEqual(state.conflicts, []);
  assert.equal(state.records.length, changes.length);
  for (const { source, kind, id, body, changeId } of changes) {
    assert.equal(records.find(r => r.id === id)?.changeId, changeId);
    assert.deepEqual(state.records.find(r => r.id === id), { source, kind, id, body, revision: 1 });
  }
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

async function reopenForms(source, checkPayload) {
  const browser = { storage: new Map(), sequence: 0, source, target: source, sent: [], receipts: [] };
  const queue = () => [...browser.storage].filter(([k]) => k.startsWith('aigentry.web.queue.'))
    .map(([, v]) => JSON.parse(v)).sort((a, b) => a.seq - b.seq);
  const writer = await page(browser, true);
  await writer.connect(false);
  await writer.save(task);
  await writer.save(note);
  const saved = queue();
  assert.equal(saved.length, 2);
  assert.ok(saved.every(row => row.storeId === source.storeId));
  const queued = checkPayload(saved);
  const reader = await page(browser, false);
  assert.deepEqual(queue(), saved);
  assert.equal(reader.state.queue.length, 2);
  assert.deepEqual(browser.sent, []);
  checkLocal(source, []);
  return { browser, queue, saved, reader, queued };
}

async function replay(root, source, offline, mismatch) {
  const { browser, queue, saved, reader, queued } = await reopenForms(source, rows => {
    const queued = rows.map(payload);
    assert.deepEqual(queued[0], task);
    const legacy = { ...note, body: { ...note.body, status: 'todo', priority: 'mid' } };
    assert.ok(equal(queued[1], note) || equal(queued[1], legacy), 'unexpected note payload');
    return queued;
  });
  if (mismatch) browser.target = openDataStore(join(root, 'other'));
  await reader.connect(true);
  assert.equal(reader.state.storeId, browser.target.storeId);
  if (mismatch) {
    assert.notEqual(browser.target.storeId, source.storeId);
    assert.deepEqual(browser.sent, []);
    assert.deepEqual(queue(), saved);
    checkLocal(source, []);
    checkLocal(browser.target, []);
    assert.deepEqual((await offline.snapshot()).edits, []);
    return;
  }
  assert.deepEqual(queue(), []);
  assert.equal(reader.state.queue.length, 0);
  const edits = (await offline.snapshot()).edits;
  await reader.connect(true);
  await source.editor.resume();
  assert.deepEqual(browser.sent, queued);
  assert.deepEqual(browser.receipts.map(r => [r.changeId, r.status, r.durable, r.duplicate]),
    queued.map(c => [c.changeId, 'applied', true, false]));
  checkLocal(source, queued);
  assert.deepEqual((await offline.snapshot()).edits, edits);
  const missing = !edits.some(row => equal(row, pending(note)));
  assert.deepEqual(edits, missing ? [pending(task)] : [pending(task), pending(note)]);

  // Independent ordinary note control and local-only cases stay outside the metric.
  for (const change of [control, denied, linked]) {
    const result = await applyChange(source, change);
    assert.equal(result.receipt.status, 'applied');
  }
  checkLocal(source, [...queued, control, denied, linked]);
  assert.deepEqual((await offline.snapshot()).edits, [...edits, pending(control)]);
  return { queued, sent: browser.sent, pending: edits, missing };
}

// Same offline lease and exact scope/content checks as editor-window, without peer transport.
async function trial(mismatch = false) {
  const root = createRoot();
  try {
    const source = openDataStore(join(root, 'editor'));
    const directory = mkdtempSync(join(root, 'linux-editor-'));
    const identity = { serverId: 'linux', storeId: 'journal', generation: 1,
      deviceId: 'linux-editor', source: 'current' };
    const options = { ...identity, directory, directoryId: pin(directory),
      privateKey: generateKeyPairSync('ed25519').privateKey,
      serverKey: generateKeyPairSync('ed25519').publicKey };
    openLocalDevice({ ...options, initialize: true }).close();
    const offline = openLocalDevice(options);
    try {
      const scope = Object.freeze({ ...identity, originStoreId: source.storeId, user: 'synthetic',
        task: '1368', session: 'fake003', attempt: 1, purpose: 'offline-pending-only' });
      const decisions = new Set();
      const editor = await editorService(source, Object.freeze({
        scope, device: Object.freeze({ snapshot: offline.snapshot, enqueue: offline.enqueue }),
        authorize(actual, row) {
          if (!equal(actual, scope)) return false;
          decisions.add(row.changeId);
          return [task, note, control].some(change => equal(row, delivery(change)));
        },
      }));
      assert.ok(editor);
      try {
        await editor.resume();
        const result = await replay(root, { ...source, editor }, offline, mismatch);
        if (mismatch) assert.equal(decisions.size, 0);
        else {
          assert.ok(decisions.has(denied.changeId));
          assert.ok(!decisions.has(linked.changeId));
        }
        return result;
      } finally { await editor.stop(); }
    } finally { offline.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('offline form replay preserves exact ordinary pending creations', async t => {
  const runs = 20;
  const outcomes = new Map();
  let missingEligiblePendingNotes = 0;
  for (let i = 0; i < runs; i++) {
    const result = await trial();
    if (result.missing) missingEligiblePendingNotes++;
    const key = JSON.stringify(result);
    outcomes.set(key, (outcomes.get(key) || 0) + 1);
  }
  t.diagnostic(JSON.stringify({ runs, missingEligiblePendingNotes, pendingTasks: runs,
    pendingFormNotes: runs - missingEligiblePendingNotes, pendingControlNotes: runs,
    outcomes: Array.from(outcomes, ([key, count]) => ({ count, ...JSON.parse(key) })) }));
  assert.equal(missingEligiblePendingNotes, 0, 'unlinked form notes missing exact pending delivery');
  for (const key of outcomes.keys()) assert.deepEqual(JSON.parse(key).sent, [task, note]);
});

test('foreground reconnect to a different store retains both unsent creations', () => trial(true));

test('offline form task and note survive restart and reach a second editor exactly once', async t => {
  const denied = { ...note, id: 'denied-note', changeId: 'denied-save',
    body: { ...note.body, body: 'Denied text' } };
  const linked = { ...note, id: 'linked-note', changeId: 'linked-save',
    body: { ...note.body, body: 'Linked text', taskId: task.id } };
  const changes = [task, note];
  const deliveries = changes.map(delivery);
  const pending = deliveries.map(delivery => ({ status: 'pending', delivery }));
  const root = createRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  async function replayDelivery(source, offline) {
    const { browser, queue, reader } = await reopenForms(source, saved => {
      assert.deepEqual(saved.map(payload), changes);
    });
    await reader.connect(true);
    assert.deepEqual(queue(), []);
    assert.equal(reader.state.queue.length, 0);
    assert.deepEqual((await offline.snapshot()).edits, pending);
    await reader.connect(true);
    await source.editor.resume();
    assert.deepEqual(browser.sent, changes);
    assert.deepEqual(browser.receipts.map(r => [r.changeId, r.status, r.durable, r.duplicate]),
      changes.map(c => [c.changeId, 'applied', true, false]));
    checkLocal(source, changes);
    for (const change of [denied, linked]) {
      const { receipt } = await applyChange(source, change);
      assert.equal(receipt.status, 'applied');
      assert.equal(receipt.durable, true);
      assert.equal(receipt.duplicate, false);
    }
    await source.editor.resume();
    checkLocal(source, [...changes, denied, linked]);
    assert.deepEqual((await offline.snapshot()).edits, pending);
  }

  const data = join(root, 'editor');
  const canonical = mkdtempSync(join(root, 'canonical-'));
  const directoryId = pin(canonical);
  const destination = { serverId: 'linux', storeId: 'journal', generation: 1 };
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
  const linux = provision('linux-editor');
  const mac = provision('mac');
  const source = openDataStore(data);
  const originStoreId = source.storeId;
  const scope = Object.freeze({ ...destination, deviceId: 'linux-editor', source: 'current', originStoreId,
    user: 'synthetic', task: '1368', session: 'fake006', attempt: 1, purpose: 'offline-pending-only' });
  const offline = openLocalDevice(linux);
  const decisions = new Set();
  try {
    const editorIntent = Object.freeze({ scope,
      device: Object.freeze({ snapshot: offline.snapshot, enqueue: offline.enqueue }),
      authorize(actual, row) {
        if (!equal(actual, scope)) return false;
        decisions.add(row.changeId);
        return deliveries.some(expected => equal(row, expected));
      },
    });
    const editor = await editorService(source, editorIntent);
    assert.ok(editor);
    try {
      await editor.resume();
      await replayDelivery({ ...source, editor }, offline);
    } finally { await editor.stop(); }
  } finally { offline.close(); }
  assert.deepEqual(decisions, new Set([task.changeId, note.changeId, denied.changeId]));
  const local = source.store.snapshot();
  const macData = join(root, 'mac-editor');
  const receiver = openDataStore(macData);
  assert.notEqual(receiver.storeId, originStoreId);
  checkLocal(receiver, []);
  const importScope = Object.freeze({ ...scope, deviceId: mac.deviceId,
    originStoreId: receiver.storeId, purpose: 'approved-pull-only' });
  const approved = new Set();
  let expected;

  // A separate synthetic decision gates the exchange itself. No editor grant is reused.
  const transfer = Object.freeze({ ...destination, originStoreId, source: 'current',
    sender: linux.deviceId, recipient: mac.deviceId, purpose: 'canonical-transfer',
    rows: structuredClone(deliveries) });
  const registry = Array.from(devices, ([deviceId, key]) => ({ deviceId, source: 'current',
    publicKey: key.export({ type: 'spki', format: 'pem' }) }));
  const localOnly = /denied-note|denied-save|Denied text|linked-note|linked-save|Linked text/;
  const acks = [], pulls = [];
  async function connect(options, initialize, expectedEdits, approval) {
    assert.equal(approval, transfer);
    assert.equal(approval.purpose, 'canonical-transfer');
    assert.equal(approval.originStoreId, originStoreId);
    assert.equal(approval.source, options.source);
    assert.deepEqual(approval.rows, deliveries);
    const peerScope = { ...destination, privateKey: owner.privateKey };
    const sync = createDeviceSync(canonical, { devices: registry },
      { directoryId, initialize, scope: peerScope });
    try {
      const exchange = createPeerServer({ ...peerScope, devices, handle: sync });
      const client = openLocalDevice({ ...options, async exchange(frame) {
        assert.equal(frame.deviceId, options.deviceId);
        assert.ok([transfer.sender, transfer.recipient].includes(frame.deviceId));
        for (const field of Object.keys(destination)) assert.equal(frame[field], transfer[field]);
        assert.doesNotMatch(JSON.stringify(frame), localOnly);
        const push = frame.request?.op === 'push';
        if (push) {
          assert.equal(frame.deviceId, transfer.sender);
          const { proof, ...row } = frame.request.delivery;
          assert.equal(typeof proof, 'string');
          assert.deepEqual(row, transfer.rows[acks.length]);
        }
        if (frame.request && !push) {
          assert.equal(frame.request.op, 'pull');
          const { proof, since, device, ...extra } = frame.request.query;
          assert.equal(typeof proof, 'string');
          assert.equal(device, options.deviceId);
          assert.ok(Number.isSafeInteger(since));
          assert.deepEqual(extra, {});
        }
        const reply = await exchange(frame);
        assert.doesNotMatch(JSON.stringify(reply), localOnly);
        if (frame.request) {
          const { signature, response, ...header } = reply;
          assert.equal(header.type, 'result');
          assert.equal(header.responseDigest, createHash('sha256').update(JSON.stringify(response)).digest('hex'));
          assert.ok(verify(null, Buffer.from(JSON.stringify(header)), owner.publicKey, Buffer.from(signature, 'base64')));
        }
        if (push) {
          const { response } = reply;
          assert.equal(response.status, 'committed');
          assert.equal(response.ack.changeId, frame.request.delivery.changeId);
          acks.push(structuredClone(response.ack));
        } else if (frame.request && options === mac) {
          assert.equal(reply.response.status, 'ok');
          pulls.push({ since: frame.request.query.since, changes: structuredClone(reply.response.changes) });
        }
        return reply;
      } });
      let subscription;
      try {
        if (options === mac) {
          const editor = openDataStore(macData, { existing: true });
          assert.equal(editor.storeId, importScope.originStoreId);
          const replicaImport = Object.freeze({ scope: importScope, device: client,
            authorize(actual, side) {
              if (!equal(actual, importScope) || !expected.some(row => equal(row, side))) return false;
              approved.add(side.changeId);
              return true;
            },
          });
          const subscribe = prepareReplicaImport(editor, { replicaImport });
          // Supply only the lifecycle flag consumed by the in-process subscription.
          subscription = await subscribe({ listening: true });
          subscription.activate();
        }
        assert.deepEqual((await client.snapshot()).edits, expectedEdits);
        assert.equal(await client.reconnect(), 'ok');
        return { state: await client.snapshot(), sides: await client.changes() };
      } finally { try { subscription?.stop(); } finally { client.close(); } }
    } finally { sync.close(); }
  }

  await assert.rejects(connect(linux, true, pending, scope), assert.AssertionError);
  const sent = await connect(linux, true, pending, transfer);
  assert.equal(acks.length, 2);
  const committed = deliveries.map((delivery, i) => ({ delivery, status: 'committed', ack: acks[i] }));
  assert.deepEqual(sent.state.edits, committed);
  const journalPath = join(canonical, 'device-sync');
  const journal = openJournal(journalPath);
  const doc = journal.read();
  const history = journal.store.snapshot().history;
  assert.equal(Object.keys(doc.entities).length, 2);
  assert.equal(Object.keys(doc.changes).length, 2);
  assert.deepEqual(doc.conflicts, []);
  expected = changes.map(({ source, kind, id, body, changeId }, i) => {
    const { seq, commit } = acks[i];
    assert.equal(journal.tokenForSeq(seq), commit);
    assert.ok(journal.receipt(commit));
    const key = source + '/' + kind + '/s:' + id;
    const entity = doc.entities[key];
    assert.deepEqual(entity.history, [{ revision: 1, changeId, seq }]);
    assert.deepEqual(entity.head.body, body);
    assert.deepEqual(entity.retained, []);
    return { key, source, kind, id, body, changeId, seq, revision: 1 };
  });
  assert.deepEqual(sent.sides, expected);
  assert.equal(sent.state.since, doc.seq);
  const pulled = await connect(mac, false, [], transfer);
  assert.deepEqual(pulled.sides, expected);
  assert.deepEqual(pulled.state, { version: 1, deviceId: mac.deviceId, source: 'current',
    blocked: false, since: doc.seq, edits: [] });
  assert.deepEqual(approved, new Set(changes.map(change => change.changeId)));
  checkLocal(receiver, changes);
  const persisted = receiver.store.snapshot();
  assert.equal(persisted.history.length, 2);
  assert.deepEqual(await connect(linux, false, committed, transfer), sent);
  assert.deepEqual(await connect(mac, false, [], transfer), pulled);
  assert.equal(acks.length, 2);
  assert.deepEqual(pulls, [{ since: 0, changes: expected }, { since: doc.seq, changes: [] }]);
  checkLocal(receiver, changes);
  assert.deepEqual(openDataStore(macData, { existing: true }).store.snapshot(), persisted);
  assert.deepEqual(openDataStore(data, { existing: true }).store.snapshot(), local);
  const reopened = openJournal(journalPath);
  assert.deepEqual(reopened.read(), doc);
  assert.deepEqual(reopened.store.snapshot().history, history);
});
