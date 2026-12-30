/**
 * Local product server surface (node --test tests/web-api.test.mjs).
 *
 * Offline and synthetic by construction. Every case starts a real server from
 * apps/server/main.mjs on 127.0.0.1 with port 0, against a data root created
 * with mkdtemp and removed afterwards, and drives it over real HTTP with
 * node:http so that the Host and Origin headers can be set exactly. No network
 * destination other than the loopback port this process just opened is ever
 * contacted, no real queue, spool, project or credential is touched, no
 * third-party dependency is used, and no session, host or device is simulated.
 * The last cases, on whole numbers beyond the exact range, call the store API
 * directly instead: they start no server and never skip.
 *
 * Placement: <package>/tests/web-api.test.mjs, next to <package>/apps/server and
 * <package>/modules/tasks/store.mjs. Preconditions outside this file
 * (modules/tasks/store.mjs, apps/web/*, apps/server/sessions.mjs) are detected
 * and reported as skips or as the documented closed behaviour - never silently
 * counted as passes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const MAIN_FILE = join(ROOT, 'apps', 'server', 'main.mjs');
const STORE_FILE = join(ROOT, 'modules', 'tasks', 'store.mjs');
const API_FILE = join(ROOT, 'apps', 'server', 'store-api.mjs');
const EARLIER_STORE_FILE = join(ROOT, 'runtime', 'compat', 'fixtures', 'work', 'modules', 'tasks', 'store.mjs');
const SESSIONS_FILE = join(ROOT, 'apps', 'server', 'sessions.mjs');
const BRIDGE_FILE = join(ROOT, 'apps', 'server', 'session-bridge.mjs');
const WEB_DIR = join(ROOT, 'apps', 'web');

const exists = (path) => fs.existsSync(path);

let startServer = null;
let openStore = null;
let loadFailure = null;
if (exists(MAIN_FILE) && exists(STORE_FILE)) {
  try {
    ({ startServer } = await import(pathToFileURL(MAIN_FILE).href));
    ({ openStore } = await import(pathToFileURL(STORE_FILE).href));
  } catch (error) {
    loadFailure = error;
  }
}

const skip = !exists(MAIN_FILE) ? `apps/server/main.mjs is not at ${MAIN_FILE}`
  : !exists(STORE_FILE) ? 'modules/tasks/store.mjs is absent (the API has no single writer without it)'
    : loadFailure ? `apps/server/main.mjs failed to load: ${loadFailure.message}`
      : false;

/** The session provider is optional; its absence is a tested state. */
const sessionsInstalled = exists(SESSIONS_FILE);

/** One HTTP exchange with full control over every header, no keep-alive. */
function request(port, path, options = {}) {
  const { method = 'GET', headers = {}, body } = options;
  return new Promise((done, fail) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method, headers, agent: false, timeout: 15_000 },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          done({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', fail);
    req.end(body);
  });
}

/** A POST that satisfies every gate unless a case deliberately breaks one. */
function post(port, path, payload, options = {}) {
  const { origin = `http://127.0.0.1:${port}`, aigentry = '1', contentType = 'application/json', host } = options;
  const headers = { 'Content-Type': contentType };
  if (origin !== null) headers.Origin = origin;
  if (aigentry !== null) headers['X-Aigentry'] = aigentry;
  if (host !== undefined) headers.Host = host;
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return request(port, path, { method: 'POST', headers, body });
}

/**
 * A POST whose body is streamed in chunks with no Content-Length, so the byte cap
 * has to be enforced while reading instead of from the header. The promise only
 * settles on a complete response, so a write that fails with EPIPE because the
 * server tore the socket down is a failed case, not a passing one.
 */
