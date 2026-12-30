import { spawnSync } from 'node:child_process';
import { createPrivateKey, createPublicKey, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, openSync, rmdirSync } from 'node:fs';
import { readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { enrollEditorWindow, receiveEnrolledWindow } from '../modules/sync/device-cli.mjs';
import * as api from '../apps/server/store-api.mjs';
import test from 'node:test';
import { isDeepStrictEqual as equal } from 'node:util';
import { applyChange, buildState, editorService, openDataStore } from '../apps/server/store-api.mjs';
import { openLocalDevice } from '../modules/sync/local-device.mjs';
import { openJournal } from '../modules/sync/journal.mjs';

const cli = fileURLToPath(new URL('../bin/aigentry.js', import.meta.url));
const destination = { serverId: 'linux', storeId: 'journal', generation: 1 };
const pem = key => key.export({ type: key.type === 'private' ? 'pkcs8' : 'spki', format: 'pem' });
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const localOnly = /item-three|save-three|Local only/;
const changes = [
  { source: 'current', kind: 'task', id: 'item-one', changeId: 'save-one', base: 0,
    body: { title: 'Pack', project: 'demo', status: 'todo', priority: 'mid', note: '' } },
  { source: 'current', kind: 'note', id: 'item-two', changeId: 'save-two', base: 0,
    body: { title: 'Route', project: 'demo', body: 'Bring maps', tags: '' } },
];
const denied = { ...changes[1], id: 'item-three', changeId: 'save-three',
  body: { ...changes[1].body, body: 'Local only' } };
const deliveries = changes.map(change => ({ device: 'linux-editor', ...change }));
const pending = deliveries.map(delivery => ({ delivery, status: 'pending' }));

function pin(directory) {
  const { dev, ino } = statSync(directory, { bigint: true });
  return String(dev) + ':' + String(ino);
}


function ownerPin(path) {
  const { dev, ino, birthtimeNs } = lstatSync(path, { bigint: true });
  return [path, [dev, ino, birthtimeNs].join(':')];
}

function ownerProof({ publicKey, server, doc, history, expected, mac }) {
  return digest([publicKey, mac.serverKey, server.devices, doc, history, expected]);
}

function launch(root, verb, directory, config) {
  const child = spawn(process.execPath, [cli, 'peer', verb, '--dir', directory], {
    cwd: root, env: { HOME: root, TMPDIR: root }, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  let failed = false, output = '';
  const done = new Promise(resolve => {
    child.on('error', () => { failed = true; });
    for (const pipe of child.stdio) pipe.on('error', () => { failed = true; });
    child.stderr.on('data', () => { failed = true; });
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.once('close', (code, signal) => resolve(() => {
      assert.ok(!failed && code === 0 && !signal, 'peer ' + verb + ' failed');
      assert.ok(output.endsWith('\n') && !localOnly.test(output) &&
        !/PRIVATE KEY|PUBLIC KEY|privateKey|serverKey/.test(output), 'unexpected wire output');
      try { return output.slice(0, -1).split('\n').map(line => JSON.parse(line)); }
      catch { assert.fail('invalid peer frame'); }
    }));
  });
  child.stdio[3].end(JSON.stringify(config));
  return { child, done };
}

async function transfer(root, device, serverDir, server, publicKey, ops) {
  const { directory, privateKey, serverKey, ...identity } = device;
  const a = launch(root, 'once', directory, { ...identity, privateKey: pem(privateKey), serverKey: pem(serverKey) });
  let b;
  try {
    b = launch(root, 'serve', serverDir, server);
    a.child.stdout.pipe(b.child.stdin);
    b.child.stdout.pipe(a.child.stdin);
    const [clientOutput, serverOutput] = await Promise.all([a.done, b.done]);
    const sent = clientOutput(), received = serverOutput();
    return verifyFrames(sent, received, identity, publicKey, serverKey, ops);
  } finally {
    for (const peer of [a, b]) peer?.child.stdin.end();
    await Promise.all([a.done, b?.done]);
  }
}

function verifyFrames(sent, received, identity, publicKey, serverKey, ops) {
  assert.equal(sent.length, 2 * ops.length);
  assert.equal(received.length, sent.length);
  return ops.map((op, i) => {
    const hello = sent[2 * i], challenge = received[2 * i];
    const commit = sent[2 * i + 1], result = received[2 * i + 1];
    for (const [frame, type, key] of [[hello, 'hello', publicKey], [challenge, 'challenge', serverKey],
      [commit, 'commit', publicKey], [result, 'result', serverKey]]) {
      const { signature, request, response, ...header } = frame;
      assert.ok(type === header.type && header.deviceId === identity.deviceId &&
        Object.entries(destination).every(([k, v]) => header[k] === v));
      assert.ok(verify(null, Buffer.from(JSON.stringify(header)), key, Buffer.from(signature, 'base64')));
      assert.ok(header.clientNonce === hello.clientNonce);
      if (type !== 'hello') assert.ok(header.challenge === challenge.challenge);
    }
    assert.ok(commit.requestDigest === digest(commit.request) && result.requestDigest === commit.requestDigest);
    assert.ok(result.responseDigest === digest(result.response));
    assert.ok(commit.request.op === op);
    if (op === 'push') {
      const { proof, ...delivery } = commit.request.delivery;
      assert.ok(typeof proof === 'string' && equal(delivery, deliveries[i]));
      assert.ok(result.response.status === 'committed' && result.response.ack.changeId === delivery.changeId);
    } else {
      const { device, since, proof } = commit.request.query;
      assert.ok(device === identity.deviceId && since === 0 && typeof proof === 'string');
      assert.ok(result.response.status === 'ok');
    }
    return result.response;
  });
}

function freezeTree(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freezeTree);
    Object.freeze(value);
  }
  return value;
}

// Same peer serve process and newline framing for both Mac paths. Keep the
// transcript independent of what the client accepts or discards after stop.
function channel(root, canonical, server, mac, publicKey, beforeSend, beforeReply) {
  const sent = [];
  let peer, lines;
  return {
    sent,
    async exchange(frame) {
      beforeSend();
      const line = JSON.stringify(frame);
      sent.push(JSON.parse(line));
      if (sent.length > 2 || localOnly.test(line) ||
          /PRIVATE KEY|PUBLIC KEY|privateKey|serverKey/.test(line)) throw Error('unexpected frame');
      if (!peer) {
        peer = launch(root, 'serve', canonical, server);
        lines = createInterface({ input: peer.child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
      }
      peer.child.stdin.write(line + '\n');
      const reply = await lines.next();
      if (reply.done) throw Error('missing reply');
      const result = JSON.parse(reply.value);
      beforeReply(frame.type);
      return result;
    },
    async finish() {
      if (!peer) {
        assert.equal(sent.length, 0);
        return [];
      }
      peer.child.stdin.end();
      const received = (await peer.done)();
      return verifyFrames(sent, received, mac, publicKey, mac.serverKey, ['pull']);
    },
  };
}

async function refused(action) {
  let result;
  try { result = await action(); }
  catch (error) {
    assert.ok(error instanceof Error && error.message.length > 0 && error.message.length < 160 &&
      !/item-|save-|Bring maps|Pack|Route|PRIVATE|PUBLIC|[/\\]|synthetic|Local only/i.test(error.message),
      'unsafe refusal');
    return;
  }
  assert.equal(result === false, true, 'refusal must be explicit');
}

async function exercise(t, mode) {
  const tmp = realpathSync.native(tmpdir());
  assert.notEqual(tmp, '/');

  const root = mkdtempSync(join(tmp, 'editor-window-'));
  const rootPin = pin(root);
  function privatePath(path, directory, expectedPin) {
    assert.ok(path === root || path.startsWith(root + '/'));
    const info = lstatSync(path, { bigint: true });
    assert.ok(directory ? info.isDirectory() : info.isFile() && info.nlink === 1n);
    assert.equal(info.uid, BigInt(process.getuid()));
    assert.equal(info.mode & 0o7777n, directory ? 0o700n : 0o600n);
    assert.equal(realpathSync.native(path), path);
    const id = String(info.dev) + ':' + String(info.ino);
    if (expectedPin !== undefined) assert.equal(id, expectedPin);
    return id;
  }
  t.after(() => {
    privatePath(root, true, rootPin);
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
  const linux = provision('linux-editor');
  const mac = provision('mac');
  const { storeId: originStoreId } = openDataStore(data);
  const scope = Object.freeze({ ...destination, deviceId: 'linux-editor', source: 'current', originStoreId,
    user: 'synthetic', task: '1368', session: 'fake003', attempt: 1, purpose: 'offline-pending-only' });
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
    const source = openDataStore(data);
    const editor = await editorService(source, editorIntent);
    assert.ok(editor);
    try {
      await editor.resume();
      for (const change of [changes[0], denied, changes[1]]) {
        const { receipt, conflict } = await applyChange({ ...source, editor }, change);
        assert.ok(!conflict && receipt.durable && !receipt.duplicate &&
          receipt.status === 'applied' && receipt.changeId === change.changeId);
      }
    } finally { await editor.stop(); }
  } finally { offline.close(); }
  assert.deepEqual(decisions, new Set(['save-one', 'save-two', 'save-three']));
  const local = openDataStore(data).store.snapshot();
  assert.equal(local.records.length, 3);
  assert.deepEqual(local.records.find(row => row.id === denied.id).body, denied.body);

  const inspection = openLocalDevice(linux);
  try {
    assert.deepEqual(await inspection.snapshot(), { version: 1, deviceId: 'linux-editor', source: 'current',
      since: 0, blocked: false, edits: pending });
    assert.deepEqual(await inspection.changes(), []);
  } finally { inspection.close(); }

  const registry = Array.from(devices, ([deviceId, key]) => ({ deviceId, source: 'current',
    publicKey: key.export({ type: 'spki', format: 'pem' }) }));
  const server = { ...destination, directoryId, privateKey: pem(owner.privateKey), devices: registry };
  const [first, second, pull] = await transfer(root, linux, canonical, { ...server, initialize: true },
    devices.get(linux.deviceId), ['push', 'push', 'pull']);
  assert.equal(pull.cursor, 4);
  assert.deepEqual([first.ack.seq, second.ack.seq], [3, 4]);
  const acks = [first.ack, second.ack];
  const journalPath = join(canonical, 'device-sync');
  const journal = openJournal(journalPath, undefined, 'existing');
  const doc = journal.read();
  const history = journal.store.snapshot().history;
  assert.equal(Object.keys(doc.entities).length, 2);
  assert.equal(Object.keys(doc.changes).length, 2);
  assert.deepEqual(doc.conflicts, []);
  const expected = changes.map(({ source, kind, id, body, changeId }, i) => {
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
  assert.ok(equal(pull.changes, expected) && pull.cursor === doc.seq);
  assert.ok(!localOnly.test(JSON.stringify(doc)));

  const macData = join(root, 'mac-editor');
  const original = openDataStore(macData);
  const editorPin = pin(macData), storePin = pin(original.store.dir);
  const scopeMac = { ...destination, deviceId: mac.deviceId, source: mac.source,
    originStoreId: original.storeId, user: 'synthetic', task: '1368',
    session: 'fake002', attempt: 1, purpose: 'approved-pull-only' };
  const plan = { operationId: 'bootstrap-' + mode, expiresAt: Date.now() + 60000,
    since: 0, cursor: doc.seq, changes: structuredClone(expected) };

  const fixture = { root, canonical, directoryId, data, local, doc, history, expected, server,
    mac: { ...mac, privateKey: pem(mac.privateKey), serverKey: pem(mac.serverKey) },
    publicKey: pem(devices.get(mac.deviceId)), editorPin, storePin, scopeMac, plan,
    originStoreId, scope, linuxId: linux.deviceId, epoch: randomUUID() };
  if (mode !== 'restart') return receiveFixture(t, mode, fixture);

  // Only this parent creates the disposable roots and issues an operation.
  // The fixture is encoded once. No second approval, renewal or key generation.
  const parent = mkdtempSync(join(root, 'control-'));
  const ledger = mkdtempSync(join(parent, 'ledger-'));
  const permit = freezeTree({ roots: [parent, ledger, macData, original.store.dir,
    mac.directory, canonical].map(ownerPin), epoch: fixture.epoch, proof: ownerProof(fixture),
    scope: scopeMac, window: plan });
  fixture.binding = permit;
  fixture.receipt = enrollEditorWindow(permit, (phase, actual, receipt) =>
    phase === 'issue' && actual === permit && receipt === null);
  assert.equal(typeof fixture.receipt, 'string');
  const input = JSON.stringify(fixture);
  const store = original.store.dir;
  const state = join(mac.directory, 'state.json');
  const marker = join(mac.directory, '.initialized');
  assert.equal(store, join(macData, 'store'));
  privatePath(root, true, rootPin);
  privatePath(mac.directory, true, mac.directoryId);
  const markerPin = privatePath(marker, false);
  privatePath(state, false);
  const initial = readFileSync(state), binding = readFileSync(marker);
  function checkRoots() {
    privatePath(root, true, rootPin);
    privatePath(mac.directory, true, mac.directoryId);
    privatePath(macData, true, editorPin);
    privatePath(store, true, storePin);
    privatePath(canonical, true, directoryId);
    privatePath(marker, false, markerPin);
    privatePath(state, false);
    assert.equal(pin(mac.directory), mac.directoryId);
    assert.equal(pin(macData), editorPin);
    assert.equal(pin(store), storePin);
    assert.equal(pin(canonical), directoryId);
    assert.deepEqual(readdirSync(mac.directory).sort(), ['.initialized', 'state.json']);
    assert.ok(readFileSync(marker).equals(binding));
    assert.deepEqual(readdirSync(macData), ['store']);
  }
  function run() {
    checkRoots();
    assert.deepEqual(readdirSync(store), []);
    assert.ok(readFileSync(state).equals(initial));
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--owner-fixture'], {
      input, cwd: root, env: { HOME: root, TMPDIR: root }, timeout: 20000, encoding: 'utf8',
      stdio: ['pipe', 'ignore', 'pipe', 'pipe'],
    });
    if (child.status !== 0 && /^\d+$/.test(child.output?.[3] ?? '')) {
      t.diagnostic('restart child failed at line ' + child.output[3]);
    }
    assert.ok(!child.error && child.status === 0 && !child.signal && !child.stderr, 'fixture failed');
    const result = JSON.parse(child.output[3]);
    assert.equal(result.pid, child.pid);
    assert.equal(result.binding, digest(input));
    assert.ok(Date.now() < plan.expiresAt);
    checkRoots();
    return result;
  }
  const firstUse = run();
  assert.ok(firstUse.completed && firstUse.claims === 1 && firstUse.frames === 2 &&
    firstUse.writes === 2 && firstUse.effects > 0);
  const spent = join(ledger, createHash('sha256').update(plan.operationId).digest('hex') + '.spent');
  const spentPin = privatePath(spent, false);
  const spentBytes = readFileSync(spent);
  assert.ok(spentBytes.length > 0);
  const slots = readdirSync(store);
  assert.equal(slots.length, 2);
  assert.ok(!readFileSync(state).equals(initial));
  // Restore only the two disposable receiver stores in place, after child exit.
  const names = ['change-1', 'change-2'];
  assert.deepEqual(slots.sort(), names);
  const statePin = privatePath(state, false);
  function inspectSlot(name, index) {
    const directory = join(store, name);
    const directoryPin = privatePath(directory, true);
    assert.deepEqual(readdirSync(directory), ['entry']);
    const entry = join(directory, 'entry');
    const entryPin = privatePath(entry, false);
    const bytes = readFileSync(entry, 'utf8');
    const json = bytes.slice(64);
    assert.equal(bytes.slice(0, 64), createHash('sha256').update(json).digest('hex'));
    const row = JSON.parse(json);
    assert.deepEqual(row, { ...changes[index], number: index + 1, head: 0,
      status: 'applied', revision: 1, digest: digest(row.body) });
    return { directory, directoryPin, entry, entryPin };
  }
  // Preflight both committed creations before touching either one.
  const checked = names.map(inspectSlot);
  const fd = openSync(state, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd, { bigint: true });
    assert.equal(String(info.dev) + ':' + String(info.ino), statePin);
    for (const [index, slot] of checked.entries()) {
      checkRoots();
      assert.deepEqual(inspectSlot(names[index], index), slot);
      unlinkSync(slot.entry);
      privatePath(slot.directory, true, slot.directoryPin);
      assert.deepEqual(readdirSync(slot.directory), []);
      rmdirSync(slot.directory);
    }
    checkRoots();
    privatePath(state, false, statePin);
    ftruncateSync(fd, 0);
    writeFileSync(fd, initial);
  } finally { closeSync(fd); }
  const retry = run();
  assert.notEqual(firstUse.pid, retry.pid);
  privatePath(spent, false, spentPin);
  assert.deepEqual(readFileSync(spent), spentBytes);
  const counts = { admittedAfterFirst: retry.claims, framesAfterFirst: retry.frames,
    repliesAfterFirst: retry.replies, totalFramesAfterFirst: retry.frames + retry.replies, duplicateEffects: retry.effects,
    repeatedEditorWrites: retry.writes, completedAgain: Number(retry.completed) };
  t.diagnostic(JSON.stringify({ mode, firstClaims: firstUse.claims, firstFrames: firstUse.frames,
    firstEffects: firstUse.effects, firstWrites: firstUse.writes, ...counts }));
  assert.deepEqual(counts, { admittedAfterFirst: 0, framesAfterFirst: 0, repliesAfterFirst: 0, totalFramesAfterFirst: 0,
    duplicateEffects: 0, repeatedEditorWrites: 0, completedAgain: 0 }, 'one-use owner invariant');
}

async function receiveFixture(t, mode, fixture) {
  const { root, canonical, directoryId, data, local, doc, history, expected, server,
    editorPin, storePin, scopeMac, plan, originStoreId, scope, linuxId, epoch } = fixture;
  const mac = { ...fixture.mac, privateKey: createPrivateKey(fixture.mac.privateKey),
    serverKey: createPublicKey(fixture.mac.serverKey) };
  const devices = new Map([[mac.deviceId, createPublicKey(fixture.publicKey)]]);
  assert.ok(createPublicKey(mac.privateKey).equals(devices.get(mac.deviceId)));
  assert.ok(createPublicKey(server.privateKey).equals(mac.serverKey));
  const linux = { deviceId: linuxId };
  const macData = join(root, 'mac-editor'), journalPath = join(canonical, 'device-sync');
  const original = openDataStore(macData);
  const control = mode === 'control', used = mode === 'already-pulled';
  let success = mode === 'candidate';
  const cut = new Map([['before-first', 0], ['before-second', 1], ['before-cursor', 2]]).get(mode);
  if (mode === 'restart') {
    assert.ok(epoch && Date.now() < plan.expiresAt);
    assert.equal(original.storeId, scopeMac.originStoreId);
    assert.equal(pin(canonical), directoryId);
    assert.ok(equal(openJournal(journalPath, undefined, 'existing').read(), doc));
  }
  function inspectEditor(handle) {
    assert.equal(pin(macData), editorPin);
    assert.equal(pin(handle.store.dir), storePin);
    const state = buildState(handle, { sessions: [], hosts: [], devices: [], capabilities: {} });
    assert.equal(state.storeId, original.storeId);
    assert.deepEqual(state.conflicts, []);
    assert.ok(!localOnly.test(JSON.stringify(state)));
    return state.records;
  }
  assert.deepEqual(inspectEditor(original), []);
  assert.equal(original.store.snapshot().history.length, 0);
  async function inspectMac(since, sides) {
    assert.equal(pin(mac.directory), mac.directoryId);
    const receiver = openLocalDevice(mac);
    try {
      assert.deepEqual(await receiver.snapshot(), {
        version: 1, deviceId: 'mac', source: 'current', since, blocked: false, edits: [],
      });
      assert.ok(equal(await receiver.changes(), sides), 'unexpected signed replica');
    } finally { receiver.close(); }
  }
  await inspectMac(0, []);
  const empty = original.store.snapshot();
  const secondSide = plan.changes[1];
  switch (mode) {
    case 'wrong-origin': scopeMac.originStoreId = originStoreId; break;
    case 'wrong-purpose': scopeMac.purpose = scope.purpose; break;
    case 'wrong-device': scopeMac.deviceId = linux.deviceId; break;
    case 'wrong-generation': scopeMac.generation++; break;
    case 'extra-scope': scopeMac.other = true; break;
    case 'expired': plan.expiresAt = Date.now() - 1; break;
    case 'empty-id': plan.operationId = ''; break;
    case 'wrong-since': plan.since++; break;
    case 'wrong-cursor': plan.cursor++; break;
    case 'missing': plan.changes.pop(); break;
    case 'extra': plan.changes.push(structuredClone(secondSide)); break;
    case 'reordered': plan.changes.reverse(); break;
    case 'retained': secondSide.retained = true; secondSide.revision = null; break;
    case 'wrong-key': secondSide.key = plan.changes[0].key; break;
    case 'wrong-revision': secondSide.revision++; break;
    case 'extra-field': secondSide.base = 0; break;
    case 'altered-second': secondSide.body.body = 'Different approved text'; break;
  }

  let deniedIdentity = false;
  let grant, claimed = false, live = true, locked = false;
  let claims = 0, exclusions = 0, effects = 0, premature = false, interrupted = false;
  let replies = 0, attempts = 0;
  const wire = channel(root, canonical, server, mac, devices.get(mac.deviceId), () => {
    if (!control && !used && !claimed) premature = true;
  }, type => {
    replies++;
    if (type === 'commit' && (mode === 'stop' || mode === 'revoke')) {
      interrupted = true;
      if (mode === 'revoke') live = false;
      device.stop();
    }
  });
  let handoff, volatileAttempts = 0;
  const device = openLocalDevice({ ...mac, exchange: mode === 'restart'
    ? frame => handoff(() => wire.exchange(frame)) : wire.exchange });
  const current = actual => actual === grant && live && Date.now() < plan.expiresAt;
  const custody = {
    claim(actual) {
      if (mode === 'restart') volatileAttempts++;
      else attempts++;
      if (actual !== grant) deniedIdentity = true;
      if (!current(actual) || claimed || mode === 'deny-claim') return false;
      claimed = true;
      claims++;
      return mode === 'truthy-claim' ? 1 : true;
    },
    live(actual) {
      if (mode === 'truthy-live') return 1;
      return current(actual) && mode !== 'deny-live';
    },
    runIfCurrent(actual, effect) {
      exclusions++;
      if (!current(actual) || !claimed || locked || mode === 'deny-publication') return false;
      if (cut !== undefined && effects === cut + 1) {
        interrupted = true;
        live = false;
        return false;
      }
      locked = true;
      try {
        effects++;
        const result = effect();
        return current(actual) ? result : false;
      } finally { locked = false; }
    },
  };
  if (mode === 'missing-owner-method') delete custody.runIfCurrent;
  grant = {
    device: mode === 'copied-device' ? Object.freeze({ ...device }) : device,
    scope: mode === 'mutable-scope' ? scopeMac : Object.freeze(scopeMac),
    window: mode === 'mutable-body' ? Object.freeze({ ...plan,
      changes: Object.freeze(plan.changes.map(side => Object.freeze(side))) }) : freezeTree(plan),
    owner: Object.freeze(custody),
  };
  if (mode === 'extra-grant') grant.extra = true;
  if (mode !== 'mutable-grant') Object.freeze(grant);
  const target = mode === 'copied-editor' ? { ...original } : original;
  // A structurally identical copy has no owner approval for its identity.
  const attempted = mode === 'unapproved-copy' ? Object.freeze({ ...grant }) : grant;
  // Count owner attempts at the first claim boundary, including spent denials.
  // The inner volatile claim must never be attempted on replay.
  const anchor = mode === 'restart' && Object.freeze({
    binding: freezeTree(fixture.binding), receipt: fixture.receipt,
    authorize(phase, binding, receipt, editor, actual) {
      if (phase === 'claim') attempts++;
      if (actual !== grant) deniedIdentity = true;
      return current(actual) && editor === original && actual.device === device &&
        binding === fixture.binding && receipt === fixture.receipt &&
        binding.epoch === epoch && binding.proof === ownerProof(fixture) &&
        binding.roots[4][0] === mac.directory && binding.roots[5][0] === canonical;
    },
    attach(guard) {
      if (handoff) return false;
      handoff = guard;
      return true;
    },
  });
  const receive = () => mode === 'restart'
    ? receiveEnrolledWindow(target, attempted, anchor)
    : api.receiveApprovedWindow(target, attempted);
  let transcript, completed, immediate, persisted;
  try {
    if (control) {
      assert.equal(await device.reconnect(), 'ok');
    } else {
      assert.equal(typeof api.receiveApprovedWindow, 'function', 'receiver export required');
      if (used) assert.equal(await device.reconnect(), 'ok');
      if (mode === 'restart') {
        try { completed = await receive(); }
        catch (error) { await refused(() => { throw error; }); completed = false; }
        assert.ok(attempts === 1 && !deniedIdentity && Date.now() < plan.expiresAt);
        assert.ok(completed === true || completed === false);
        success = completed === true;
      } else if (success) {
        const firstRun = receive();
        const duplicate = refused(receive);
        [completed] = await Promise.all([firstRun, duplicate]);
      } else {
        await refused(receive);
      }
    }
    immediate = inspectEditor(original);
    persisted = original.store.snapshot();
    if (success || mode === 'altered-second' || interrupted) {
      await refused(receive);
      assert.equal(claims, 1);
      assert.equal(wire.sent.length, 2);
      assert.ok(equal(original.store.snapshot(), persisted));
    }
  } finally {
    device.close();
    transcript = await wire.finish();
  }
  const [received] = transcript;
  assert.ok(!premature, 'transport before claim');
  if (received) {
    assert.ok(equal(received, { status: 'ok', deviceId: mac.deviceId, cursor: doc.seq, changes: expected }));
    if (!control && !used) assert.equal(claims, 1);
  }
  if (control || used || success || cut !== undefined || ['stop', 'revoke', 'altered-second'].includes(mode)) {
    assert.equal(transcript.length, 1);
  } else if (mode !== 'deny-publication') {
    assert.equal(wire.sent.length, 0, 'invalid grant reached transport');
  }
  if (mode === 'stop' || mode === 'revoke') assert.ok(interrupted);
  if (mode === 'deny-publication') assert.ok(exclusions > 0 && effects === 0);
  if (mode === 'unapproved-copy') {
    assert.ok(deniedIdentity);
    assert.equal(claims, 0);
    assert.equal(exclusions, 0);
    assert.equal(effects, 0);
  }
  if (cut !== undefined) {
    assert.ok(interrupted);
    assert.equal(exclusions, cut + 2);
    assert.equal(effects, cut + 1);
  }
  const advanced = control || success;
  await inspectMac(advanced || used ? doc.seq : 0, advanced || used || cut !== undefined ? expected : []);
  assert.equal(pin(canonical), directoryId);
  const reopened = openJournal(journalPath, undefined, 'existing');
  assert.ok(equal(reopened.read(), doc) && equal(reopened.store.snapshot().history, history));
  assert.ok(equal(openDataStore(data).store.snapshot(), local));
  const restored = openDataStore(macData);
  const rows = inspectEditor(restored);
  assert.ok(equal(restored.store.snapshot(), persisted), 'reopening changed editor history');

  const wanted = expected.map(({ source, kind, id, body, revision }) => ({ source, kind, id, body, revision }));
  const sameRecord = (a, b) => a.source === b.source && a.kind === b.kind && a.id === b.id;
  const missingOrWrong = records => wanted.filter(target =>
    !equal(records.filter(row => sameRecord(row, target)), [target])).length;
  const duplicates = entries => entries.filter((row, i) =>
    entries.findIndex(other => sameRecord(row, other)) !== i).length;
  const metrics = {
    immediateMissingOrWrong: missingOrWrong(immediate), reopenedMissingOrWrong: missingOrWrong(rows),
    duplicateRows: duplicates(rows), duplicateWrites: duplicates(persisted.history),
    unexpectedWrites: persisted.history.filter(entry => entry.status !== 'applied' ||
      !wanted.some(target => sameRecord(entry, target))).length,
  };
  const observation = { pid: process.pid, completed, claims, frames: wire.sent.length,
    replies, effects, writes: persisted.history.length };
  if (mode === 'restart') {
    assert.equal(volatileAttempts, Number(success));
    assert.equal(claims, Number(success));
    assert.equal(replies, wire.sent.length);
    if (!success) assert.equal(effects, 0);
  }
  if (cut !== undefined) {
    assert.deepEqual(immediate, rows);
    assert.equal(rows.length, cut);
    assert.equal(persisted.slots, cut);
    assert.equal(persisted.history.length, cut);
    assert.deepEqual(metrics, { immediateMissingOrWrong: 2 - cut, reopenedMissingOrWrong: 2 - cut,
      duplicateRows: 0, duplicateWrites: 0, unexpectedWrites: 0 });
    for (const [i, entry] of persisted.history.entries()) {
      assert.deepEqual(rows.filter(row => sameRecord(row, wanted[i])), [wanted[i]]);
      assert.ok(entry.slot === i + 1 && entry.changeId === expected[i].changeId &&
        sameRecord(entry, expected[i]) && entry.base === 0 && entry.head === 0 && entry.revision === 1);
    }
    return;
  }
  if (!advanced) {
    assert.ok(equal(persisted, empty) && equal(immediate, []) && equal(rows, []),
      'refusal changed editor');
    return observation;
  }
  t.diagnostic(JSON.stringify({ mode, authenticated: received.changes.length,
    writes: persisted.history.length, ...metrics }));
  const misses = control ? wanted.length : 0;
  assert.deepEqual(metrics, { immediateMissingOrWrong: misses, reopenedMissingOrWrong: misses,
    duplicateRows: 0, duplicateWrites: 0, unexpectedWrites: 0 }, 'Mac editor projection');
  assert.ok(equal(immediate, rows));
  if (control) {
    assert.ok(equal(persisted, empty));
    assert.equal(rows.length, 0);
    return;
  }
  assert.ok(completed === true && effects > 0);
  assert.equal(rows.length, 2);
  assert.equal(persisted.history.length, 2);
  assert.equal(persisted.slots, 2);
  for (const [i, entry] of persisted.history.entries()) {
    assert.ok(entry.slot === i + 1 && entry.changeId === expected[i].changeId &&
      sameRecord(entry, expected[i]) && entry.base === 0 && entry.head === 0 && entry.revision === 1);
  }
  return observation;
}

if (process.argv[2] === '--owner-fixture') {
  try {
    const input = readFileSync(0, 'utf8');
    const observation = await receiveFixture({ diagnostic() {} }, 'restart', JSON.parse(input));
    writeFileSync(3, JSON.stringify({ ...observation, binding: digest(input) }));
  } catch (error) {
    process.exitCode = 1;
    const line = error?.stack?.match(/editor-owner-baseline\.test\.mjs:(\d+)/)?.[1];
    if (line) writeFileSync(3, line);
  }
} else for (const mode of [
  'restart',
  'before-first', 'before-second', 'before-cursor', 'unapproved-copy',
  'control', 'candidate', 'deny-claim', 'deny-live', 'deny-publication',
  'truthy-claim', 'truthy-live', 'wrong-origin', 'wrong-purpose', 'wrong-device',
  'wrong-generation', 'extra-scope', 'expired', 'empty-id', 'wrong-since', 'wrong-cursor',
  'missing', 'extra', 'reordered', 'retained', 'wrong-key', 'wrong-revision', 'extra-field',
  'altered-second', 'mutable-scope', 'mutable-body', 'mutable-grant', 'extra-grant',
  'missing-owner-method', 'copied-device', 'copied-editor', 'already-pulled', 'stop', 'revoke',
]) {
  test('supervised editor window / ' + mode, { timeout: mode === "restart" ? 60000 : 30000 }, async t => {
    try { await exercise(t, mode); }
    catch (error) {
      // Never include keys, wire data, record bodies or private paths in TAP.
      const line = error?.stack?.match(/editor-owner-baseline\.test\.mjs:(\d+)/)?.[1];
      assert.fail('window check failed at line ' + (line ?? 'unknown'));
    }
  });
}
