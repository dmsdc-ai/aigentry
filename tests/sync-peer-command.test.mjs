import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const cli = realpathSync.native(join(process.cwd(), 'bin/aigentry.js'));
const marker = 'private-fixture-7381';
const editFor = kind => ({ kind, id: 1, base: 0, changeId: 'offline-' + kind,
  body: { title: marker } });

function directoryId(dir) {
  const { dev, ino } = statSync(dir, { bigint: true });
  return String(dev) + ':' + String(ino);
}

function keys() {
  return generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
}

// Only the selected synthetic client receives this Node preload.
const failDirectorySync = 'data:text/javascript,' + encodeURIComponent(`
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  import { join } from 'node:path';
  const { renameSync, unlinkSync, fsyncSync } = fs;
  const root = join(process.cwd(), 'client');
  const target = fs.statSync(root, { bigint: true });
  const mode = process.env.TEST_SYNC_FAULT;
  let published = false, closing = false;
  fs.renameSync = (from, to) => {
    const result = renameSync(from, to);
    if (from === join(root, '.next') && to === join(root, 'state.json')) published = true;
    return result;
  };
  fs.unlinkSync = path => {
    const result = unlinkSync(path);
    // Lease close removes this process's marker before flushing the directory.
    if (String(path).startsWith(join(root, '.writer-' + process.pid + '-'))) closing = true;
    return result;
  };
  fs.fsyncSync = fd => {
    const info = fs.fstatSync(fd, { bigint: true });
    if (info.isDirectory() && info.dev === target.dev && info.ino === target.ino &&
        (mode === 'close' ? closing : published)) {
      // Record only fault phases on a separate test pipe.
      fs.writeSync(4, closing ? 'C' : 'P');
      if (mode === 'single') published = false;
      throw Object.assign(new Error('private-fixture-7381'), { code: 'EIO' });
    }
    return fsyncSync(fd);
  };
  syncBuiltinESMExports();
`);

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'peer-command-')));
  const live = new Map();
  t.after(async () => {
    const remaining = [...live.values()];
    for (const child of live.keys()) child.kill('SIGKILL');
    await Promise.allSettled(remaining);
    rmSync(root, { recursive: true, force: true });
  });
  const local = join(root, 'client'), remote = join(root, 'server');
  for (const dir of [local, remote]) mkdirSync(dir, { mode: 0o700 });
  const phone = keys(), host = keys(), other = keys();
  const scope = { serverId: 'desktop', storeId: 'journal', generation: 1 };
  const identity = { deviceId: 'phone', source: 'current' };
  const client = { ...scope, directoryId: directoryId(local), ...identity, privateKey: phone.privateKey, serverKey: host.publicKey };
  const server = { ...scope, directoryId: directoryId(remote), privateKey: host.privateKey,
    devices: [{ ...identity, publicKey: phone.publicKey }] };
  const secrets = [phone, host, other].flatMap(pair =>
    Object.values(pair).map(pem => pem.split('\n')[1]));

  function launch(args, config, fault = null) {
    const runtime = fault ? ['--import', failDirectorySync] : [];
    const stdio = ['pipe', 'pipe', 'pipe'];
    if (config !== null) stdio.push('pipe');
    if (fault) stdio.push('pipe');
    const child = spawn(process.execPath, [...runtime, cli, 'peer', ...args], {
      cwd: root, env: { HOME: root, TMPDIR: root, ...(fault ? { TEST_SYNC_FAULT: fault } : {}) },
      stdio,
    });
    let out = '', err = '', failure = false;
    let trace = '';
    if (fault) child.stdio[4].setEncoding('ascii').on('data', chunk => { trace += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
    const done = new Promise(resolve => {
      child.on('error', () => { failure = true; });
      for (const stream of child.stdio) {
        stream.on('error', e => {
          // Early refusals can close an input pipe before its write completes.
          if (!['EPIPE', 'ECONNRESET'].includes(e.code)) failure = true;
        });
      }
      child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk; });
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        live.delete(child);
        resolve({ code, signal, out, err, failure, trace });
      });
    });
    live.set(child, done);
    if (config !== null) child.stdio[3].end(JSON.stringify(config));
    if (!fault) return { child, done };
    return { child, done: done.then(result => {
      const expected = { single: 'P', persistent: 'PC', close: 'C' };
      assert.equal(result.trace, expected[fault], args[0] + ' directory fsync faults');
      return result;
    }) };
  }

  function check({ code, signal, out, err, failure }, success) {
    assert.ok(!failure && !signal && Number.isInteger(code), 'peer failed to exit normally');
    assert.ok(!/Unknown command: peer/.test(err), 'bin/aigentry.js lacks the peer command');
    if (success === 'uncertain') {
      assert.equal(code, 75);
      assert.ok(err === 'aigentry peer: publication uncertain\n', 'unexpected uncertainty diagnostic');
    } else {
      assert.notEqual(code, 75, 'ordinary failure reported as uncertain');
      assert.equal(code === 0, success, 'unexpected peer exit status');
    }
    const sensitive = [marker, root, 'phone', 'offline-', 'desktop', 'node:', '    at '];
    assert.ok(!sensitive.some(value => err.includes(value)), 'unredacted peer error');
    assert.ok(success === true ? err === '' : err.length < 512, 'unexpected diagnostics');
    assert.ok(!['PRIVATE KEY', 'PUBLIC KEY', ...secrets].some(k => (out + err).includes(k)),
      'key in peer output');
  }

  async function command(op, input, expected, config = client) {
    const { child, done } = launch([op, '--dir', local], config);
    child.stdin.end(input && JSON.stringify(input));
    const result = await done;
    check(result, true);
    assert.ok(/^[^\r\n]+\n$/.test(result.out), 'expected one JSON line');
    let value;
    try { value = JSON.parse(result.out); } catch { assert.fail('invalid JSON response'); }
    assert.deepEqual(value, expected);
  }

  async function refuse(args, config, input) {
    const { child, done } = launch(args, config);
    // Missing fd 3 must fail even with stdin still open.
    if (input !== undefined) child.stdin.end(input);
    const result = await done;
    check(result, false);
    assert.ok(result.out === '', 'refused command wrote to stdout');
  }

  async function session(mode = 'normal', firstServer = false, fault = 'single') {
    const a = launch(['once', '--dir', local], client, mode === 'uncertain' ? fault : null);
    const b = launch(['serve', '--dir', remote],
      { ...server, ...(firstServer ? { initialize: true } : {}),
        ...(mode === 'wrong-pin' ? { privateKey: other.privateKey } : {}) });
    const requests = [], replies = [];
    let dropped = false;
    function relay(from, to, frames) {
      let buffer = '';
      from.stdout.on('data', chunk => {
        buffer += chunk;
        let lf;
        while ((lf = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, lf);
          buffer = buffer.slice(lf + 1);
          let frame;
          try { frame = JSON.parse(line); } catch { to.stdin.end(); return; }
          frames.push(frame);
          if (mode === 'drop' && from === b.child && !dropped &&
              frame?.type === 'result' && frame.response?.status === 'committed') {
            dropped = true;
            to.stdin.end();
          } else if (!to.stdin.writableEnded) {
            to.stdin.write(line + '\n');
          }
        }
      });
      from.stdout.on('end', () => to.stdin.end());
    }
    relay(a.child, b.child, requests);
    relay(b.child, a.child, replies);
    const [once, serve] = await Promise.all([a.done, b.done]);
    check(once, mode === 'uncertain' ? 'uncertain' : mode === 'normal');
    check(serve, true);
    for (const [result, frames] of [[once, requests], [serve, replies]]) {
      assert.ok(frames.length > 0 && result.out === frames.map(f => JSON.stringify(f) + '\n').join(''),
        'expected only compact LF-delimited frames');
    }
    assert.equal(dropped, mode === 'drop');
    assert.equal(requests.length, replies.length);
    assert.deepEqual(replies.map(f => f.type), requests.map(f => f.type === 'hello' ? 'challenge' : 'result'));
    return { requests, replies };
  }
  return { client, local, refuse, session,
    async uncertainEnqueue(edit, fault = 'single') {
      const { child, done } = launch(['enqueue', '--dir', local], client, fault);
      child.stdin.end(JSON.stringify(edit));
      const result = await done;
      check(result, 'uncertain');
      assert.ok(result.out === '', 'uncertain enqueue emitted output');
    },
    async failClose() {
      const { child, done } = launch(['status', '--dir', local], client, 'close');
      child.stdin.end();
      const result = await done;
      check(result, false);
      assert.ok(result.err === '  aigentry peer: operation refused\n', 'unexpected refusal diagnostic');
    },
    firstEnqueue: edit => command('enqueue', edit, { status: 'pending' }, { ...client, initialize: true }),
    initialize: () => command('status', undefined, { pending: 0, blocked: false, since: 0, changes: 0 },
      { ...client, initialize: true }),
    status: (pending, since = 0, changes = 0) =>
      command('status', undefined, { pending, blocked: false, since, changes }) };
}