function postChunked(port, path, parts) {
  return new Promise((done, fail) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path,
      method: 'POST',
      agent: false,
      timeout: 15_000,
      headers: {
        'Content-Type': 'application/json',
        Origin: `http://127.0.0.1:${port}`,
        'X-Aigentry': '1',
        'Transfer-Encoding': 'chunked',
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        done({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', fail);
    (async () => {
      for (const part of parts) {
        await new Promise((written, broke) => req.write(part, (error) => (error ? broke(error) : written())));
      }
      req.end();
    })().catch(fail);
  });
}

/** Close a server without waiting on a lingering socket. */
async function stop(server) {
  server.closeAllConnections?.();
  await new Promise((done) => server.close(() => done()));
}

/** Fresh private data root + running server, torn down unconditionally. */
async function withServer(body) {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(fs.realpathSync.native(os.tmpdir()), 'web-api-')));
  const data = join(root, 'data');
  let server = null;
  try {
    server = await startServer({ data, port: 0 });
    const restart = async () => {
      await stop(server);
      server = await startServer({ data, port: 0 });
      return server.address().port;
    };
    return await body({ server, port: server.address().port, data, root, restart });
  } finally {
    if (server) await stop(server);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const task = (overrides = {}) => ({
  title: 'Wire the product server', project: 'aigentry', status: 'todo', priority: 'high', note: '', ...overrides,
});

const change = (overrides = {}) => ({
  changeId: randomUUID(), source: 'current', kind: 'task', id: '1366', base: 0, body: task(), ...overrides,
});

test('binds loopback only and serves the exact state contract on an empty store', { skip }, () =>
  withServer(async ({ server, port, data }) => {
    assert.equal(server.address().address, '127.0.0.1');
    assert.ok(port > 0, 'port 0 must resolve to a real port');

    const state = await request(port, '/api/state');
    assert.equal(state.status, 200);
    assert.match(state.headers['content-type'], /^application\/json/);
    assert.equal(state.headers['access-control-allow-origin'], undefined, 'no CORS header may ever be sent');
    assert.equal(state.headers['x-content-type-options'], 'nosniff');
    assert.match(state.headers['content-security-policy'], /default-src 'self'/);

    assert.deepEqual(Object.keys(state.json).sort(), [
      'capabilities', 'conflicts', 'devices', 'hosts', 'records', 'schemaVersion', 'slots', 'sessions', 'storeId',
    ].sort());
    assert.equal(state.json.schemaVersion, 1);
    assert.equal(state.json.slots, 0);
    assert.deepEqual(state.json.records, []);
    assert.deepEqual(state.json.conflicts, []);
    assert.equal(typeof state.json.storeId, 'string');
    assert.ok(state.json.storeId.length > 0);
    assert.equal(typeof state.json.capabilities.sessions, 'boolean');

    // The data root holds the single store directory and nothing else.
    assert.deepEqual(fs.readdirSync(data), ['store']);
    assert.equal(fs.lstatSync(data).mode & 0o7777, 0o700);
    assert.equal(fs.lstatSync(join(data, 'store')).mode & 0o7777, 0o700);
  }));

test('a change is committed, reported and idempotent on replay', { skip }, () =>
  withServer(async ({ port }) => {
    const payload = change({ body: task({ note: 'first', owner: 'unknown-field-kept' }) });
    const created = await post(port, '/api/change', payload);
    assert.equal(created.status, 200);
    assert.deepEqual(Object.keys(created.json).sort(), ['conflict', 'receipt']);
    assert.equal(created.json.conflict, false);
    assert.equal(created.json.receipt.status, 'applied');
    assert.equal(created.json.receipt.revision, 1);
    assert.equal(created.json.receipt.durable, true);
    assert.equal(created.json.receipt.duplicate, false);

    const replay = await post(port, '/api/change', payload);
    assert.equal(replay.status, 200);
    assert.equal(replay.json.receipt.duplicate, true);
    assert.equal(replay.json.receipt.slot, created.json.receipt.slot);

    const state = await request(port, '/api/state');
    assert.equal(state.json.slots, 1, 'a replay must not append a second slot');
    assert.equal(state.json.records.length, 1);
    assert.deepEqual(Object.keys(state.json.records[0]).sort(), ['body', 'id', 'kind', 'revision', 'source']);
    assert.deepEqual(state.json.records[0], {
      source: 'current', kind: 'task', id: '1366', revision: 1,
      body: { title: 'Wire the product server', project: 'aigentry', status: 'todo', priority: 'high', note: 'first', owner: 'unknown-field-kept' },
    });

    // A changeId replayed with different content is the caller's conflict.
    const mismatch = await post(port, '/api/change', { ...payload, body: task({ note: 'second' }) });
    assert.equal(mismatch.status, 409);
    assert.equal(typeof mismatch.json.error, 'string');
  }));

test('a stale base is retained as a conflict copy, never a lost write', { skip }, () =>
  withServer(async ({ port }) => {
    await post(port, '/api/change', change({ id: '1366', body: task({ note: 'committed' }) }));
    const stale = await post(port, '/api/change', change({ id: '1366', base: 0, body: task({ note: 'rejected' }) }));
    assert.equal(stale.status, 200);
    assert.equal(stale.json.conflict, true);
    assert.equal(stale.json.receipt.status, 'conflict');

    const state = await request(port, '/api/state');
    assert.equal(state.json.records[0].body.note, 'committed', 'the committed record must survive untouched');
    assert.equal(state.json.conflicts.length, 1);
    assert.deepEqual(Object.keys(state.json.conflicts[0]).sort(),
      ['base', 'body', 'changeId', 'head', 'id', 'kind', 'slot', 'source'].sort());
    assert.equal(state.json.conflicts[0].slot, 2);
    assert.equal(state.json.conflicts[0].base, 0);
    assert.equal(state.json.conflicts[0].head, 1);
    assert.equal(state.json.conflicts[0].body.note, 'rejected', 'the rejected attempt must survive too');
  }));

test('a resolution closes the conflict, keeps its audit copy and survives a restart', { skip }, () =>
  withServer(async ({ port, data, restart }) => {
    await post(port, '/api/change', change({ body: task({ note: 'committed' }) }));
    const stale = await post(port, '/api/change', change({ base: 0, body: task({ note: 'rejected' }) }));
    const slot = stale.json.receipt.slot;

    const resolution = {
      changeId: randomUUID(), source: 'current', kind: 'task', id: '1366', base: 1,
      body: task({ note: 'merged', status: 'doing' }), slot,
    };
    const resolved = await post(port, '/api/resolve', resolution);
    assert.equal(resolved.status, 200);
    assert.deepEqual(Object.keys(resolved.json).sort(), ['conflict', 'receipt']);
    assert.equal(resolved.json.conflict, false);
    assert.equal(resolved.json.receipt.revision, 2);

    // Idempotent: the identical resolution replays to the same committed slot.
    const again = await post(port, '/api/resolve', resolution);
    assert.equal(again.status, 200);
    assert.equal(again.json.receipt.duplicate, true);
    assert.equal(again.json.receipt.slot, resolved.json.receipt.slot);

    // A different resolution of a closed conflict is refused.
    const second = await post(port, '/api/resolve', { ...resolution, changeId: randomUUID(), base: 2 });
    assert.equal(second.status, 409);

    const after = await request(port, '/api/state');
    assert.deepEqual(after.json.conflicts, []);
    assert.equal(after.json.records[0].revision, 2);
    assert.equal(after.json.records[0].body.note, 'merged');

    // Durable across a restart: the same root, a new process-level server.
    const port2 = await restart();
    const restarted = await request(port2, '/api/state');
    assert.deepEqual(restarted.json.conflicts, [], 'a resolution must not reopen after a restart');
    assert.equal(restarted.json.records[0].revision, 2);
    assert.equal(restarted.json.records[0].body.note, 'merged');
    assert.equal(restarted.json.storeId, after.json.storeId, 'storeId must be stable for one data root');

    // The conflict copy itself is still on disk, as audit, in the store history.
    const history = openStore(join(data, 'store')).snapshot().history;
    const audit = history.find((entry) => entry.slot === slot);
    assert.equal(audit.status, 'conflict');
    assert.equal(audit.id, '1366');
  }));

test('resolve refuses a slot that is not an open conflict of that very record', { skip }, () =>
  withServer(async ({ port }) => {
    await post(port, '/api/change', change({ id: '1366' }));
    await post(port, '/api/change', change({ id: '1367' }));
    const stale = await post(port, '/api/change', change({ id: '1366', base: 0, body: task({ note: 'rejected' }) }));
    const slot = stale.json.receipt.slot;
    const base = { changeId: randomUUID(), source: 'current', kind: 'task', id: '1366', base: 1, body: task() };

    const unknownSlot = await post(port, '/api/resolve', { ...base, slot: 99 });
    assert.equal(unknownSlot.status, 409);
    const appliedSlot = await post(port, '/api/resolve', { ...base, slot: 1 });
    assert.equal(appliedSlot.status, 409);
    const otherRecord = await post(port, '/api/resolve', { ...base, id: '1367', slot });
    assert.equal(otherRecord.status, 409);
    const noSlot = await post(port, '/api/resolve', base);
    assert.equal(noSlot.status, 400);
    assert.equal(typeof noSlot.json.error, 'string');
  }));

test('input validation refuses every malformed change with a JSON error', { skip }, () =>
  withServer(async ({ port }) => {
    // Raw text: these digits would be rounded in a JavaScript literal.
    const sized = (digits) => JSON.stringify(change({ body: task({ size: 0 }) })).replace('"size":0', `"size":${digits}`);
    const cases = [
      ['unknown status', change({ body: task({ status: 'blocked' }) })],
      ['unknown priority', change({ body: task({ priority: 'urgent' }) })],
      ['empty title', change({ body: task({ title: '   ' }) })],
      ['missing note', change({ body: { title: 't', project: 'p', status: 'todo', priority: 'low' } })],
      ['control character', change({ body: task({ title: 'a\u0000b' }) })],
      ['uppercase slug id', change({ id: 'Task-1366' })],
      ['path-like id', change({ id: '../escape' })],
      ['negative base', change({ base: -1 })],
      ['unknown source', change({ source: 'archive' })],
      ['unknown kind', change({ kind: 'epic' })],
      ['unknown top-level field', { ...change(), extra: 1 }],
      ['prototype pollution', change({ body: JSON.parse('{"title":"t","project":"p","status":"todo","priority":"low","note":"","__proto__":{"x":1}}') })],
      ['reserved resolve prefix', change({ changeId: 'r1.deadbeef' })],
      ['note without tags', change({ kind: 'note', body: { title: 't', project: 'p', body: 'b' } })],
      ['note taskId shape', change({ kind: 'note', body: { title: 't', project: 'p', body: 'b', tags: 'x', taskId: 'Not An Id' } })],
      ['whole number beyond the exact range', sized('9007199254740993')],
      ['nested negative number beyond the exact range', sized('[{"deep":-9007199254740993}]')],
    ];
    for (const [name, payload] of cases) {
      const response = await post(port, '/api/change', payload);
      assert.equal(response.status, 400, `${name} must be refused: ${response.text}`);
      assert.equal(typeof response.json.error, 'string', `${name} must answer { error }`);
    }
    const state = await request(port, '/api/state');
    assert.equal(state.json.slots, 0, 'a refused change must never reach the store');
  }));

test('accepts each supported id shape, per source, without renumbering', { skip }, () =>
  withServer(async ({ port }) => {
    const ids = [['1366', 'current'], ['#642.2', 'current'], [642.2, 'legacy'], ['syc-05-poc', 'current'], ['115b', 'current']];
    for (const [id, source] of ids) {
      const response = await post(port, '/api/change', change({ id, source }));
      assert.equal(response.status, 200, `${id} must be accepted: ${response.text}`);
      assert.equal(response.json.conflict, false);
    }
    const state = await request(port, '/api/state');
    // Store order: current before legacy, queue numbers before slug ids, each
    // group in its own total order. Nothing is renumbered or merged.
    assert.deepEqual(state.json.records.map((record) => [record.source, record.id]), [
      ['current', '642.2'],
      ['current', '1366'],
      ['current', '115b'],
      ['current', 'syc-05-poc'],
      ['legacy', '642.2'],
    ]);
    assert.equal(state.json.records.length, 5, 'the same number in two sources is two records');
  }));

test('the write gates refuse a cross-origin, unheadered or misdirected request', { skip }, () =>
  withServer(async ({ port }) => {
    const payload = change();
    const paths = ['/api/change', '/api/resolve', '/api/session'];
    for (const path of paths) {
      const noHeader = await post(port, path, payload, { aigentry: null });
      assert.equal(noHeader.status, 403, `${path} must require X-Aigentry`);
      assert.equal(typeof noHeader.json.error, 'string');
      const foreign = await post(port, path, payload, { origin: 'http://evil.example' });
      assert.equal(foreign.status, 403, `${path} must refuse a foreign Origin`);
      const noOrigin = await post(port, path, payload, { origin: null });
      assert.equal(noOrigin.status, 403, `${path} must refuse a request without Origin`);
    }

    // DNS rebinding: the connection is loopback, the authority is not ours.
    const rebound = await request(port, '/api/state', { headers: { Host: 'product.example' } });
    assert.equal(rebound.status, 421);
    assert.equal(typeof rebound.json.error, 'string');
    const wrongPort = await request(port, '/api/state', { headers: { Host: `127.0.0.1:${port + 1}` } });
    assert.equal(wrongPort.status, 421);
    const byName = await request(port, '/api/state', { headers: { Host: `localhost:${port}` } });
    assert.equal(byName.status, 200, 'localhost on the listening port is this server');

    const state = await request(port, '/api/state');
    assert.equal(state.json.slots, 0, 'a refused write must never reach the store');
  }));

test('method, path, content type and body size are all policed with JSON errors', { skip }, () =>
  withServer(async ({ port }) => {
    const wrongMethod = await request(port, '/api/change');
    assert.equal(wrongMethod.status, 405);
    assert.match(wrongMethod.headers.allow, /POST/);
    assert.equal(typeof wrongMethod.json.error, 'string');

    const stateWrite = await post(port, '/api/state', {});
    assert.equal(stateWrite.status, 405);

    for (const path of ['/api/unknown', '/../etc/passwd', '/INDEX.HTML', '/%69ndex.html', '/sw.js/', '//index.html']) {
      const missing = await request(port, path);
      assert.ok([400, 404].includes(missing.status), `${path} must not resolve to a file: ${missing.status}`);
      assert.equal(typeof missing.json.error, 'string', `${path} must answer { error }`);
    }

    const wrongType = await post(port, '/api/change', change(), { contentType: 'text/plain' });
    assert.equal(wrongType.status, 415);
    const brokenJson = await post(port, '/api/change', '{not json');
    assert.equal(brokenJson.status, 400);
    const notAnObject = await post(port, '/api/change', '[1,2,3]');
    assert.equal(notAnObject.status, 400);
    const oversized = await post(port, '/api/change', JSON.stringify({
      ...change(), body: task({ note: 'x'.repeat(1024 * 1024 + 64) }),
    }));
    assert.equal(oversized.status, 413);
  }));

test('static serving is an exact allowlist over apps/web', { skip }, async (t) => {
  await withServer(async ({ port }) => {
    const expected = [
      ['/', 'index.html', /^text\/html/],
      ['/index.html', 'index.html', /^text\/html/],
      ['/sw.js', 'sw.js', /^text\/javascript/],
      ['/manifest.webmanifest', 'manifest.webmanifest', /^application\/manifest\+json/],
      ['/icon.svg', 'icon.svg', /^image\/svg\+xml/],
    ];
    let served = 0;
    for (const [path, file, type] of expected) {
      const response = await request(port, path);
      if (exists(join(WEB_DIR, file))) {
        assert.equal(response.status, 200, `${path} must serve apps/web/${file}`);
        assert.match(response.headers['content-type'], type);
        assert.ok(response.text.length > 0);
        served++;
      } else {
        // The web files are optional here: their absence is a 404, never
        // a placeholder and never a directory listing.
        assert.equal(response.status, 404, `${path} must be 404 while apps/web/${file} is absent`);
        assert.equal(typeof response.json.error, 'string');
      }
    }
    if (served === 0) t.diagnostic('apps/web is not installed; static cases asserted the fail-closed 404 path');
  });
});

test('sessions are absent-by-default, fail closed and are never simulated', { skip }, async (t) => {
  await withServer(async ({ port }) => {
    const view = await request(port, '/api/session-state');
    assert.equal(view.status, 200);
    assert.deepEqual(Object.keys(view.json).sort(), ['capabilities', 'hosts', 'sessions']);
    assert.ok(Array.isArray(view.json.sessions));
    assert.ok(Array.isArray(view.json.hosts));
    assert.equal(typeof view.json.capabilities.sessions, 'boolean');

    const state = await request(port, '/api/state');
    assert.equal(state.json.capabilities.sessions, view.json.capabilities.sessions);

    const badAction = await post(port, '/api/session', { action: 'explode' });
    assert.ok([400, 503].includes(badAction.status), `an unknown action must be refused: ${badAction.status}`);
    assert.equal(typeof badAction.json.error, 'string');

    if (!sessionsInstalled) {
      assert.equal(view.json.capabilities.sessions, false, 'no provider means no capability');
      assert.deepEqual(view.json.sessions, []);
      assert.deepEqual(view.json.hosts, []);
      assert.deepEqual(state.json.devices, []);
      const create = await post(port, '/api/session', { action: 'create', role: 'coder', cli: 'claude', host: 'mac' });
      assert.equal(create.status, 503, 'without a provider every action is unavailable');
      assert.equal(typeof create.json.error, 'string');
      t.diagnostic('apps/server/sessions.mjs is not installed; the closed surface was asserted');
      return;
    }
    // A provider is installed: a host it does not report as verified must still
    // be refused with 503 rather than acted on or simulated.
    const unknownHost = await post(port, '/api/session', {
      action: 'create', role: 'coder', cli: 'claude', host: `absent-${randomUUID()}`,
    });
    assert.equal(unknownHost.status, 503, 'an unverified host must never be acted on');
    assert.equal(typeof unknownHost.json.error, 'string');
    const unknownSession = await post(port, '/api/session', { action: 'pause', sessionId: `absent-${randomUUID()}` });
    assert.ok([404, 503].includes(unknownSession.status));
    for (const session of view.json.sessions) {
      assert.deepEqual(Object.keys(session).sort(), ['cli', 'host', 'id', 'log', 'role', 'state', 'taskId']);
      assert.ok(Array.isArray(session.log));
    }
    for (const host of view.json.hosts) {
      assert.deepEqual(Object.keys(host).sort(), ['capabilities', 'id', 'name', 'state']);
      assert.ok(Array.isArray(host.capabilities));
    }
  });
});

test('startServer refuses an unusable option or data root', { skip }, async () => {
  await assert.rejects(() => startServer({ data: '/tmp', port: -1 }), /port/);
  await assert.rejects(() => startServer({ data: '/tmp', port: 0, extra: true }), /unknown option/);
  await assert.rejects(() => startServer({ port: 0 }), /--data|directory/);
  const root = fs.realpathSync.native(fs.mkdtempSync(join(fs.realpathSync.native(os.tmpdir()), 'web-api-perm-')));
  try {
    const loose = join(root, 'loose');
    fs.mkdirSync(loose, { mode: 0o755 });
    fs.chmodSync(loose, 0o755);
    await assert.rejects(() => startServer({ data: loose, port: 0 }), /private/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the CLI documents itself and refuses to start without a data root', { skip }, () => {
  const run = (args) => spawnSync(process.execPath, [MAIN_FILE, ...args], {
    encoding: 'utf8', timeout: 20_000, env: { ...process.env, NO_COLOR: '1' },
  });
  const help = run(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--data <private root>|--data <dir>/);
  assert.match(help.stdout, /--port/);

  const missing = run([]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--data/);

  const unknown = run(['--data', '/tmp', '--listen', '0.0.0.0']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown argument/);
});

/*
 * Regression cases for the defects that browser testing and a safety sweep found
 * in an earlier build. Each one states the
 * observed symptom it pins down, so a future change that reintroduces it fails
 * here rather than in somebody else's run.
 */

test('an oversized streamed body is refused with 413 without tearing the socket down', { skip }, () =>
  withServer(async ({ port }) => {
    // Symptom: a 2 MiB body answered with a client-side EPIPE instead of a 413,
    // because the request stream was destroyed before the refusal was written.
    const oversized = JSON.stringify(change({ body: task({ note: 'x'.repeat(2 * 1024 * 1024) }) }));
    const parts = [];
    for (let at = 0; at < oversized.length; at += 256 * 1024) parts.push(oversized.slice(at, at + 256 * 1024));
    const refused = await postChunked(port, '/api/change', parts);
    assert.equal(refused.status, 413, `a 2 MiB chunked body must answer 413, got ${refused.status}`);
    assert.equal(typeof refused.json.error, 'string', 'the refusal must be a JSON { error }');

    const state = await request(port, '/api/state');
    assert.equal(state.status, 200, 'the server must stay responsive after an oversized body');
    assert.equal(state.json.slots, 0, 'an oversized body must never reach the store');
  }));

test('an id that names a reachable Object.prototype property is refused', { skip }, () =>
  withServer(async ({ port }) => {
    // Symptom: id 'constructor' was accepted because the slug grammar admits it,
    // while the very same word is refused as a key inside a body.
    for (const id of ['constructor', 'prototype', '__proto__', 'hasOwnProperty']) {
      const response = await post(port, '/api/change', change({ id }));
      assert.equal(response.status, 400, `id ${id} must be refused: ${response.text}`);
      assert.equal(typeof response.json.error, 'string');
    }
    // A note's taskId is spelled with the same grammar, so it carries the same rule.
    const note = await post(port, '/api/change', change({
      kind: 'note', id: 'qa-note', body: { title: 't', project: 'p', body: 'b', tags: '', taskId: 'constructor' },
    }));
    assert.equal(note.status, 400);

    // The documented shapes are untouched by the rule.
    const accepted = await post(port, '/api/change', change({ id: 'syc-05-poc' }));
    assert.equal(accepted.status, 200, accepted.text);
    const state = await request(port, '/api/state');
    assert.deepEqual(state.json.records.map((record) => record.id), ['syc-05-poc']);
  }));

test('a closed session surface is closed in every field, not only in the flag', { skip }, () =>
  withServer(async ({ port }) => {
    // Symptom: capabilities.sessions read true, and hosts[] carried an
    // {id:'unknown', state:'absent'} row, while no host was verified at all.
    const view = await request(port, '/api/session-state');
    const state = await request(port, '/api/state');
    assert.equal(state.json.capabilities.sessions, view.json.capabilities.sessions);
    if (view.json.capabilities.sessions !== false) return;

    // Whether the provider is absent or installed and withholding, a surface that
    // reports no capability must report nothing to act on either: a host row no
    // client can act through is a capability it does not have.
    assert.deepEqual(view.json.sessions, []);
    assert.deepEqual(view.json.hosts, []);
    assert.deepEqual(state.json.sessions, []);
    assert.deepEqual(state.json.hosts, []);
    assert.deepEqual(state.json.devices, []);

    const create = await post(port, '/api/session', {
      action: 'create', taskId: '1366', role: 'tester', cli: 'none',
    });
    assert.equal(create.status, 503, 'no capability means no action, never a simulated one');
    assert.equal(typeof create.json.error, 'string');
    const paused = await post(port, '/api/session', { action: 'pause', sessionId: 'absent-session' });
    assert.equal(paused.status, 503, 'with no capability the gate answers before session lookup');
  }));

test('the session bridge never grants a capability the provider withheld', { skip }, async () => {
  const { __internals } = await import(pathToFileURL(BRIDGE_FILE).href);
  const { normalizeState, VERIFIED_HOST_STATES } = __internals;

  const denied = normalizeState({
    sessions: [],
    hosts: [{ id: 'unknown', name: 'Unknown terminal host', state: 'absent', capabilities: [] }],
    capabilities: { sessions: false },
    code: 'host-unverified',
  });
  assert.deepEqual(denied.capabilities, { sessions: false });
  assert.deepEqual(denied.sessions, []);
  assert.deepEqual(denied.hosts, [], 'a host reported next to sessions:false is not actionable');
  assert.deepEqual(denied.devices, []);

  const granted = normalizeState({
    sessions: [{ id: 's1', role: 'coder', cli: 'claude', state: 'running', host: 'paseo', log: ['one line'] }],
    hosts: [{ id: 'paseo', name: 'Paseo', state: 'confirmed', capabilities: ['agent-sessions'] }],
    capabilities: { sessions: true },
  });
  assert.deepEqual(granted.capabilities, { sessions: true });
  assert.equal(granted.sessions.length, 1);
  assert.equal(granted.hosts[0].state, 'confirmed');
  assert.ok(VERIFIED_HOST_STATES.includes('confirmed'),
    "'confirmed' is the state modules/terminals/hosts.mjs grants, so the gate must accept it");

  // A provider written before the field existed still gets its capability.
  assert.deepEqual(normalizeState({ sessions: [], hosts: [] }).capabilities, { sessions: true });
  assert.throws(() => normalizeState({ capabilities: { sessions: 'yes' } }), /capabilities\.sessions/);
  assert.throws(() => normalizeState(null), /must resolve to an object/);
});

test('a provider refusal keeps its own status instead of arriving as HTTP 200', { skip }, async () => {
  const { __internals } = await import(pathToFileURL(BRIDGE_FILE).href);
  const { unwrapAnswer } = __internals;

  // The { status, body } envelope apps/server/sessions.mjs documents.
  assert.deepEqual(unwrapAnswer({ status: 503, body: { error: 'no host', code: 'no-adapter' } }),
    { status: 503, body: { error: 'no host', code: 'no-adapter' } });
  assert.equal(unwrapAnswer({ status: 200, body: { ok: true } }).status, 200);

  // A plain result from a provider on the older contract is still a success.
  assert.deepEqual(unwrapAnswer({ ok: true, session: { id: 's1' } }),
    { status: 200, body: { ok: true, session: { id: 's1' } } });
  assert.deepEqual(unwrapAnswer(null), { status: 200, body: null });

  // An impossible status is a broken provider, not a refusal worth passing on.
  assert.throws(() => unwrapAnswer({ status: 0, body: {} }), (error) => error.status === 502);
  assert.throws(() => unwrapAnswer({ status: 700, body: {} }), (error) => error.status === 502);
});

// A whole number beyond 2^53 - 1 may already be rounded when a request is parsed,
// so a new one is the sender's error. An earlier version saved such numbers.
const WIDE = 2 ** 53;
const wideNumbers = [WIDE, -WIDE, 2 ** 63, 1e300, -1e300];
const exactNumbers = [WIDE - 1, 1 - WIDE, 2 ** 52 - 0.5, 0.1, -2.5, 5e-324, 0];

/** One value as a field, in a list, in an object in a list, and at the deepest level allowed (32). */
const places = [
  (value) => ({ size: value }),
  (value) => ({ size: [1, value] }),
  (value) => ({ size: [{ deep: value }] }),
  (value) => ({ size: Array.from({ length: 31 }).reduce((inner) => [inner], value) }),
];

const hasStatus = (status) => (error) => {
  assert.equal(error.status, status, error.message);
  return true;
};

/** Status 400 with a reason that main.mjs passes on to the client. */
const clientError = (error) => {
  assert.equal(error.status, 400, error.message);
  assert.equal(error.expose, true, 'the reason must reach the client');
  assert.match(error.message, /\S/, 'a reason must be given');
  return true;
};

const noSessions = { sessions: [], hosts: [], devices: [], capabilities: { sessions: false } };

/** Every file and folder below the data root, with the text of each file. */
const onDisk = (data) => fs.readdirSync(data, { recursive: true }).sort().map((name) => {
  const path = join(data, name);
  return [name, fs.statSync(path).isFile() ? fs.readFileSync(path, 'utf8') : null];
});

/** A private data root and the real store API, without a server. */
async function withApi(body) {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(fs.realpathSync.native(os.tmpdir()), 'web-api-')));
  try {
    return await body(await import(pathToFileURL(API_FILE).href), join(root, 'data'), root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/**
 * The same, on a folder the earlier store has written and left: record 1366 with
 * wide numbers as first revision, conflict copy, resolution of that copy and
 * open conflict, and record 1367 without any.
 */
const withSaved = (body) => withApi(async (api, data, root) => {
  const earlier = (await import(pathToFileURL(EARLIER_STORE_FILE).href)).openStore(join(root, 'earlier'));
  const saved = [
    change({ changeId: 'w-1', body: task(places[0](WIDE)) }),
    change({ changeId: 'w-2', body: task(places[1](-WIDE)) }),
    change({ changeId: 'r2.w-3', base: 1, body: task(places[2](WIDE)) }),
    change({ changeId: 'w-4', body: task(places[3](-1e300)) }),
    change({ changeId: 'w-5', id: '1367' }),
  ];
  assert.deepEqual(saved.map((entry) => earlier.apply(entry).status),
    ['applied', 'conflict', 'applied', 'conflict', 'applied']);
  const snapshot = earlier.snapshot();
  fs.mkdirSync(data, { mode: 0o700 });
  fs.renameSync(earlier.dir, join(data, 'store'));
  return body({ api, data, saved, snapshot, opened: api.openDataStore(data) });
});

test('validation refuses a whole number beyond the exact range at any depth, and converts nothing', () =>
  withApi(({ validateChange }) => {
    const kinds = [['task', task()], ['note', { title: 't', project: 'p', body: 'b', tags: 'x' }]];
    const routes = {
      change: (input) => validateChange(input),
      resolve: (input) => validateChange({ ...input, slot: 1 }, { extra: ['slot'] }),
    };
    for (const [route, validate] of Object.entries(routes)) {
      for (const [kind, known] of kinds) {
        for (const [index, place] of places.entries()) {
          const input = (value) => change({ kind, body: { ...known, ...place(value) } });
          const label = (value) => `${route}, ${kind}, place ${index}, ${value}`;
          for (const value of [...wideNumbers, Infinity, -Infinity, NaN]) {
            assert.throws(() => validate(input(value)), clientError, label(value));
          }
          // The same shapes pass with exact numbers, -0 and digits sent as text.
          for (const value of [...exactNumbers, -0, String(WIDE)]) {
            assert.deepEqual(validate(input(value)).body, { ...known, ...place(value) }, label(value));
          }
        }
      }
    }

    // The reason is true and repeats neither the number nor any text of the request.
    assert.throws(() => validateChange(change({ body: task({ note: 'text of the sender', size: 2 ** 63 }) })), (error) => {
      assert.notEqual(error.message, 'body.size must be a finite number', 'the number is finite');
      assert.doesNotMatch(error.message, /9223372036854775808|9223372036854776000|text of the sender/);
      return clientError(error);
    });
  }));

test('a change or resolution with such a number is refused and leaves the store as it was', () =>
  withApi((api, data) => {
    const opened = api.openDataStore(data);
    api.applyChange(opened, change({ body: task({ note: 'committed' }) }));
    const { receipt } = api.applyChange(opened, change({ body: task({ note: 'rejected' }) }));
    assert.equal(receipt.status, 'conflict');
    const resolution = (body) => ({ ...change({ base: 1, body }), slot: receipt.slot });

    const before = onDisk(data);
    for (const place of places) {
      for (const value of wideNumbers) {
        const body = task(place(value));
        assert.throws(() => api.applyChange(opened, change({ id: '1367', body })), clientError, `new record, ${value}`);
        assert.throws(() => api.applyChange(opened, change({ base: 1, body })), clientError, `next revision, ${value}`);
        assert.throws(() => api.applyResolve(opened, resolution(body)), clientError, `resolution, ${value}`);
      }
    }
    assert.deepEqual(onDisk(data), before, 'a refused request must not touch any file');

    // The conflict is still open, and exact numbers are saved as they were sent.
    const body = task({ sizes: exactNumbers, digits: String(WIDE) });
    assert.equal(api.applyResolve(opened, resolution(body)).receipt.status, 'applied');
    assert.equal(api.applyChange(opened, change({ id: '1367', body })).receipt.status, 'applied');
    const state = api.buildState(opened, noSessions);
    assert.deepEqual(state.conflicts, []);
    assert.deepEqual(state.records.map((record) => [record.id, record.revision, record.body]),
      [['1366', 2, body], ['1367', 1, body]]);
  }));

test('saved records with such numbers stay readable, and a refused repeat changes nothing', () =>
  withSaved(({ api, data, saved, snapshot, opened }) => {
    const before = onDisk(data);
    const state = api.buildState(opened, noSessions);
    assert.deepEqual(state.records.map((record) => [record.id, record.revision, record.body]),
      [['1366', 2, saved[2].body], ['1367', 1, saved[4].body]]);
    assert.deepEqual(state.conflicts.map((entry) => [entry.slot, entry.body]), [[4, saved[3].body]]);
    assert.deepEqual(opened.store.snapshot(), snapshot, 'copies and history read as the earlier store reads them');

    const refused = {
      'repeat of the first revision': () => api.applyChange(opened, saved[0]),
      'repeat of the closed conflict copy': () => api.applyChange(opened, saved[1]),
      'repeat of the open conflict copy': () => api.applyChange(opened, saved[3]),
      'repeat of the resolution': () => api.applyResolve(opened, { ...saved[2], changeId: 'w-3', slot: 2 }),
      'new revision': () => api.applyChange(opened, change({ base: 2, body: saved[2].body })),
      'new resolution': () => api.applyResolve(opened, { ...change({ base: 2, body: saved[2].body }), slot: 4 }),
    };
    for (const [name, send] of Object.entries(refused)) assert.throws(send, clientError, name);

    // A repeat that holds only exact numbers is still answered from the history.
    const { receipt } = api.applyChange(opened, saved[4]);
    assert.deepEqual([receipt.duplicate, receipt.slot], [true, 5]);
    assert.deepEqual(onDisk(data), before, 'neither a refusal nor a repeat may touch any file');

    // The record can move on, and what was saved before stays as it is.
    const next = { ...change({ base: 2, body: task({ digits: String(WIDE) }) }), slot: 4 };
    assert.equal(api.applyResolve(opened, next).receipt.revision, 3);
    assert.deepEqual(opened.store.snapshot().history.slice(0, 5), snapshot.history);
    const after = new Map(onDisk(data));
    for (const [name, text] of before) assert.equal(after.get(name), text, `${name} must stay as it was`);
  }));

test('trouble in the store keeps its own status when the request holds only exact numbers', () =>
  withSaved(({ api, data, saved, opened }) => {
    const before = onDisk(data);
    // The digits as text are another body for the saved changeId, and slot 2 is already resolved.
    const asText = { ...saved[0], body: task({ size: String(WIDE) }) };
    assert.throws(() => api.applyChange(opened, asText), hasStatus(409));
    assert.throws(() => api.applyResolve(opened, { ...change({ base: 2 }), slot: 2 }), hasStatus(409));
    // A stand-in for the store: a really busy one would need a race between writers.
    const busy = { apply() { throw new Error('Task store busy: another writer kept winning the next change slot'); } };
    assert.throws(() => api.applyChange({ store: busy }, change()), hasStatus(503));
    assert.deepEqual(onDisk(data), before);

    // Changed digits that parse to the same number, under a matching outer digest.
    const entry = join(data, 'store', 'change-1', 'entry');
    const intact = fs.readFileSync(entry, 'utf8').slice(64);
    const damaged = intact.replace('9007199254740992', '9007199254740993');
    assert.notEqual(damaged, intact);
    assert.deepEqual(JSON.parse(damaged), JSON.parse(intact));
    fs.writeFileSync(entry, createHash('sha256').update(damaged).digest('hex') + damaged);

    // The store now fails for the very reason it gives for a new number, so only
    // the request, never that text, can decide between 400 and 500.
    const reason = (run) => {
      let message = null;
      assert.throws(run, (error) => { message = error.message; return true; });
      return message;
    };
    assert.equal(reason(() => opened.store.snapshot()),
      reason(() => opened.store.apply(change({ body: task({ size: WIDE }) }))));
    assert.throws(() => api.applyChange(opened, change({ id: '1368' })), hasStatus(500));
    assert.throws(() => api.applyResolve(opened, { ...change({ base: 2 }), slot: 4 }), (error) => error.status !== 400);
  }));
