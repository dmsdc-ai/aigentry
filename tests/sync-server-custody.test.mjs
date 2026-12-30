import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeviceSync } from '../apps/server/device-sync.mjs';
import { createCoordinator, __internals } from '../modules/sync/replica.mjs';

const { canonical, proofPayload, pullPayload } = __internals;
const marker = 'synthetic-custody-marker-0002';
const okp = { kty: 'OKP', crv: 'Ed25519', x: 'dummyX' };
const rsa = { kty: 'RSA', n: 'dummyN', e: 'AQAB' };
const ec = { kty: 'EC', crv: 'P-256', x: 'dummyX', y: 'dummyY' };
const fields = names => names.map(name => [name, { [name]: marker }]);
const cases = [
  // Keep the first twelve and their envelope aligned with sync-local-custody.
  ['OKP', { ...okp, d: marker }],
  ['RSA', { ...rsa, d: marker }],
  ['EC', { ...ec, d: marker }],
  ['oct', { kty: 'oct', k: marker }],
  ...fields(['pwd', 'PwD', 'password', 'PassWord', 'pass_word', 'pass-word', 'pass word', 'passwd']),
  ...fields(['passphrase', 'private_key', 'secret-Key', 'secret', 'apiKey', 'api.key',
    'access_token', 'refresh-token', 'credential', 'credentials', 'token', 'Authorization']),
  ['bearer', { headers: { authorization: 'Bearer ' + marker } }],
  ...['PRIVATE KEY', 'RSA PRIVATE KEY'].map(type =>
    [type, { text: '-----BEGIN ' + type + '-----\n' + marker + '\n-----END ' + type + '-----' }]),
  ...['p', 'q', 'dp', 'dq', 'qi'].map(key => ['RSA ' + key, { ...rsa, [key]: marker }]),
  ['RSA oth', { ...rsa, oth: [{ r: marker, d: marker, t: marker }] }],
];
const safe = { day: { d: 7 }, series: { k: 3 }, tokenCount: 4, passwordHintCount: 0,
  publicKeys: [okp, ec, rsa], title: 'ordinary note' };

function peer(deviceId) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const bytes = payload => Buffer.from(canonical(payload));
  const authentic = (payload, proof) => verify(null, bytes(payload), publicKey, Buffer.from(proof, 'base64'));
  function signed(payload) {
    const proof = sign(null, bytes(payload), privateKey).toString('base64');
    assert.ok(authentic(payload, proof));
    return proof;
  }
  return {
    entry: { deviceId, source: 'current', publicKey: publicKey.export({ type: 'spki', format: 'pem' }) },
    verify: authentic,
    push(value) {
      const body = { calendar: { d: 15 }, groups: [{ items: [okp, rsa, ec, { detail: value }] }] };
      const delivery = { device: deviceId, source: 'current', kind: 'note', id: 1,
        base: 0, changeId: 'offline-1', body };
      delivery.proof = signed(proofPayload(delivery));
      return { op: 'push', delivery };
    },
    pull: () => ({ op: 'pull', query: { device: deviceId, since: 0, proof: signed(pullPayload(deviceId, 0)) } }),
  };
}

function files(dir) {
  return Object.fromEntries(readdirSync(dir, { withFileTypes: true }).map(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return [entry.name, files(path)];
    assert.ok(entry.isFile());
    return [entry.name, readFileSync(path)];
  }));
}

function fixture(t, injected) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'server-custody-')));
  const writer = peer('writer'), reader = peer('reader');
  let send, slot = null, commits = 0;
  t.after(() => {
    try { send?.close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  function reopen() {
    send?.close();
    if (injected) {
      const store = {
        read: () => structuredClone(slot),
        commit(doc) { slot = structuredClone(doc); return 'commit-' + ++commits; },
      };
      const identities = [writer, reader].map(p => ({ ...p.entry, verify: p.verify }));
      send = createDeviceSync(root, { coordinator: createCoordinator({ store, identities }) });
    } else {
      send = createDeviceSync(root, { devices: [writer.entry, reader.entry] });
      assert.ok(readdirSync(join(root, 'device-sync')).length);
    }
  }
  reopen();
  return { writer, reopen, send: request => send(structuredClone(request)),
    pull: () => send(reader.pull()), snapshot: () => ({ disk: files(root), commits, slot: structuredClone(slot) }) };
}

for (const injected of [false, true]) {
  const mode = injected ? 'injected' : 'journal';
  test(mode + ' accepts signed public data and refuses a different signing key', async t => {
    const f = fixture(t, injected);
    await assert.rejects(f.send(peer('writer').push(safe)), { status: 403 });
    const request = f.writer.push(safe);
    const result = await f.send(request);
    assert.equal(result.status, 'committed');
    assert.ok(result.ack.commit);
    if (!injected) f.reopen();
    const retry = await f.send(request);
    assert.equal(retry.replayed, true);
    assert.deepEqual(retry.ack, result.ack);
    const pull = await f.pull();
    assert.equal(pull.status, 'ok');
    assert.deepEqual(pull.changes.map(change => change.body), [request.delivery.body]);
  });

  test(mode + ' authenticated credential admission', async t => {
    const corpus = injected ? cases.slice(0, 1) : cases;
    let observed = 0, admitted = 0;
    for (const [name, value] of corpus) {
      await t.test(name, async child => {
        const f = fixture(child, injected);
        const request = f.writer.push(value);
        const initial = await f.pull();
        assert.equal(initial.status, 'ok');
        assert.deepEqual(initial.changes, []);
        const before = f.snapshot();
        const first = await f.send(request);
        observed++;
        if (first.ack || ['committed', 'conflict', 'unchanged', 'queued'].includes(first.status)) admitted++;
        const after = f.snapshot();
        const retry = await f.send(request);
        const afterRetry = f.snapshot();
        const immediate = await f.pull();
        f.reopen();
        const later = await f.pull();
        for (const reply of [first, retry]) {
          assert.equal(reply.status, 'rejected');
          assert.equal(reply.reason, 'invalid-body');
          assert.equal(reply.ack, null);
          assert.ok(!reply.replayed);
          assert.ok(!JSON.stringify(reply).includes(marker));
        }
        assert.deepEqual(after, before);
        assert.deepEqual(afterRetry, before);
        assert.deepEqual(immediate, initial);
        assert.deepEqual(later, initial);
        // A stored receipt for this ID would turn a clean edit into a tampered replay.
        const clean = await f.send(f.writer.push(safe));
        assert.equal(clean.status, 'committed');
        assert.ok(clean.ack.commit);
        assert.ok(!clean.replayed);
      });
    }
    t.diagnostic(mode + ' admitted ' + admitted + ' of ' + observed + ' observed, ' + corpus.length + ' expected');
    assert.equal(observed, corpus.length);
    assert.equal(admitted, 0);
  });
}
