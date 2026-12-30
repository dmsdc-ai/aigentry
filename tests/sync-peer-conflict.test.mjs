import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';

const cli = realpathSync.native(join(process.cwd(), 'bin/aigentry.js'));

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'peer-conflict-')));
  const live = new Map();
  t.after(async () => {
    for (const child of live.keys()) child.kill('SIGKILL');
    await Promise.allSettled([...live.values()]);
    rmSync(root, { recursive: true, force: true });
  });

  const scope = { serverId: 'desktop', storeId: 'journal', generation: 1 };
  function endpoint(name) {
    const dir = join(root, name);
    mkdirSync(dir, { mode: 0o700 });
    const { dev, ino } = statSync(dir, { bigint: true });
    const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    return { dir, publicKey, config: { ...scope, privateKey, directoryId: dev + ':' + ino } };
  }
  const server = endpoint('server');
  server.config.devices = [];
  const clients = ['writer-a', 'writer-b'].map(deviceId => {
    const client = endpoint(deviceId);
    const identity = { deviceId, source: 'current' };
    Object.assign(client.config, identity, { serverKey: server.publicKey });
    server.config.devices.push({ ...identity, publicKey: client.publicKey });
    return client;
  });

  function launch(op, { dir, config }, initialize = false, args = ['--dir', dir]) {
    const child = spawn(process.execPath, [cli, 'peer', op, ...args], {
      cwd: root, env: { HOME: root, TMPDIR: root }, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
    let failed = false;
    child.on('error', () => { failed = true; });
    if (op !== 'retained') child.stderr.resume();
    for (const stream of child.stdio) {
      stream.on('error', error => {
        if ((op === 'retained' && stream !== child.stdio[3]) || !['EPIPE', 'ECONNRESET'].includes(error.code)) failed = true;
      });
    }
    const done = new Promise(resolve => child.once('close', code => {
      clearTimeout(timer);
      live.delete(child);
      resolve(failed ? null : code);
    }));
    live.set(child, done);
    child.stdio[3].end(config === undefined ? undefined : JSON.stringify({ ...config, initialize }));
    return { child, done };
  }

  async function retainedCommand(client, args) {
    const { child, done } = launch('retained', client, false, args);
    let out = '', err = '', configError = false;
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk; });
    child.stdio[3].on('error', () => { configError = true; });
    child.stdin.end();
    const code = await done;
    // The old dispatcher exits before reading fd 3, which can close the pipe early.
    if (code !== 2) assert.ok(!configError, 'retained configuration transport failed');
    return { code, out, err };
  }

  async function command(client, edit, initialize = false) {
    const op = edit ? 'enqueue' : 'status';
    const { child, done } = launch(op, client, initialize);
    let out = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
    child.stdin.end(edit && JSON.stringify(edit));
    assert.equal(await done, 0, op + ' failed');
    try { return JSON.parse(out); } catch { assert.fail('invalid ' + op + ' response'); }
  }

  async function session(client, { initialize = false, drop = false } = {}) {
    const once = launch('once', client);
    const serve = launch('serve', server, initialize);
    const requests = [], replies = [];
    let dropped = false, malformed = false;
    function relay(from, to, frames) {
      const lines = createInterface({ input: from.child.stdout, crlfDelay: Infinity });
      lines.on('line', line => {
        let frame;
        try { frame = JSON.parse(line); } catch { malformed = true; to.child.stdin.end(); return; }
        if (frame.type === 'commit') frames.push(frame);
        if (frame.type === 'result') frames.push(frame.response);
        if (drop && from === serve && frame.type === 'result' && frame.response.status === 'conflict') {
          dropped = true;
          to.child.stdin.end();
        } else if (!to.child.stdin.writableEnded) to.child.stdin.write(line + '\n');
      });
      lines.on('close', () => to.child.stdin.end());
    }
    relay(once, serve, requests);
    relay(serve, once, replies);
    const [code, served] = await Promise.all([once.done, serve.done]);
    assert.equal(served, 0, 'serve failed');
    assert.ok(!malformed && dropped === drop && requests.length === replies.length);
    assert.ok(drop ? Number.isInteger(code) && code > 0 && code !== 75 : code === 0, 'unexpected once exit');
    return { requests, replies };
  }
  return { clients, command, session, retainedCommand };
}

function saved(client) {
  return JSON.parse(readFileSync(join(client.dir, 'state.json'), 'utf8')).data;
}