for (const kind of ['task', 'note']) {
  test('peer restarts after lost ' + kind + ' ACK and consumes the edit once', async t => {
    const f = fixture(t), edit = editFor(kind);
    await f.firstEnqueue(edit);
    await f.status(1);

    const lost = await f.session('drop', true);
    assert.deepEqual(lost.requests.map(x => x.type), ['hello', 'commit']);
    assert.equal(lost.requests[1].request.op, 'push');
    const original = lost.replies[1].response;
    assert.equal(original.ack.changeId, edit.changeId);
    await f.status(1);

    const retry = await f.session();
    assert.deepEqual(retry.requests.map(x => x.type), ['hello', 'commit', 'hello', 'commit']);
    assert.deepEqual(retry.requests[1].request, lost.requests[1].request);
    assert.notEqual(retry.requests[1].challenge, lost.requests[1].challenge);
    assert.deepEqual(retry.replies[1].response, { ...original, replayed: true });
    assert.equal(retry.requests[3].request.op, 'pull');
    assert.equal(retry.requests[3].request.query.since, 0);
    const pull = retry.replies[3].response;
    assert.equal(pull.status, 'ok');
    assert.equal(pull.changes.length, 1);
    const [side] = pull.changes;
    for (const field of ['kind', 'id', 'changeId', 'body']) assert.deepEqual(side[field], edit[field]);
    assert.equal(side.seq, original.ack.seq);
    assert.ok(pull.cursor >= side.seq && side.seq > 0);
    await f.status(0, pull.cursor, 1);

    const next = await f.session();
    assert.deepEqual(next.requests.map(x => x.type), ['hello', 'commit']);
    assert.equal(next.requests[1].request.op, 'pull');
    assert.equal(next.requests[1].request.query.since, pull.cursor);
    assert.deepEqual(next.replies[1].response.changes, []);
    await f.status(0, pull.cursor, 1);
  });
}

