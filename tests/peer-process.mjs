// Synthetic parents connected over stdin and stdout by a trusted full-duplex relay.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openJournal } from '../modules/sync/journal.mjs';

const [role, scratch] = process.argv.slice(2);
const client = role === 'client';
const source = fileURLToPath(new URL('../', import.meta.url));
const scope = { serverId: 'linux', storeId: 'journal', generation: 1 };
const identity = { deviceId: 'mac', source: 'current' };
const edits = ['task', 'note'].map((kind, i) => ({
  kind, id: i + 1, base: 0, changeId: 'offline-' + kind, body: { title: 'synthetic ' + kind },
}));
const phases = [
  ['stranger', ['hello']], ['pin', ['hello']], ['drop', ['push']],
  ['retry', ['push', 'push', 'pull']], ['stable', ['pull']], ['revoke', ['hello']],
  ['quarantine', ['pull']],
];
const deniedAtHello = phase => phase === 'stranger' || phase === 'revoke';
const limit = 256 * 1024;
let sent = 0, root, active;
function directoryId(dir) {
  const { dev, ino } = statSync(dir, { bigint: true });
  return String(dev) + ':' + String(ino);
}

let stage = 'setup', lastExit;
function fail(error) {
  const code = active ? active.exitCode : lastExit;
  active?.kill('SIGKILL');
  try {
    // Only a local frame number crosses the pipe. Never stringify the exception.
    const stack = error instanceof Error ? error.stack : new Error().stack;
    const frames = stack.split('\n').filter(row => row.startsWith('    at ') && row.includes(import.meta.url + ':'));
    // For a shared read assertion, identify the specific protocol step.
    const frame = frames.find(row => !/at (?:async )?(?:read|lines|fail) \(/.test(row)) ?? frames[0];
    const line = Number(frame?.split(import.meta.url + ':')[1].match(/^(\d{1,4}):/)?.[1]) || 0;
    const exit = Number.isInteger(code) && code >= 0 && code <= 255 ? code : '-';
    writeSync(2, 'FAIL ' + stage + ' ' + line + ' ' + exit + '\n');
  } catch {}
  process.exit(1);
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, fail);
for (const stream of [process.stdin, process.stdout, process.stderr]) stream.on('error', fail);
const deadline = setTimeout(fail, 80000);

async function* lines(stream) {
  let total = 0, line = '';
  for await (const chunk of stream) {
    total += chunk.length;
    assert(total <= limit);
    for (const byte of chunk) {
      if (byte === 10) {
        const value = JSON.parse(line);
        assert.equal(JSON.stringify(value), line);
        line = '';
        yield value;
      } else {
        assert(byte >= 32 && byte <= 126 && line.length < 16384);
        line += String.fromCharCode(byte);
      }
    }
  }
  assert.equal(line, '');
}
const wire = lines(process.stdin);
async function read(input, type) {
  const { done, value } = await input.next();
  assert(!done);
  if (type) assert.equal(value.type, type);
  return value;
}
async function send(value, output = process.stdout) {
  const line = JSON.stringify(value) + '\n';
  assert(line.length <= 16385 && !line.includes('PRIVATE KEY'));
  if (output === process.stdout) {
    sent += Buffer.byteLength(line);
    assert(sent <= limit);
  }
  await new Promise((resolve, reject) =>
    output.write(line, error => error ? reject(error) : resolve()));
}

const pem = key => key.export({ type: 'spki', format: 'pem' });
function credentials() {
  const pair = generateKeyPairSync('ed25519');
  return { publicKey: pem(pair.publicKey),
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}

function launch(op, config, dir = root) {
  assert(!active);
  lastExit = undefined;
  const child = active = spawn(process.execPath,
    [join(source, 'bin/aigentry.js'), 'peer', op, '--dir', dir],
    { cwd: source, env: {}, shell: false, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
  child.on('error', fail);
  for (const stream of child.stdio) stream.on('error', fail);
  let errors = 0;
  const diagnostics = [];
  child.stderr.on('data', chunk => {
    errors += chunk.length;
    if (errors > 4096) fail();
    diagnostics.push(chunk);
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  child.stdio[3].end(JSON.stringify(config));
  const out = lines(child.stdout);
  return {
    out, input: child.stdin,
    async finish(success) {
      if (!child.stdin.writableEnded) child.stdin.end();
      assert((await out.next()).done);
      const code = await closed;
      lastExit = code;
      active = undefined;
      assert(Number.isInteger(code));
      assert.equal(code, success ? 0 : 1);
      assert.equal(Buffer.concat(diagnostics).toString(), success ? '' : '  aigentry peer: operation refused\n');
    },
  };
}

async function local(config, edit, dir = root) {
  const child = launch(edit ? 'enqueue' : 'status', config, dir);
  child.input.end(edit && JSON.stringify(edit));
  const result = await read(child.out);
  await child.finish(true);
  return result;
}

async function runClient(config, work) {
  stage = 'queue';
  const pending = { pending: 2, blocked: false, since: 0, changes: 0 };
  for (const [index, edit] of edits.entries()) {
    const settings = index === 0 ? { ...config, initialize: true } : config;
    assert.deepEqual(await local(settings, edit), { status: 'pending' });
  }
  assert.deepEqual(await local(config), pending);
  const receipts = [];
  let since = 0, unacknowledged;
  const saved = () => JSON.parse(readFileSync(join(root, 'state.json'), 'utf8')).data;
  for (const [phase, ops] of phases) {
    stage = phase === 'quarantine' ? 'revoke' : phase; // Relay diagnostic allowlist.
    lastExit = undefined;
    const probe = phase === 'stranger' || phase === 'pin' || phase === 'quarantine';
    if (phase === 'revoke') {
      const edit = { ...edits[0], id: 3, changeId: 'pending-after-sync' };
      assert.deepEqual(await local(config, edit), { status: 'pending' });
      unacknowledged = saved();
      assert.deepEqual(unacknowledged.doc.edits.at(-1), {
        delivery: { device: identity.deviceId, source: identity.source, ...edit }, status: 'pending',
      });
    }
    const settings = { ...config };
    if (phase === 'stranger') settings.privateKey = credentials().privateKey;
    if (phase === 'pin') settings.serverKey = credentials().publicKey;
    await send(phase);
    assert.equal(await read(wire), 'ready');
    const dir = probe ? mkdtempSync(join(work, 'probe-')) : root;
    if (probe) Object.assign(settings, { directoryId: directoryId(dir), initialize: true });
    const child = launch('once', settings, dir);
    for (const op of ops) {
      await send(await read(child.out, 'hello'));
      const challenge = await read(wire);
      if (deniedAtHello(phase)) {
        assert.equal(challenge, 'denied');
        break;
      }
      assert.equal(challenge.type, 'challenge');
      await send(challenge, child.input);
      if (op === 'hello') break;
      const commit = await read(child.out, 'commit');
      assert.equal(commit.request.op, op);
      if (op === 'pull') assert.equal(commit.request.query.since, phase === 'quarantine' ? 0 : since);
      await send(commit);
      const reply = await read(wire);
      if (phase === 'drop') {
        assert.equal(reply, 'dropped');
        break;
      }
      assert.equal(reply.type, 'result');
      if (op === 'push') receipts.push(reply.response.ack);
      if (op === 'pull' && phase === 'retry') {
        since = reply.response.cursor;
        assert(Number.isSafeInteger(since) && since > 0);
      }
      await send(reply, child.input);
    }
    await child.finish(phase === 'retry' || phase === 'stable');
    assert.equal(await read(wire), 'closed');
    if (phase === 'quarantine') {
      // A separate empty replica can request the entire history.
      delete settings.initialize;
      assert.deepEqual(await local(settings, undefined, dir),
        { pending: 0, blocked: true, since: 0, changes: 0 });
    }
    assert.deepEqual(await local(config), since
      ? { pending: unacknowledged ? 1 : 0, blocked: false, since, changes: 2 } : pending);
    if (unacknowledged) assert.deepEqual(saved(), unacknowledged);
    else {
      assert.deepEqual(saved().doc.edits, edits.map((edit, index) => ({
        delivery: { device: identity.deviceId, source: identity.source, ...edit },
        ...(since ? { status: 'committed', ack: receipts[index] } : { status: 'pending' }),
      })));
    }
  }
  stage = 'verify';
  await send('verified');
  assert.equal(await read(wire), 'verified');
}

const journal = () => openJournal(join(root, 'device-sync'));
const key = edit => 'current/' + edit.kind + '/n:' + edit.id;

function verifyStore(acks) {
  const store = journal();
  const doc = store.read();
  assert.equal(Object.keys(doc.entities).length, acks.length);
  assert.equal(Object.keys(doc.changes).length, acks.length);
  for (const [i, ack] of acks.entries()) {
    const edit = edits[i];
    const entity = doc.entities[key(edit)];
    assert(store.receipt(ack.commit));
    assert.equal(store.tokenForSeq(ack.seq), ack.commit);
    assert.deepEqual(entity.history, [{ revision: 1, changeId: edit.changeId, seq: ack.seq }]);
    assert.deepEqual(entity.retained, []);
    assert.deepEqual(entity.head.body, edit.body);
    assert.equal(entity.head.changeId, edit.changeId);
    assert.equal(entity.head.deviceId, identity.deviceId);
    assert.equal(doc.changes['c:' + edit.changeId].result.status, 'committed');
  }
  return store.store.snapshot().history;
}

async function persistRevocation(settings, history) {
  const before = journal().read();
  const device = before.devices['d:mac'];
  assert.equal(device.status, 'approved');
  assert.equal(device.quarantined, false);
  // Complete both administrative writes before measuring the denied exchange.
  await launch('serve', settings).finish(true);
  const expected = structuredClone(before);
  expected.seq += 2;
  Object.assign(expected.devices['d:mac'], {
    status: 'revoked', quarantined: true, revokeRequestedAt: before.seq + 1, revokedAt: expected.seq,
  });
  expected.quarantine.push({
    seq: before.seq + 1, deviceId: identity.deviceId, changeId: null, reason: 'revoked',
    payloadDigest: null, deviceStateChanged: true, durable: true,
  });
  const store = journal();
  assert.deepEqual(store.read(), expected);
  const after = store.store.snapshot().history;
  assert.equal(after.length, history.length + 2);
  assert.deepEqual(after.slice(0, history.length), history);
  return { doc: expected, history: after };
}

async function runServer(config) {
  const acks = [];
  let original, first, history, cursor, revoked;
  for (const [phase, ops] of phases) {
    stage = phase === 'quarantine' ? 'revoke' : phase; // Relay diagnostic allowlist.
    lastExit = undefined;
    assert.equal(await read(wire), phase);
    // The quarantine probe reopens with the original pin and no revocation flag.
    // This permits authentication while the durable journal still denies data.
    let settings = config;
    if (phase === 'stranger') settings = { ...config, initialize: true };
    if (phase === 'revoke') {
      settings = { ...config, devices: [{ ...config.devices[0], revoked: true }] };
      revoked = await persistRevocation(settings, history);
    }
    const child = launch('serve', settings);
    await send('ready');
    for (const [i, op] of ops.entries()) {
      const hello = await read(wire, 'hello');
      assert.equal(hello.deviceId, identity.deviceId);
      if (phase === 'revoke') {
        const { signature, clientNonce, issuedAt } = hello;
        const header = { version: 'sync.peer.ed25519.v1', ...scope, deviceId: identity.deviceId,
          clientNonce, issuedAt, type: 'hello' };
        assert.deepEqual(hello, { ...header, signature });
        assert.match(clientNonce, /^[a-f0-9]{64}$/);
        const age = Date.now() - issuedAt;
        assert(Number.isSafeInteger(issuedAt) && age >= 0 && age < 30000);
        assert(verify(null, Buffer.from(JSON.stringify(header)), config.devices[0].publicKey,
          Buffer.from(signature, 'base64')));
      }
      await send(hello, child.input);
      if (deniedAtHello(phase)) {
        await child.finish(false); // No challenge may escape.
        await send('denied');
        break;
      }
      await send(await read(child.out, 'challenge'));
      if (op === 'hello') break;
      const frame = await read(wire, 'commit');
      assert.equal(frame.request.op, op);
      await send(frame, child.input);
      const result = await read(child.out, 'result');
      const response = result.response;
      if (op === 'push') {
        const { proof, ...delivery } = frame.request.delivery;
        assert.equal(typeof proof, 'string');
        assert.deepEqual(delivery, { device: identity.deviceId, source: identity.source, ...edits[i] });
        assert.equal(response.status, 'committed');
        assert.equal(response.ack.changeId, edits[i].changeId);
        if (phase === 'retry' && i === 0) {
          assert.deepEqual(frame.request, first.request);
          assert.notEqual(frame.challenge, first.challenge);
          assert.deepEqual(response, { ...original, replayed: true });
          assert.deepEqual(verifyStore(acks), history);
        } else {
          assert(!response.replayed);
          acks.push(response.ack);
        }
        if (phase === 'drop') {
          first = frame;
          original = response;
          await send('dropped'); // Never deliver the first receipt to once.
          break;
        }
      } else if (phase === 'quarantine') {
        assert.equal(frame.request.query.since, 0);
        assert.deepEqual(response, {
          status: 'quarantined', reason: 'device-quarantined', deviceId: identity.deviceId, changes: [],
        });
      } else {
        assert.equal(response.status, 'ok');
        if (phase === 'retry') {
          cursor = response.cursor;
          assert.equal(cursor, acks[1].seq);
          assert.deepEqual(response.changes, edits.map(({ base, ...edit }, index) => ({
            ...edit, key: key(edit), source: identity.source, revision: 1, seq: acks[index].seq,
          })));
        } else {
          assert.equal(response.cursor, cursor);
          assert.deepEqual(response.changes, []);
        }
      }
      await send(result);
    }
    if (!deniedAtHello(phase)) await child.finish(true);
    const after = verifyStore(acks);
    if (revoked) {
      assert.deepEqual(journal().read(), revoked.doc);
      assert.deepEqual(after, revoked.history);
    } else if (history) {
      const added = Number(phase === 'drop' || phase === 'retry');
      assert.equal(after.length, history.length + added);
      assert.deepEqual(after.slice(0, history.length), history);
    }
    history = after;
    await send('closed');
  }
  stage = 'verify';
  assert.equal(await read(wire), 'verified');
  await send('verified');
}

async function main() {
  assert(process.argv.length === 4 && (client || role === 'server'));
  assert(!process.stdin.isTTY && !process.stdout.isTTY);
  assert(process.getuid() !== 0 && process.getuid() === process.geteuid());
  assert.equal(realpathSync.native(scratch), scratch);
  const stat = lstatSync(scratch);
  assert(stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o700);
  process.umask(0o077);
  const work = mkdtempSync(join(scratch, 'peer-' + role + '-'));
  try {
    root = mkdtempSync(join(work, 'store-'));
    const own = credentials();
    await send(own.publicKey);
    const remote = await read(wire);
    assert.equal(typeof remote, 'string');
    assert(remote.startsWith('-----BEGIN PUBLIC KEY-----\n') && remote !== own.publicKey);
    const pin = createPublicKey(remote);
    assert.equal(pin.asymmetricKeyType, 'ed25519');
    assert.equal(pem(pin), remote);
    const config = { ...scope, directoryId: directoryId(root), privateKey: own.privateKey };
    if (client) await runClient({ ...config, ...identity, serverKey: remote }, work);
    else await runServer({ ...config, devices: [{ ...identity, publicKey: remote }] });
  } finally {
    if (!active) rmSync(work, { recursive: true, force: true });
  }
  process.stdin.destroy();
  console.error(client
    ? 'PASS synthetic retry, replay, pull, unauthorized and revoked peer'
    : 'PASS durable receipt and unchanged replay history');
  clearTimeout(deadline);
}
main().catch(fail);