test('two offline writers converge after losing the committed conflict reply', async t => {
  const { clients, command, session, retainedCommand } = fixture(t);
  const [a, b] = clients;
  const failures = [];
  function check(actual, expected, label) {
    if (!isDeepStrictEqual(actual, expected)) failures.push(label);
  }
  let samples = 0, missing = 0, wrong = 0;
  const legacyUsage = '  Usage: aigentry peer <enqueue|status|once|serve> --dir DIR\n';
  async function inspect(client, phase, cursor, expected) {
    const label = client.config.deviceId + ' ' + phase;
    const snapshot = saved(client);
    const { sides, doc } = snapshot;
    const retained = sides.filter(row => row.retained === true).length;
    const status = await command(client);
    check(sides, expected, label + ' persisted changes');
    check(doc.since, cursor, label + ' persisted cursor');
    if (phase !== 'before') {
      check(doc.edits.map(row => [row.delivery.changeId, row.status]), client === a
        ? [[seed.changeId, 'committed'], [first.changeId, 'committed']]
        : [[second.changeId, 'conflict']], label + ' edit receipts');
    }
    check([status.pending, status.blocked, status.since, status.changes],
      [0, false, cursor, expected.length], label + ' status');
    check(status, { pending: 0, blocked: false, since: cursor, changes: expected.length },
      label + ' exact status schema');
    check(retained, phase === 'before' ? 0 : 1, label + ' retained count');
    samples++;
    const { code, out, err } = await retainedCommand(client);
    if (code === 2 && out === '' && err === legacyUsage) {
      missing++;
      failures.push(label + ' retained command missing');
    } else {
      assert.equal(code, 0, label + ' retained failed');
      assert.ok(err === '', label + ' unexpected retained diagnostic');
      // Match the entire object, including duplicate keys that JSON.parse would discard.
      if (!/^\s*\{\s*"retainedConflicts"\s*:\s*(?:0|[1-9]\d*)\s*\}\s*$/.test(out)) {
        wrong++;
        failures.push(label + ' invalid retained response');
      } else {
        const summary = JSON.parse(out);
        if (summary.retainedConflicts !== retained) wrong++;
        check(summary, { retainedConflicts: retained }, label + ' conflicts');
      }
    }
    check(saved(client), snapshot, label + ' unchanged saved data');
    return sides;
  }

  const edit = (changeId, base) => ({ kind: 'task', id: 1, base, changeId, body: { title: changeId } });
  const seed = edit('common', 0), first = edit('offline-a', 1), second = edit('offline-b', 1);
  check(await command(a, seed, true), { status: 'pending' }, 'seed enqueue');
  const initial = await session(a, { initialize: true });
  const [base] = initial.replies[1].changes;
  const start = initial.replies[1].cursor;
  check([base.changeId, base.revision, base.body, base.seq], [seed.changeId, 1, seed.body, start], 'seed');
  await command(b, undefined, true);
  const joined = await session(b);
  check(joined.replies[0].changes, [base], 'shared revision');
  for (const client of clients) await inspect(client, 'before', start, [base]);

  for (const [client, input] of [[a, first], [b, second]]) {
    check(await command(client, input), { status: 'pending' }, input.changeId + ' queued');
  }
  const pushed = await session(a);
  const [commit, update] = pushed.replies;
  check([commit.status, commit.ack.changeId, commit.revision], ['committed', first.changeId, 2], 'A commit');
  const head = { ...base, revision: 2, changeId: first.changeId, body: first.body, seq: commit.ack.seq };
  check(update.changes, [head], 'A head');
  check(update.cursor, head.seq, 'A cursor');

  const lost = await session(b, { drop: true });
  const [conflict] = lost.replies;
  check(lost.requests.map(f => f.request.op), ['push'], 'lost push');
  check([conflict.headChangeId, conflict.retainedChangeId, conflict.ack.changeId, conflict.headRevision],
    [first.changeId, second.changeId, second.changeId, 2], 'B conflict receipt');
  check(saved(b).doc.edits.map(row => row.status), ['pending'], 'B pending after EOF');
  const retry = await session(b);
  check(retry.requests.map(f => f.request.op), ['push', 'pull'], 'retry operations');
  check(retry.requests[0].request, lost.requests[0].request, 'same delivery');
  check(retry.requests[0].challenge !== lost.requests[0].challenge, true, 'fresh challenge');
  check(retry.replies[0], { ...conflict, replayed: true }, 'same receipt');

  const end = conflict.ack.seq;
  const retained = { ...base, revision: null, retained: true, reason: 'stale-base',
    changeId: second.changeId, body: second.body, seq: end };
  check(start < head.seq && head.seq < end, true, 'ordered commits');
  const expected = [base, head, retained];
  const catchup = await session(a);
  check(catchup.requests.map(f => f.request.op), ['pull'], 'A catchup');
  for (const [pass, since, changes] of [[retry, start, [head, retained]], [catchup, head.seq, [retained]]]) {
    const pull = pass.replies.at(-1);
    check([pass.requests.at(-1).request.query.since, pull.status, pull.cursor, pull.changes],
      [since, 'ok', end, changes], 'pull from ' + since);
  }
  const left = await inspect(a, 'converged', end, expected);
  const right = await inspect(b, 'converged', end, expected);
  check(left, right, 'same durable state');
  for (const client of clients) {
    const next = await session(client);
    const [pull] = next.replies;
    check(next.requests.map(f => f.request.op), ['pull'], client.config.deviceId + ' no duplicate push');
    check([next.requests[0].request.query.since, pull.status, pull.cursor, pull.changes],
      [end, 'ok', end, []], client.config.deviceId + ' empty pull');
    await inspect(client, 'restarted', end, expected);
  }
  check(samples, 6, 'two writers across three phases');
  const unconfigured = await retainedCommand({ dir: a.dir });
  const legacy = missing === 6 && unconfigured.err === legacyUsage;
  check(unconfigured.code, legacy ? 2 : 1, 'unconfigured retained refused');
  if (!legacy) check(unconfigured.err, '  aigentry peer: operation refused\n', 'configuration refusal');
  check(unconfigured.out, '', 'unconfigured retained silent');
  const malformed = await retainedCommand(a, ['--dir', a.dir, '--extra']);
  check(malformed.code, 2, 'malformed retained refused');
  check(malformed.out, '', 'malformed retained silent');
  t.diagnostic(JSON.stringify({ samples, missing, wrong, conflictCountErrors: missing + wrong,
    semanticErrors: failures.length - missing - wrong }));
  assert.deepEqual(failures, []);
});
