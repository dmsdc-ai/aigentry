import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign, verify as verifySignature } from 'node:crypto';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual as equal } from 'node:util';
import { applyChange, editorService, openDataStore } from '../apps/server/store-api.mjs';
import { createDeviceSync } from '../apps/server/device-sync.mjs';
import { openJournal } from '../modules/sync/journal.mjs';
import { matchesManagedEditor, openManagedLocalDevice, restoreManagedLocalDevice }
  from '../modules/sync/local-device.mjs';
import { createPeerClient, createPeerServer } from '../modules/sync/peer-channel.mjs';
import { __internals } from '../modules/sync/replica.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
// Keep bodies, credentials, tokens and linkable digests out of assertion diffs.
function same(actual, expected) {
  assert.ok(equal(actual, expected), 'synthetic control mismatch');
}

const jsonHash = value => hash(JSON.stringify(value));
const replicaHash = value => hash('replica.sync.v1\n' + JSON.stringify(value));

function freeze(value) {
  for (const item of Object.values(value)) if (item && typeof item === 'object') freeze(item);
  return Object.freeze(value);
}

// Body keys in store canonical order for independent editor marker computation.
const changes = freeze([
  { changeId: 'save-task', source: 'current', kind: 'task', id: 'item-one', base: 0,
    body: { note: '', priority: 'mid', project: 'demo', status: 'todo', title: 'One' } },
  { changeId: 'save-note', source: 'current', kind: 'note', id: 'item-two', base: 0,
    body: { body: 'Text', project: 'demo', tags: '', title: 'Two' } },
]);
const rows = freeze(changes.map(change => ({ status: 'pending', delivery: { device: 'phone', ...change } })));
const keyOf = ({ source, kind, id }) => source + '/' + kind + '/s:' + id;

function checkSigned(frame, expected, key) {
  const { signature, ...header } = frame;
  same(header, expected);
  const bytes = Buffer.from(signature, 'base64');
  same(bytes.toString('base64'), signature);
  assert.ok(verifySignature(null, Buffer.from(JSON.stringify(expected)), key, bytes));
}

function pin(directory) {
  const info = lstatSync(directory, { bigint: true });
  assert.ok(info.isDirectory() && realpathSync(directory) === directory && !(info.mode & 0o077n));
  return String(info.dev) + ':' + info.ino;
}

// Compare closed trees including history and flags. Never parse or reconstruct signed files.
function evidence(path) {
  const info = lstatSync(path, { bigint: true });
  if (info.isDirectory()) return readdirSync(path).sort().map(name => [name, evidence(join(path, name))]);
  assert.ok(info.isFile());
  return [info.dev, info.ino, info.mode, hash(readFileSync(path))];
}

function readJournal(path, clientPin, acks, revoked) {
  const journal = openJournal(path, undefined, 'existing');
  const doc = journal.read();
  const registration = { deviceId: 'phone', source: 'current', spkiSha256: clientPin,
    status: revoked ? 'revoked' : 'approved', quarantined: revoked };
  if (revoked) {
    const { revokeRequestedAt, revokedAt } = doc.devices['d:phone'];
    assert.ok(Number.isSafeInteger(revokeRequestedAt) && revokeRequestedAt > acks.at(-1).seq);
    same(revokedAt, revokeRequestedAt + 1);
    Object.assign(registration, { revokeRequestedAt, revokedAt });
    same(doc.quarantine, [{ seq: revokeRequestedAt, deviceId: 'phone', changeId: null,
      reason: 'revoked', payloadDigest: null, deviceStateChanged: true, durable: true }]);
  } else same(doc.quarantine, []);
  same(doc.devices, { 'd:phone': registration });
  for (const field of ['conflicts', 'pending', 'held']) same(doc[field], []);
  same(Object.keys(doc.entities).length, acks.length);
  same(Object.keys(doc.changes).length, acks.length);
  same(new Set(acks.map(a => a.commit)).size, acks.length);
  for (const [index, { seq, commit, changeId }] of acks.entries()) {
    const row = changes[index];
    const key = keyOf(row);
    same(changeId, row.changeId);
    assert.ok(Number.isSafeInteger(seq) && seq > (acks[index - 1]?.seq ?? 0));
    assert.ok(typeof commit === 'string' && commit.length > 0);
    same(journal.tokenForSeq(seq), commit);
    const receipt = journal.receipt(commit);
    assert.ok(receipt?.durable && receipt.status === 'applied');
    const entity = doc.entities[key];
    same(entity.history, [{ revision: 1, changeId, seq }]);
    same(entity.retained, []);
    // Both the envelope below and the fixed fixture bodies have sorted keys.
    const { base, body, id, kind, source } = row;
    const payloadDigest = replicaHash({ base, body, changeId, device: 'phone', id, kind, source });
    same(entity.head, { body, revision: 1, deviceId: 'phone', seq, changeId,
      payloadDigest, bodyDigest: replicaHash(body) });
    const entry = doc.changes['c:' + changeId];
    same([entry.key, entry.seq, entry.deviceId], [key, seq, 'phone']);
    same(entry.payloadDigest, entity.head.payloadDigest);
  }
  return journal.store.snapshot().history.length;
}