test('peer sends only hello when the server signs with an unpinned key', async t => {
  const f = fixture(t);
  await f.firstEnqueue(editFor('note'));
  const { requests } = await f.session('wrong-pin', true);
  assert.deepEqual(requests.map(x => x.type), ['hello']);
  assert.ok(!Object.hasOwn(requests[0], 'request'));
  assert.ok(!/offline-note|private-fixture|"body"|"delivery"/.test(JSON.stringify(requests)));
  await f.status(1);
});

test('peer refuses invalid arguments, missing fd 3 and private malformed input', async t => {
  const { local, client, refuse, status, initialize } = fixture(t);
  await initialize();
  const args = ['status', '--dir', local];
  await refuse([...args, '--' + marker], client, '');
  await refuse([marker, '--dir', local], client, '');
  await refuse(['status'], client, '');
  await refuse(['enqueue', '--dir', local], null);
  await refuse(args, { ...client, extra: marker }, '');
  await refuse(args, { ...client, privateKey: marker }, '');
  await refuse(['enqueue', '--dir', local], client, '{"body":"' + marker);
  await status(0);
});

test('post-rename sync failure reports uncertainty and reopens with the original change ID', async t => {
  const f = fixture(t), edit = editFor('note');
  await f.initialize();
  await f.uncertainEnqueue(edit);
  await f.status(1);
  const lost = await f.session('uncertain', true);
  assert.deepEqual(lost.requests.map(frame => frame.type), ['hello', 'commit']);
  assert.equal(lost.requests[1].request.delivery.changeId, edit.changeId);
  const { ack, status } = lost.replies[1].response;
  assert.equal(status, 'committed');
  assert.equal(ack.changeId, edit.changeId);
  await f.status(0);
  const recovered = await f.session();
  assert.deepEqual(recovered.requests.map(frame => frame.type), ['hello', 'commit']);
  assert.equal(recovered.requests[1].request.op, 'pull');
  const { changes, cursor } = recovered.replies[1].response;
  assert.deepEqual(changes.map(row => row.changeId), [edit.changeId]);
  await f.status(0, cursor, 1);
});

test('enqueue remains uncertain when directory sync also fails on close', async t => {
  const f = fixture(t), edit = editFor('note');
  await f.initialize();
  await f.uncertainEnqueue(edit, 'persistent');
  await f.status(1);
  const { requests, replies } = await f.session('normal', true);
  assert.deepEqual(requests.map(frame => frame.type), ['hello', 'commit', 'hello', 'commit']);
  assert.equal(requests[1].request.delivery.changeId, edit.changeId);
  assert.equal(replies[1].response.status, 'committed');
  assert.equal(replies[1].response.ack.changeId, edit.changeId);
  const { changes, cursor } = replies[3].response;
  assert.deepEqual(changes.map(row => row.changeId), [edit.changeId]);
  await f.status(0, cursor, 1);
});

test('once remains uncertain when directory sync also fails on close', async t => {
  const f = fixture(t), edit = editFor('note');
  await f.firstEnqueue(edit);
  await f.status(1);
  const lost = await f.session('uncertain', true, 'persistent');
  assert.deepEqual(lost.requests.map(frame => frame.type), ['hello', 'commit']);
  assert.equal(lost.requests[1].request.delivery.changeId, edit.changeId);
  const { ack, status } = lost.replies[1].response;
  assert.equal(status, 'committed');
  assert.equal(ack.changeId, edit.changeId);
  await f.status(0);
  const recovered = await f.session();
  assert.deepEqual(recovered.requests.map(frame => frame.type), ['hello', 'commit']);
  assert.equal(recovered.requests[1].request.op, 'pull');
  const { changes, cursor } = recovered.replies[1].response;
  assert.deepEqual(changes.map(row => row.changeId), [edit.changeId]);
  await f.status(0, cursor, 1);
});

test('directory sync failure only on close remains an ordinary failure', async t => {
  const f = fixture(t);
  await f.initialize();
  await f.failClose();
  await f.status(0);
});
