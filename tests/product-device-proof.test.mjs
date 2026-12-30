import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = process.env.AIGENTRY_ROOT || fileURLToPath(new URL('../', import.meta.url));
const load = path => import(pathToFileURL(resolve(root, path)).href);
const { startServer } = await load('apps/server/main.mjs');
const { createJournaledCoordinator } = await load('modules/sync/journal.mjs');
const { __internals: { canonical, proofPayload, pullPayload } } = await load('modules/sync/replica.mjs');
const A = 'aigentry-linux';
const B = 'samsung-offline';
const sign = (id, payload) => createHmac('sha256', 'synthetic-only/' + id)
  .update(canonical(payload)).digest('hex');

function open(data) {
  const identities = [A, B].map(deviceId => ({
    deviceId, source: 'current',
    verify: (payload, proof) => proof === sign(deviceId, payload),
  }));
  return createJournaledCoordinator({ dir: join(data, 'journal'), identities });
}

function push(device, changeId, base, title, source = 'current', signer = device) {
  const delivery = { device, changeId, base, source, kind: 'task', id: 1368, body: { title } };
  delivery.proof = sign(signer, proofPayload(delivery));
  return { op: 'push', delivery };
}

function pull(device, since = 0, signer = device) {
  return { op: 'pull', query: { device, since, proof: sign(signer, pullPayload(device, since)) } };
}

// Controller lifecycle only. Every client read and write crosses the HTTP boundary.
async function serve(data, phase) {
  const options = { data, port: 0 };
  if (phase !== 'disabled') {
    const { coordinator } = open(data);
    options.sync = { coordinator };
    if (phase === 'offline') coordinator.goOffline();
    if (phase === 'replay') {
      assert.deepEqual(coordinator.pending().map(x => x.changeId), ['E2', 'E3']);
      assert.deepEqual(coordinator.reconnect().flushed.map(x => [x.changeId, x.status]),
        [['E2', 'committed'], ['E3', 'conflict']]);
    }
    if (phase === 'revoke') assert.equal(coordinator.revokeDevice(B).status, 'revoked');
  }
  const server = await startServer(options);
  process.once('disconnect', () => server.close());
  process.send(server.address());
}

function client(port) {
  return async (body, { method = 'POST', path = '/api/sync', headers = {} } = {}) => {
    const req = request({
      hostname: '127.0.0.1', port, path, method, agent: false,
      signal: AbortSignal.timeout(5000),
      headers: { Origin: 'http://127.0.0.1:' + port, 'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json', 'X-Aigentry': '1', ...headers },
    });
    const response = once(req, 'response');
    req.end(body && JSON.stringify(body));
    const [res] = await response;
    let raw = '';
    res.setEncoding('utf8');
    for await (const chunk of res) raw += chunk;
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    assert.match(res.headers['content-type'] || '', /^application\/json\b/i);
    assert.doesNotMatch(raw, /synthetic-only|"(?:proof|cursorProof|secret|identities)"\s*:/i);
    const proof = body?.query?.proof ?? body?.delivery?.proof;
    if (proof) assert.ok(!raw.includes(proof));
    return { code: res.statusCode, value: JSON.parse(raw) };
  };
}

async function run(data, phase, check) {
  const child = fork(fileURLToPath(import.meta.url), ['--fixture', data, phase], {
    // The child inherits no environment, so it gets its own private temp folder.
    execArgv: [], env: { AIGENTRY_ROOT: root, TMPDIR: mkdtempSync(join(data, 'tmp-')) }, timeout: 15000,
  });
  const exit = once(child, 'exit');
  try {
    const [address] = await Promise.race([
      once(child, 'message'),
      exit.then(() => { throw Error('server exited before listening'); }),
    ]);
    if (address.error) throw Error(address.error);
    assert.equal(address.address, '127.0.0.1');
    await check(client(address.port));
  } finally {
    if (child.connected) child.disconnect();
    const [code] = await exit;
    assert.equal(code, 0);
  }
}

function workspace(t) {
  const data = mkdtempSync(fileURLToPath(new URL('./.device-proof-', import.meta.url)));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  return data;
}

async function ok(send, body, status) {
  const { code, value } = await send(body);
  assert.equal(code, 200);
  assert.equal(value.status, status);
  return value;
}

function refused({ code, value }, expected) {
  if (expected) assert.equal(code, expected);
  assert.ok(code >= 400 && code < 500);
  assert.deepEqual(Object.keys(value), ['error']);
  assert.equal(typeof value.error, 'string');
  assert.doesNotMatch(value.error, /canonical|private-edit|aigentry-linux|samsung-offline|unlisted|\.mjs|\.device-proof-/);
}

const e1 = push(A, 'E1', 0, 'canonical');
const e2 = push(B, 'E2', 1, 'samsung offline');
const e3 = push(A, 'E3', 1, 'linux second');
const e4 = push(B, 'E4', 1, 'samsung retry');