async function experiment(t, scenario) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'fake013-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = label => mkdtempSync(join(root, label));
  const data = directory('origin-'), device = directory('device-'), vault = directory('vault-');
  const canonical = directory('canonical-'), journal = join(canonical, 'device-sync');
  const origin = openDataStore(data);
  const paths = [data, origin.store.dir, device, vault, canonical];
  const pins = paths.map(pin);
  const client = generateKeyPairSync('ed25519'), server = generateKeyPairSync('ed25519');
  const clientPin = hash(client.publicKey.export({ type: 'spki', format: 'der' }));
  const inspectJournal = (path, acks, revoked = false) => readJournal(path, clientPin, acks, revoked);
  const destination = { serverId: 'linux', storeId: 'journal', generation: 1 };
  const profile = { deviceId: 'phone', source: 'current', ...destination };
  const scope = Object.freeze({ user: 'synthetic', task: '1368', session: 'fake001', attempt: 1,
    purpose: 'offline-pending-only', originStoreId: origin.storeId, ...profile });
  const options = Object.freeze({ directory: device, directoryId: pins[2], ...profile,
    privateKey: client.privateKey, serverKey: server.publicKey });
  const owner = Object.freeze({ directory: vault, directoryId: pins[3], scopeId: 'fake001-1368-1',
    active: () => equal(paths.map(pin), pins), editorScope: Object.freeze({ ...scope }) });
  const wrong = Object.freeze({ ...scope, attempt: 2 });
  const receipts = [], intents = [];
  const localEvidence = () => [data, device, vault].map(evidence);
  let baseline;

  async function session(initialize, work) {
    assert.ok(owner.active());
    if (!initialize) same(localEvidence(), baseline);
    const handle = openManagedLocalDevice({ ...options, initialize }, owner);
    let editor;
    try {
      const current = openDataStore(data, { existing: true });
      const pair = Object.freeze({ snapshot: handle.snapshot, enqueue: handle.enqueue });
      const local = Object.freeze({ managed: true, scope, device: pair,
        authorize: (actual, row) => owner.active() && equal(actual, scope) &&
          rows.some(item => equal(item.delivery, row)) });
      function verify() {
        assert.ok(owner.active());
        assert.ok(matchesManagedEditor(pair.snapshot, scope, pair.enqueue, rows));
        same(current.store.managedIntents(), intents);
        const snapshot = current.store.snapshot();
        same(snapshot.slots, 2);
        same(snapshot.conflicts, []);
        same(snapshot.records.length, 2);
        for (const { slot, digest, change } of intents) {
          const { base, ...fields } = change;
          same(snapshot.records.find(record => record.slot === slot),
            { ...fields, slot, digest, revision: 1 });
        }
        if (editor) {
          editor.active();
          for (const receipt of receipts) editor.check(receipt);
        }
        return true;
      }
      async function pending() {
        same(await handle.snapshot(), { version: 1, deviceId: 'phone', source: 'current',
          since: 0, blocked: false, edits: rows });
        same(await handle.changes(), []);
        verify();
      }
      if (!initialize) {
        await pending(); // No gap repair before comparison.
        await assert.rejects(editorService(current, Object.freeze({ ...local, scope: wrong,
          authorize: () => true })), /managed editor unavailable/);
      }
      editor = await editorService(current, local);
      await editor.resume();
      if (initialize) {
        for (const [i, change] of changes.entries()) {
          const { receipt, conflict } = await applyChange({ ...current, editor }, structuredClone(change));
          const slot = i + 1;
          same([conflict, receipt.status, receipt.durable, receipt.duplicate, receipt.slot,
            receipt.changeId, receipt.base], [false, 'applied', true, false, slot, change.changeId, 0]);
          editor.check(receipt);
          receipts.push(Object.freeze(receipt));
          const marker = hash(JSON.stringify([Object.values(scope), slot, rows[i].delivery]));
          const digest = jsonHash(change.body);
          same(receipt.digest, digest);
          intents.push({ slot, marker, digest, change });
        }
        freeze(intents);
        await pending();
        const before = localEvidence();
        same(await handle.reconnect(), 'retry');
        same(localEvidence(), before);
      }
      await pending();
      await work?.(verify, local);
      await pending();
    } finally {
      try { await editor?.stop(); } finally { handle.close(); }
    }
    if (initialize) baseline = localEvidence();
    else same(localEvidence(), baseline);
  }

  const frames = [], challenges = new Set(), commits = [], acks = [];
  const peerScope = { ...destination, privateKey: server.privateKey };
  const pem = key => key.export({ type: 'spki', format: 'pem' });
  function receiver(initialize, revoked = false, key = client.publicKey) {
    assert.ok(owner.active());
    return createDeviceSync(canonical, { devices: [{ deviceId: 'phone', source: 'current',
      publicKey: pem(key), revoked }] },
    { directoryId: pins[4], initialize, scope: peerScope });
  }
  receiver(true).close();
  paths.push(journal);
  pins.push(pin(journal));
  await session(true);
  const initial = inspectJournal(journal, []);
  // Change only the registered key, keeping the owner, source and journal fixed.
  const otherKey = generateKeyPairSync('ed25519').publicKey;
  assert.throws(() => receiver(false, false, otherKey).close(), /device sync initialization refused/);
  same(inspectJournal(journal, []), initial);
  const exchange = frame => { frames.push(frame.type); throw new Error('unexpected exchange'); };
  for (const open of [openManagedLocalDevice, restoreManagedLocalDevice]) {
    assert.throws(() => open({ ...options, exchange }, owner), /Local device unavailable/);
  }
  assert.throws(() => openManagedLocalDevice(options, Object.freeze({ ...owner, editorScope: wrong })),
    /Local device unavailable/);
  same(frames, []);
  same(localEvidence(), baseline);

  // Both capabilities have one synthetic issuer. Clone rejection tests identity,
  // not independent issuer decisions or validation of a serialized grant.
  const run = freeze({ scope, scopeId: owner.scopeId, pins, intents, rows, op: 'push',
    clientKey: hash(pem(client.publicKey)), serverKey: hash(pem(server.publicKey)),
    expires: Date.now() + 120_000, order: scenario === 'deliver' ? [0, 0, 1] : [0, 0] });
  const push = Object.freeze({ purpose: 'canonical-transfer', run });
  const receive = Object.freeze({ purpose: 'canonical-receive', run });
  let revoked = false, busy = false, step = 0, original, dispatches = 0;
  let stoppedByClient = false;
  async function send(verify, grant, approval, index, fault) {
    const allowed = () => !revoked && grant === push && approval === receive &&
      Date.now() < run.expires && verify();
    if (busy || !allowed() || run.order[step] !== index || !rows[index]) throw new Error('scope denied');
    busy = true;
    const retry = step++ === 1;
    let sync;
    try {
      if (!allowed()) throw new Error('scope denied');
      const row = rows[index].delivery;
      let request = original;
      if (!retry) {
        const bytes = Buffer.from(__internals.canonical(__internals.proofPayload(row)));
        const proof = sign(null, bytes, client.privateKey).toString('base64');
        request = freeze({ op: 'push', delivery: { ...row, proof } });
        if (index === 0) original = request;
      }
      const { proof, ...payload } = request.delivery;
      assert.ok(typeof proof === 'string' && equal(payload, row));
      sync = receiver(false);
      const devices = new Map([['phone', client.publicKey]]);
      const peer = createPeerServer({ ...peerScope, devices, async handle(input) {
        if (!allowed() || !equal(input, request)) throw new Error('receiver denied');
        dispatches++;
        const result = await sync(input);
        if (!allowed()) throw new Error('receiver revoked');
        return result;
      } });
      let hello, challenge, commit;
      const transport = createPeerClient({ ...options, async exchange(frame) {
        // Count even a commit caught by the exchange guard after cancellation.
        frames.push(frame.type);
        if (!allowed()) throw new Error('transfer revoked');
        if (frame.type === 'commit') {
          assert.ok(equal(frame.request, request));
          const { request: outgoing, ...signedCommit } = frame;
          const requestDigest = jsonHash(outgoing);
          same(requestDigest, jsonHash(request));
          commit = { ...challenge, type: 'commit', requestDigest };
          checkSigned(signedCommit, commit, client.publicKey);
          commits.push(requestDigest);
        } else {
          same(frame.type, 'hello');
          assert.ok(!Object.hasOwn(frame, 'request'));
          hello = { version: 'sync.peer.ed25519.v1', ...destination, deviceId: 'phone',
            clientNonce: frame.clientNonce, issuedAt: frame.issuedAt, type: 'hello' };
          checkSigned(frame, hello, client.publicKey);
        }
        const reply = await peer(frame);
        if (!allowed()) throw new Error('transfer revoked');
        if (frame.type === 'hello') {
          challenge = { ...hello, type: 'challenge', challenge: reply.challenge };
          checkSigned(reply, challenge, server.publicKey);
          assert.ok(!challenges.has(reply.challenge));
          challenges.add(reply.challenge);
          if (fault === 'cancel') revoked = true;
        } else if (fault === 'lose') {
          // Only the test observer sees this reply. Verify the effect from disk
          // before retrying, never return it as a successful client result.
          same(reply.type, 'result');
          const { response, ...signedResult } = reply;
          checkSigned(signedResult, { ...commit, type: 'result',
            responseDigest: jsonHash(response) }, server.publicKey);
          committed(response, index, false);
          acks.push(reply.response.ack);
          throw new Error('lost reply');
        }
        return reply;
      } });
      const result = await transport(request, () => {
        const active = allowed();
        if (revoked && !active) stoppedByClient = true;
        return active;
      });
      assert.ok(allowed());
      return result;
    } finally {
      sync?.close();
      busy = false;
    }
  }

  function committed(result, index, replay) {
    same(result.status, 'committed');
    same(result.key, keyOf(changes[index]));
    same(result.revision, 1);
    same(result.ack.changeId, changes[index].changeId);
    same(result.replayed, replay ? true : undefined);
  }

  await session(false, async (verify, local) => {
    same(matchesManagedEditor(local.device.snapshot, wrong, local.device.enqueue, rows), false);
    for (const [sender, recipient, index] of [
      [undefined, receive, 0], [local, receive, 0], [push, undefined, 0], [push, push, 0],
      [freeze({ ...push, run: { ...run, scope: wrong } }), receive, 0],
      [push, receive, 1], [push, receive, 2],
    ]) await assert.rejects(send(verify, sender, recipient, index), /scope denied/);
    same(frames, []);
    same(dispatches, 0);
    same(inspectJournal(journal, []), initial);
    await assert.rejects(send(verify, push, receive, 0, scenario === 'cancel' ? 'cancel' : 'lose'),
      /Peer exchange refused/);
  });

  if (scenario === 'cancel') {
    await session(false, verify => assert.rejects(send(verify, push, receive, 0), /scope denied/));
    assert.ok(stoppedByClient);
    same(frames, ['hello']);
    same(challenges.size, 1);
    same(dispatches, 0);
    same(inspectJournal(journal, []), initial);
    return;
  }

  same(acks.length, 1);
  same(dispatches, 1);
  const afterLoss = inspectJournal(journal, acks);
  same(afterLoss, initial + 1);
  const denied = scenario === 'revoked';
  if (denied) {
    receiver(false, true).close();
    inspectJournal(journal, acks, true);
  }
  await session(false, async verify => {
    // The stale registry still discloses the synthetic request. Only the
    // journal's refusal of a replay ACK is under test in the revoked case.
    const replay = await send(verify, push, receive, 0);
    same(commits.length, 2);
    same(commits[1], commits[0]);
    if (denied) {
      same(replay.status, 'quarantined');
      same(replay.reason, 'revoked-device');
      same(replay.ack, null);
      return;
    }
    committed(replay, 0, true);
    same(replay.ack, acks[0]);
    same(inspectJournal(journal, acks), afterLoss);
    const note = await send(verify, push, receive, 1);
    committed(note, 1, false);
    acks.push(note.ack);
    await assert.rejects(send(verify, push, receive, 1), /scope denied/);
  });
  const count = denied ? 2 : 3;
  same(dispatches, count);
  same(challenges.size, count);
  same(frames, Array(count).fill(['hello', 'commit']).flat());
  const history = inspectJournal(journal, acks, denied);
  if (!denied) same(history, initial + 2);
  await session(false);
  same(inspectJournal(journal, acks, denied), history);
}

test('managed pending task and note survive authorized peer delivery and lost-result replay',
  t => experiment(t, 'deliver'));
test('withdrawal after challenge stops disclosure and remains effective on reopen',
  t => experiment(t, 'cancel'));
test('durable receiver revocation prevents replay ACK under stale registration',
  t => experiment(t, 'revoked'));