if (process.argv[2] === '--fixture' && process.send) {
  try {
    await serve(process.argv[3], process.argv[4]);
  } catch (error) {
    process.send({ error: error.message });
  }
} else {
  test('sync is opt-in', async t => {
    await run(workspace(t), 'disabled', async send => {
      refused(await send(e1));
      refused(await send(pull(B)));
    });
  });

  test('five product operations, durable E1–E4 accounting and sticky revocation', async t => {
    const data = workspace(t);
    let cursor;
    await run(data, 'online', async send => {
      const first = await ok(send, e1, 'committed');
      assert.equal(first.ack.changeId, 'E1');
      assert.equal(first.revision, 1);
      const view = await ok(send, pull(B), 'ok');
      assert.equal(view.deviceId, B);
      assert.deepEqual(view.changes.map(x => [x.changeId, x.body]), [['E1', e1.delivery.body]]);
      cursor = view.cursor;
      assert.equal(cursor, first.ack.seq);
      assert.deepEqual((await ok(send, pull(B, cursor), 'ok')).changes, []);
    });
    await run(data, 'offline', async send => {
      for (const edit of [e2, e3]) {
        const queued = await ok(send, edit, 'queued');
        assert.equal(queued.ack, null);
        assert.equal(queued.changeId, edit.delivery.changeId);
      }
      assert.equal((await ok(send, e2, 'queued')).duplicate, true);
      assert.deepEqual((await ok(send, pull(A, cursor), 'ok')).changes, []);
    });
    await run(data, 'replay', async send => {
      assert.equal((await ok(send, e4, 'conflict')).retainedChangeId, 'E4');
      assert.equal((await ok(send, e2, 'committed')).replayed, true);
      assert.equal((await ok(send, e4, 'conflict')).replayed, true);
      assert.deepEqual((await ok(send, pull(B, cursor), 'ok')).changes.map(x => x.changeId),
        ['E2', 'E3', 'E4']);
    });
    for (const phase of ['revoke', 'restart']) {
      await run(data, phase, async send => {
        const denied = await ok(send, push(B, 'E5', 2, 'private-edit'), 'quarantined');
        assert.equal(denied.reason, 'revoked-device');
        assert.equal(denied.ack, null);
        const blocked = await ok(send, pull(B), 'quarantined');
        assert.equal(blocked.reason, 'device-quarantined');
        assert.deepEqual(blocked.changes, []);
        const view = await ok(send, pull(A), 'ok');
        assert.deepEqual(view.changes.map(x => [x.changeId, x.revision, x.body, !!x.retained]), [
          ['E2', 2, e2.delivery.body, false], ['E3', null, e3.delivery.body, true],
          ['E4', null, e4.delivery.body, true],
        ]);
      });
    }
    const snap = open(data).coordinator.snapshot();
    assert.equal(snap.entities.length, 1);
    assert.deepEqual(snap.entities[0].history.map(x => x.changeId), ['E1', 'E2']);
    assert.deepEqual(snap.entities[0].retained.map(x => x.changeId), ['E3', 'E4']);
    assert.deepEqual(snap.conflicts.map(x => x.changeId), ['E3', 'E4']);
    assert.deepEqual([snap.pendingCount, snap.heldCount], [0, 0]);
    assert.ok(snap.devices.some(x => x.deviceId === B && x.status === 'revoked' && x.quarantined));
    t.diagnostic('0/5 operations missing. E1–E4 lost 0, duplicated 0.');
  });

  test('transport guards, configured identities only and no unsigned fallback', async t => {
    const data = workspace(t);
    await run(data, 'online', async send => {
      await ok(send, e1, 'committed');
      const before = await ok(send, pull(A), 'ok');
      refused(await send(null, { method: 'GET' }), 405);
      for (const [headers, code] of [
        [{ Origin: 'http://127.0.0.1:1' }, 403], [{ Host: 'invalid.test' }, 421],
        [{ 'Sec-Fetch-Site': 'cross-site' }, 403], [{ 'X-Aigentry': '0' }, 403],
        [{ 'Content-Type': 'text/plain' }, 415],
      ]) refused(await send(e2, { headers }), code);

      const unsigned = structuredClone(e2);
      delete unsigned.delivery.proof;
      for (const body of [unsigned, { op: 'pull', query: { device: B, since: 0 } },
        { op: 'push', delivery: e2 }, { op: 'register', device: 'unlisted' }]) {
        refused(await send(body));
      }
      for (const [body, reason] of [
        [push(B, 'bad', 1, 'private-edit', 'current', A), 'bad-proof'],
        [pull(B, 0, A), 'bad-proof'],
        [push(B, 'scope', 1, 'private-edit', 'legacy'), 'source-mismatch'],
        [push('unlisted', 'new', 0, 'private-edit'), 'unknown-device'],
        [pull('unlisted'), 'unknown-device'],
      ]) {
        const result = await send(body);
        if (result.code !== 200) {
          refused(result);
          continue;
        }
        // Signed envelopes may return the coordinator's raw refusal.
        const deviceId = body.query?.device ?? body.delivery.device;
        const expected = { status: 'quarantined', reason, deviceId };
        if (body.query) expected.changes = [];
        if (!body.query || reason === 'bad-proof') expected.ack = null;
        assert.deepEqual(result.value, expected);
      }
      assert.deepEqual(await ok(send, pull(A), 'ok'), before);
      const state = await send(null, { method: 'GET', path: '/api/state' });
      assert.equal(state.code, 200);
      assert.doesNotMatch(JSON.stringify(state.value), /aigentry-linux|samsung-offline|private-edit|canonical/);
    });
    const snap = open(data).coordinator.snapshot();
    assert.deepEqual(snap.devices.map(x => x.deviceId).sort(), [A, B]);
    assert.equal(snap.pendingCount, 0);
    assert.deepEqual(snap.entities.map(x => x.changeId), ['E1']);
  });
}
