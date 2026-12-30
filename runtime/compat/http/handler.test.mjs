// B07 — characterization of the REAL Workbench HTTP handler, in memory only.
//
// Scope and honesty notes, up front:
//   * The handler under test is the actual `createHandler(context)` from the WORK
//     tree at AIGENTRY_HTTP_FIXTURE. The handler and the store are never
//     reimplemented. The request and response objects are stand-ins, and on
//     Windows part of the file layer is a model: see WINDOWS ONLY below.
//   * NOTHING LISTENS. No net.Server, no socket, no port is bound. Requests are
//     plain objects shaped like IncomingMessage; responses are a recorder shaped
//     like ServerResponse. The handler is invoked as a function.
//   * SEAM LIMITATION: `createHandler` is NOT exported by WORK main.mjs (it is a
//     module-private factory, main.mjs:161). To reach it without touching the
//     product, each run copies the WORK tree to a unique private scratch dir and
//     appends exactly one line — `export { createHandler };` — to the SCRATCH
//     copy's main.mjs. The fixture itself is never written to. Off Windows this
//     is the one deviation from pristine source and it is recorded in HTTP.md.
//   * WINDOWS ONLY, a second deviation: the SCRATCH copies of the two store
//     modules import `../support/legacy-posix.mjs` in place of `node:fs`, because
//     the captured code needs a POSIX owner, permission bits and a directory
//     flush. The header of that file lists every stand-in. A pass over the model
//     is marked and counted apart from the WIN-NATIVE cases, which assert what
//     Windows itself answers. On other hosts nothing is replaced.
//   * The session provider is removed from the scratch copy so the closed
//     (no-provider) surface is exercised without launching any real provider.
//     Provider-present behaviour is therefore NOT covered here.
//   * The data store is a synthetic private directory. No operational queue and
//     no product store is read or written.
//
// CH is authoritative: where an in-source comment and the measured result differ,
// both are recorded and the measured value is asserted. Nothing is rewritten to
// make a test pass.
import nodeTest, { after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { asOtherUser, bindScratchCopy, fs } from '../support/legacy-posix.mjs';
import { windowsEvidence } from '../support/windows-evidence.mjs';

// The HYG cases judge this harness, not the captured code, so no model answers for them.
const evidence = windowsEvidence('http', nodeTest, name => !name.startsWith('HYG '));
const { test } = evidence; // node:test itself, except on Windows

const FIXTURE = process.env.AIGENTRY_HTTP_FIXTURE;
assert.ok(
  FIXTURE && path.isAbsolute(FIXTURE) && fs.existsSync(path.join(FIXTURE, 'apps/server/main.mjs')),
  'AIGENTRY_HTTP_FIXTURE must be an absolute path to a WORK root containing apps/server/main.mjs'
);

const PORT = 8787;              // the context port every authority test addresses
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SEAM = '\nexport { createHandler };\n';

/**
 * Every temporary path this run created, newest first. Only these are removed,
 * and only in after(): nothing pre-existing and nothing outside this run.
 */
const OWNED_TEMP = [];

/**
 * One private 0700 root for the whole run; every scratch path lives under it.
 * `.native` because the store compares paths that way: on Windows the plain form
 * keeps an 8.3 short name, which the store reads as a symlinked parent.
 */
const TEMP_ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'aigentry-b07-'));
OWNED_TEMP.push(TEMP_ROOT);

let tempSeq = 0;
/** A unique child of TEMP_ROOT. Never reuses a name within a run. */
function ownedTemp(tag) {
  const dir = path.join(TEMP_ROOT, `${tag}-${process.pid}-${tempSeq++}`);
  fs.mkdirSync(dir, { recursive: false, mode: 0o700 });
  return dir;
}

/**
 * Only the subtrees the handler actually loads. A broad recursive copy of the
 * caller's tree is deliberately avoided: it would drag in node_modules, build
 * output and anything else that happens to sit in the fixture.
 */
const NEEDED = ['apps/server', 'modules/tasks', 'modules/terminals'];

/**
 * Copy the needed WORK subtrees into a unique private dir and append the export
 * seam to the COPY. The fixture is never written to, and a symlink anywhere in
 * the source is refused rather than followed or recreated.
 */
function stageScratch() {
  const root = ownedTemp('work');
  for (const rel of NEEDED) {
    fs.cpSync(path.join(FIXTURE, rel), path.join(root, rel), {
      recursive: true,
      dereference: false,
      errorOnExist: true,
      force: false,
      // Refuse symlinks outright: a copied link could point back at real source,
      // and following one would read bytes this test never vetted.
      filter: (src) => {
        const stat = fs.lstatSync(src);
        assert.ok(!stat.isSymbolicLink(), `refusing to copy symlink from fixture: ${src}`);
        return stat.isDirectory() || stat.isFile();
      }
    });
  }
  const main = path.join(root, 'apps/server/main.mjs');
  const before = fs.readFileSync(main, 'utf8');
  assert.ok(/^function createHandler\(context\) \{$/m.test(before),
    'WORK main.mjs no longer declares the private createHandler factory — seam assumption broken');
  assert.ok(!/export \{ createHandler \}/.test(before),
    'createHandler is already exported — the seam workaround is obsolete, simplify this test');
  fs.writeFileSync(main, before + SEAM);
  for (const rel of ['modules/tasks/store.mjs', 'apps/server/store-api.mjs']) {
    bindScratchCopy(path.join(root, rel));
  }
  // Remove the optional session provider: exercises the closed surface with no
  // real provider launch. Absence is a documented, supported state.
  fs.rmSync(path.join(root, 'apps/server/sessions.mjs'), { force: true });
  return root;
}

const WORK_ROOT = stageScratch();

/**
 * Import a staged module BY FILE URL, never by bare absolute path.
 * A bare path is not a valid ESM specifier on Windows
 * (ERR_UNSUPPORTED_ESM_URL_SCHEME), and even on POSIX it silently misreads any
 * path containing URL-significant characters: `#` starts a fragment and `%NN`
 * percent-decodes, so a scratch dir named `red-#1384` resolves to `red-` and
 * `red-%32pct` resolves to `red-2pct`. pathToFileURL encodes both correctly.
 * This mirrors bin/aigentry.js:71, which uses pathToFileURL for the same reason.
 */
const stagedUrl = (rel) => pathToFileURL(path.join(WORK_ROOT, rel)).href;

const { createHandler } = await import(stagedUrl('apps/server/main.mjs'));
const { openDataStore, buildState } = await import(stagedUrl('apps/server/store-api.mjs'));
const { loadSessionBridge } = await import(stagedUrl('apps/server/session-bridge.mjs'));
assert.equal(typeof createHandler, 'function', 'seam did not yield createHandler');

/** A fresh synthetic data store under this run's private root. Never product data. */
function freshStore() {
  return openDataStore(path.join(ownedTemp('store'), 'root'));
}

// Remove exactly what this run created, and nothing else. A single recursive
// removal of TEMP_ROOT covers every child, since every scratch path is created
// beneath it; the fixture and the repo are never touched.
after(() => {
  for (const dir of [...OWNED_TEMP].reverse()) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
  assert.ok(!fs.existsSync(TEMP_ROOT), 'the run temp root must be gone after cleanup');
});

/** Build the same shape startLocal() builds: { dataStore, sessions, port }. */
async function freshContext(extra = {}) {
  const sessions = await loadSessionBridge();
  return { dataStore: freshStore(), sessions, port: PORT, ...extra };
}

/**
 * Minimal IncomingMessage stand-in: a Readable carrying the body, plus the
 * fields the handler actually reads (method, url, headers, socket.remoteAddress).
 */
function fakeReq({ method = 'GET', url = '/', headers = {}, body, remoteAddress = '127.0.0.1' } = {}) {
  const payload = body === undefined ? null
    : (typeof body === 'string' ? body : JSON.stringify(body));
  const req = Readable.from(payload === null ? [] : [Buffer.from(payload)]);
  req.method = method;
  req.url = url;
  // node lowercases header names; mirror that so lookups behave like the real thing
  req.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  let destroyed = false;
  // `null` means "socket reports no address"; a default parameter would otherwise
  // silently rewrite an explicit undefined into the loopback default.
  req.socket = { remoteAddress: remoteAddress === null ? undefined : remoteAddress };
  const realDestroy = req.destroy.bind(req);
  req.destroy = (...a) => { destroyed = true; return realDestroy(...a); };
  Object.defineProperty(req, 'wasDestroyed', { get: () => destroyed });
  return req;
}

/** ServerResponse stand-in that records status, headers and body. */
function fakeRes() {
  const res = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    headers: {},
    chunks: [],
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; },
    getHeader(name) { return this.headers[String(name).toLowerCase()]; },
    writeHead(status, maybeHeaders) {
      this.statusCode = status;
      if (maybeHeaders) for (const [k, v] of Object.entries(maybeHeaders)) this.setHeader(k, v);
      this.headersSent = true;
      return this;
    },
    write(chunk) { if (chunk) this.chunks.push(Buffer.from(chunk)); return true; },
    end(chunk) { if (chunk) this.chunks.push(Buffer.from(chunk)); this.writableEnded = true; return this; }
  };
  Object.defineProperty(res, 'body', { get() { return Buffer.concat(this.chunks).toString('utf8'); } });
  Object.defineProperty(res, 'json', {
    get() { try { return JSON.parse(this.body); } catch { return undefined; } }
  });
  return res;
}

/** Invoke the real handler once. Never throws: the handler owns its failures. */
async function call(context, reqInit) {
  const req = fakeReq(reqInit);
  const res = fakeRes();
  // The real ServerResponse exposes its request; http.mjs send() reads
  // `res.req.method` to enforce the HEAD no-body rule.
  res.req = req;
  await createHandler(context)(req, res);
  return { req, res, status: res.statusCode, body: res.body, json: res.json };
}

/** Same-origin headers for a state-changing request. */
const writeHeaders = (over = {}) => ({
  host: `127.0.0.1:${PORT}`, origin: ORIGIN, 'x-aigentry': '1',
  'content-type': 'application/json', ...over
});
const readHeaders = (over = {}) => ({ host: `127.0.0.1:${PORT}`, ...over });

/** Count store slots via the product's own state builder. */
async function slotCount(context) {
  const view = await context.sessions.view();
  const state = buildState(context.dataStore, view);
  // `slots` is a count, `records` a list — see the HTTP-02 note.
  return { slots: state.slots, records: state.records.length, state };
}

// ── HYG · test-harness hygiene (reviewer items 1 and 2) ────────────────────
// These guard the harness itself, not the product. They are the standing Red
// for the file-URL and temp-cleanup defects the preview review raised.

test('HYG specifiers are file URLs, not bare absolute paths', () => {
  const url = stagedUrl('apps/server/main.mjs');
  assert.ok(url.startsWith('file://'), `specifier must be a file URL, got ${url}`);
  assert.equal(new URL(url).protocol, 'file:');
  // A bare absolute path is not a valid ESM specifier on Windows.
  assert.ok(!path.isAbsolute(url), 'a file URL must not be a bare filesystem path');
});

test('HYG URL-significant characters in a path survive encoding', () => {
  // The exact shapes that silently misresolve when a path is used as a
  // specifier: `#` opens a fragment, `%NN` percent-decodes.
  const cases = [
    ['hash then digits', 'red-#1384'],
    ['percent then digits', 'red-%32pct'],
    ['percent two digits only', '%41'],
    ['hash alone', 'dir#frag'],
    ['both', 'a#1-%32'],
    ['query-like', 'dir?x=1'],
    ['space', 'dir name']
  ];
  for (const [label, name] of cases) {
    const dir = path.join(TEMP_ROOT, name);
    const href = pathToFileURL(dir).href;
    // Round-trip is the property that matters: decoding the URL must give back
    // the very path we started from, character for character.
    assert.equal(fileURLToPath(href), dir, `${label}: round-trip`);
    assert.ok(!href.includes('#'), `${label}: '#' must be encoded, got ${href}`);
    // And the naive form must NOT round-trip, which is why the fix is needed.
    if (name.includes('#') || /%\d/.test(name)) {
      const naive = new URL(`file://${dir}`);
      assert.notEqual(fileURLToPath(naive), dir,
        `${label}: the unencoded form is expected to misresolve — if this now holds, re-check the fix`);
    }
  }
});

test('HYG a staged module imports correctly from a reserved-character path', async () => {
  // Stage a copy under a directory whose name contains '#' and '%NN', then load
  // a module from it. With a bare path specifier this throws ERR_MODULE_NOT_FOUND.
  const odd = path.join(TEMP_ROOT, 'reserved-#1384-%32');
  fs.mkdirSync(odd, { recursive: true, mode: 0o700 });
  const target = path.join(odd, 'probe.mjs');
  fs.writeFileSync(target, 'export const ok = true;\n');
  const mod = await import(pathToFileURL(target).href);
  assert.equal(mod.ok, true, 'a module under a reserved-character path must load');

  await assert.rejects(
    () => import(target),
    (error) => ['ERR_MODULE_NOT_FOUND', 'ERR_UNSUPPORTED_ESM_URL_SCHEME'].includes(error.code),
    'importing the bare path is expected to fail — this is the characterized Red'
  );
});

test('HYG staging copies only the needed subtrees and no symlink', () => {
  for (const rel of NEEDED) assert.ok(fs.existsSync(path.join(WORK_ROOT, rel)), `${rel} must be staged`);
  assert.ok(!fs.existsSync(path.join(WORK_ROOT, 'node_modules')), 'node_modules must not be copied');
  assert.ok(!fs.existsSync(path.join(WORK_ROOT, 'runtime')), 'unrelated subtrees must not be copied');

  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    assert.ok(!fs.lstatSync(full).isSymbolicLink(), `staged tree must contain no symlink: ${full}`);
    return e.isDirectory() ? walk(full) : [full];
  });
  assert.ok(walk(WORK_ROOT).length > 0, 'the staged tree must not be empty');
});

// Windows keeps no such mode, so there the name does not claim one.
const ROOT_KIND = evidence.onWindows ? 'owner-only' : '0700';
test(`HYG every scratch path lives under this run's private ${ROOT_KIND} root`, () => {
  // Windows keeps no such bits. There the real owner and access rules are asked instead.
  if (evidence.onWindows) evidence.ownerOnly('HYG run root is owner-only', TEMP_ROOT);
  else assert.equal(fs.statSync(TEMP_ROOT).mode & 0o777, 0o700, 'the run root must be owner-only');
  for (const dir of OWNED_TEMP) {
    assert.ok(dir === TEMP_ROOT || dir.startsWith(TEMP_ROOT + path.sep),
      `${dir} escapes the run temp root`);
  }
  assert.ok(WORK_ROOT.startsWith(TEMP_ROOT + path.sep), 'the staged tree must live under the run root');
  // The fixture itself is never written to.
  assert.ok(!WORK_ROOT.startsWith(path.resolve(FIXTURE) + path.sep), 'scratch must not sit inside the source');
});

test('HYG the fixture source is never modified by staging', () => {
  const main = path.join(FIXTURE, 'apps/server/main.mjs');
  const text = fs.readFileSync(main, 'utf8');
  assert.ok(!text.includes('export { createHandler }'), 'the seam must exist only in the scratch copy');
  assert.ok(fs.existsSync(path.join(FIXTURE, 'apps/server/sessions.mjs')),
    'the provider must still be present in the source — removal happens only in the copy');
});

// ── HTTP-08 · connection boundary, Host and authority ───────────────────────

test('HTTP-08 non-loopback peer is destroyed before any HTTP handling', async () => {
  const context = await freshContext();
  for (const remoteAddress of ['192.168.1.5', '10.0.0.3', '203.0.113.7', '::ffff:10.0.0.1', null]) {
    const { req, res } = await call(context, { url: '/api/state', headers: readHeaders(), remoteAddress });
    assert.equal(req.wasDestroyed, true, `peer ${remoteAddress} should be destroyed`);
    assert.equal(res.headersSent, false, 'a destroyed peer must get no response');
    assert.equal(res.body, '', 'a destroyed peer must get no body');
  }
});

test('HTTP-08 loopback forms are all admitted as peers', async () => {
  const context = await freshContext();
  for (const remoteAddress of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    const { req } = await call(context, { url: '/api/state', headers: readHeaders(), remoteAddress });
    assert.equal(req.wasDestroyed, false, `loopback ${remoteAddress} must not be destroyed`);
  }
});

test('HTTP-08 missing Host is 400, foreign authority is 421', async () => {
  const context = await freshContext();
  const none = await call(context, { url: '/api/state', headers: {} });
  assert.equal(none.status, 400);
  assert.equal(none.json.error, 'Host header is required');

  for (const host of ['example.com', `example.com:${PORT}`, '127.0.0.1:9999', '127.0.0.1',
    'localhost', '[::1]', '0.0.0.0:8787', '127.0.0.2:8787']) {
    const r = await call(context, { url: '/api/state', headers: { host } });
    assert.equal(r.status, 421, `host ${host} must be 421, got ${r.status}`);
  }
});

test('HTTP-08 the three loopback authorities on the listening port are accepted', async () => {
  const context = await freshContext();
  for (const host of [`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`,
    `LOCALHOST:${PORT}`]) {
    const r = await call(context, { url: '/api/state', headers: { host } });
    assert.equal(r.status, 200, `host ${host} should be accepted, got ${r.status} ${r.body}`);
  }
});

test('HTTP-08 a bare authority is legal only when the port is the scheme default', async () => {
  const onDefault = await freshContext({ port: 80 });
  for (const host of ['127.0.0.1', 'localhost', '[::1]', '127.0.0.1:80']) {
    const r = await call(onDefault, { url: '/api/state', headers: { host } });
    assert.equal(r.status, 200, `port 80 should accept bare ${host}, got ${r.status}`);
  }
  // Name acceptance is not a claim about an actual IPv6 bind: [::1] is allowed by
  // name while the socket is 127.0.0.1-bound. Recorded, not conflated.
  const r = await call(onDefault, { url: '/api/state', headers: { host: '127.0.0.1:8787' } });
  assert.equal(r.status, 421, 'a non-default port against a :80 context must be 421');
});

test('HTTP-08 non origin-form request targets are refused without authority parsing', async () => {
  const context = await freshContext();
  for (const url of ['http://example.com/api/state', '//example.com/api/state',
    'api/state', '*', '']) {
    const r = await call(context, { url, headers: readHeaders() });
    assert.equal(r.status, 400, `target ${JSON.stringify(url)} must be 400, got ${r.status}`);
    assert.equal(r.json.error, 'unsupported request target');
  }
});

// ── HTTP-09 · same-origin gate on state-changing requests ───────────────────

const CHANGE = { changeId: 'c-0001', source: 'current', kind: 'task', id: 't-1', base: 0,
  body: { title: 'dummy', project: 'p', status: 'todo', priority: 'mid', note: '' } };

test('HTTP-09 origin and change-header violations are 403 and reach no writer', async () => {
  const context = await freshContext();
  const before = await slotCount(context);
  const cases = [
    ['missing Origin', writeHeaders({ origin: undefined })],
    ['foreign Origin', writeHeaders({ origin: 'http://evil.example' })],
    ['loopback Origin on another port', writeHeaders({ origin: 'http://127.0.0.1:9999' })],
    ['missing X-Aigentry', writeHeaders({ 'x-aigentry': undefined })],
    ['wrong X-Aigentry', writeHeaders({ 'x-aigentry': '0' })],
    ['cross-site hint', writeHeaders({ 'sec-fetch-site': 'cross-site' })],
    ['same-site hint', writeHeaders({ 'sec-fetch-site': 'same-site' })]
  ];
  for (const [label, headers] of cases) {
    const r = await call(context, { method: 'POST', url: '/api/change', headers, body: CHANGE });
    assert.equal(r.status, 403, `${label} must be 403, got ${r.status} ${r.body}`);
    assert.equal(typeof r.json.error, 'string', `${label} body must be { error }`);
  }
  const after = await slotCount(context);
  assert.deepEqual(
    { slots: after.slots, records: after.records },
    { slots: before.slots, records: before.records },
    'a refused change must not reach the writer — slot/record counts must be unchanged'
  );
});

test('HTTP-09 accepted Sec-Fetch-Site hints pass the gate', async () => {
  for (const site of ['same-origin', 'none', undefined]) {
    const context = await freshContext();
    const r = await call(context, {
      method: 'POST', url: '/api/change',
      headers: writeHeaders({ 'sec-fetch-site': site }),
      body: { ...CHANGE, changeId: `c-site-${site}` }
    });
    assert.equal(r.status, 200, `site=${site} should pass, got ${r.status} ${r.body}`);
  }
});

test('HTTP-09 body parse failure is distinct from an origin refusal', async () => {
  const context = await freshContext();
  const malformed = [
    ['invalid json', 'not json at all'],
    ['json array', '[1,2,3]'],
    ['json string', '"a string"'],
    ['json null', 'null'],
    ['json number', '42'],
    ['empty body', '']
  ];
  for (const [label, body] of malformed) {
    const r = await call(context, { method: 'POST', url: '/api/change', headers: writeHeaders(), body });
    assert.notEqual(r.status, 403, `${label} must not be reported as an origin refusal`);
    assert.ok(r.status === 400 || r.status === 422,
      `${label} expected a body-level 4xx, got ${r.status} ${r.body}`);
    assert.equal(typeof r.json.error, 'string');
  }
  const after = await slotCount(context);
  assert.equal(after.slots, 0, 'malformed bodies must not create slots');
});

test('HTTP-09 a non-JSON Content-Type is refused with 415', async () => {
  const context = await freshContext();
  for (const type of ['text/plain', 'application/x-www-form-urlencoded', undefined]) {
    const r = await call(context, {
      method: 'POST', url: '/api/change',
      headers: writeHeaders({ 'content-type': type }), body: CHANGE
    });
    assert.equal(r.status, 415, `content-type ${type} expected 415, got ${r.status}`);
  }
  // a charset parameter is still JSON
  const ok = await call(context, {
    method: 'POST', url: '/api/change',
    headers: writeHeaders({ 'content-type': 'application/json; charset=utf-8' }), body: CHANGE
  });
  assert.equal(ok.status, 200, `charset parameter should be accepted, got ${ok.status} ${ok.body}`);
});

// ── HTTP-10 · unknown paths, method refusal, error shape ────────────────────

test('HTTP-10 unknown ordinary paths are 404 with an { error } body', async () => {
  const context = await freshContext();
  for (const url of ['/api/nope', '/api/', '/nope', '/api/state/extra', '/API/STATE',
    '/api/state?x=1&y=2'.replace('?x=1&y=2', '/'), '/.well-known/x']) {
    const r = await call(context, { url, headers: readHeaders() });
    assert.equal(r.status, 404, `${url} expected 404, got ${r.status}`);
    assert.deepEqual(Object.keys(r.json), ['error'], `${url} body must be exactly { error }`);
  }
});

test('HTTP-10 method refusal yields 405 with Allow and performs no write', async () => {
  const context = await freshContext();
  const before = await slotCount(context);
  const cases = [
    ['/api/state', 'POST'], ['/api/state', 'DELETE'], ['/api/state', 'PUT'],
    ['/api/session-state', 'POST'], ['/api/terminal', 'POST'], ['/api/terminal', 'HEAD'],
    ['/api/change', 'GET'], ['/api/change', 'PUT'], ['/api/change', 'DELETE'],
    ['/api/resolve', 'GET'], ['/api/session', 'GET']
  ];
  for (const [url, method] of cases) {
    const r = await call(context, { method, url, headers: writeHeaders() });
    assert.equal(r.status, 405, `${method} ${url} expected 405, got ${r.status} ${r.body}`);
    assert.ok(r.res.getHeader('allow'), `${method} ${url} must carry an Allow header`);
  }
  const after = await slotCount(context);
  assert.equal(after.slots, before.slots, 'a 405 must not write');
});

test('HTTP-10 every non-2xx body is JSON { error: string }', async () => {
  const context = await freshContext();
  const probes = [
    { url: '/api/nope', headers: readHeaders() },                       // 404
    { url: '/api/state', headers: {} },                                 // 400
    { url: '/api/state', headers: { host: 'example.com' } },            // 421
    { method: 'POST', url: '/api/state', headers: writeHeaders() },     // 405
    { method: 'POST', url: '/api/change', headers: writeHeaders({ origin: 'http://x.example' }) } // 403
  ];
  for (const probe of probes) {
    const r = await call(context, probe);
    assert.ok(r.status >= 400, `expected an error status, got ${r.status}`);
    assert.match(r.res.getHeader('content-type') ?? '', /application\/json/);
    assert.equal(typeof r.json?.error, 'string', `body was ${r.body}`);
    assert.deepEqual(Object.keys(r.json), ['error']);
  }
});

test('HTTP-10 security base headers are present on responses', async () => {
  const context = await freshContext();
  const r = await call(context, { url: '/api/state', headers: readHeaders() });
  assert.equal(r.status, 200);
  assert.match(r.res.getHeader('content-security-policy'), /default-src 'self'/);
  assert.equal(r.res.getHeader('x-content-type-options'), 'nosniff');
  assert.equal(r.res.getHeader('referrer-policy'), 'no-referrer');
  assert.equal(r.res.getHeader('cache-control'), 'no-store');
});

// ── HTTP-01 · GET /api/terminal ─────────────────────────────────────────────

test('HTTP-01 terminal observation is served on GET and refuses bad origin/site hints', async () => {
  const context = await freshContext();
  const ok = await call(context, { url: '/api/terminal', headers: readHeaders() });
  assert.equal(ok.status, 200, ok.body);
  assert.equal(typeof ok.json.family, 'string', 'terminal observation must report a family');
  assert.equal(ok.json.origin, 'server', 'this server observes itself as origin=server');

  for (const headers of [
    readHeaders({ origin: 'http://evil.example' }),
    readHeaders({ 'sec-fetch-site': 'cross-site' }),
    readHeaders({ 'sec-fetch-site': 'same-site' })
  ]) {
    const r = await call(context, { url: '/api/terminal', headers });
    assert.equal(r.status, 403, `expected 403, got ${r.status} ${r.body}`);
  }
  // A matching Origin is accepted; an absent one is also accepted on a read.
  const matched = await call(context, { url: '/api/terminal', headers: readHeaders({ origin: ORIGIN }) });
  assert.equal(matched.status, 200);
});

// ── HTTP-02 · GET/HEAD /api/state ───────────────────────────────────────────

test('HTTP-02 GET /api/state reports the documented keys at schemaVersion 1', async () => {
  const context = await freshContext();
  const r = await call(context, { url: '/api/state', headers: readHeaders() });
  assert.equal(r.status, 200, r.body);
  assert.equal(r.json.schemaVersion, 1);
  for (const key of ['slots', 'records', 'conflicts', 'sessions', 'hosts', 'devices',
    'capabilities', 'storeId']) {
    assert.ok(key in r.json, `/api/state must expose \`${key}\``);
  }
  // MEASURED: `slots` is a COUNT (store.mjs:990 `slots: state.next - 1`), not a
  // list. S4 names it among the keys without stating its type; the count is the
  // authoritative reading. `records` and `conflicts` are lists.
  assert.equal(typeof r.json.slots, 'number', '`slots` is the published slot count');
  assert.equal(r.json.slots, 0, 'a fresh synthetic store has published no slot');
  assert.ok(Array.isArray(r.json.records));
  assert.ok(Array.isArray(r.json.conflicts), 'conflicts must be a list of unresolved conflicts');
  assert.equal(typeof r.json.storeId, 'string');
  // An ordinary (non-desktop) server must not advertise the desktop-only field.
  assert.ok(!('desktopEditor' in r.json),
    'desktopEditor is a desktop-only field and must be absent on an ordinary server');
});

test('HTTP-02 HEAD /api/state sends no body but the same status', async () => {
  const context = await freshContext();
  const head = await call(context, { method: 'HEAD', url: '/api/state', headers: readHeaders() });
  assert.equal(head.status, 200);
  assert.equal(head.body, '', 'HEAD must not carry a body');
  const get = await call(context, { url: '/api/state', headers: readHeaders() });
  assert.equal(Number(head.res.getHeader('content-length')),
    Buffer.byteLength(get.body), 'HEAD Content-Length should describe the GET body');
});

// ── HTTP-03 · GET/HEAD /api/session-state, no provider installed ────────────

test('HTTP-03 with no provider the surface is closed and invents nothing', async () => {
  const context = await freshContext();
  const r = await call(context, { url: '/api/session-state', headers: readHeaders() });
  assert.equal(r.status, 200, r.body);
  assert.deepEqual(Object.keys(r.json).sort(), ['capabilities', 'hosts', 'sessions']);
  assert.deepEqual(r.json.sessions, [], 'no provider must mean no fabricated session');
  assert.deepEqual(r.json.hosts, [], 'no provider must mean no fabricated host');
  assert.equal(r.json.capabilities.sessions, false, 'capabilities.sessions must be false');

  const head = await call(context, { method: 'HEAD', url: '/api/session-state', headers: readHeaders() });
  assert.equal(head.status, 200);
  assert.equal(head.body, '');
});

test('HTTP-03 the closed session surface agrees with /api/state', async () => {
  const context = await freshContext();
  const state = await call(context, { url: '/api/state', headers: readHeaders() });
  assert.deepEqual(state.json.sessions, []);
  assert.deepEqual(state.json.hosts, []);
  assert.deepEqual(state.json.devices, [], 'devices must be empty with no provider');
  assert.equal(state.json.capabilities.sessions, false);
});

// ── HTTP-04 / B07-N · POST /api/change, receipt and idempotent replay ───────

const task = (over = {}) => ({
  changeId: 'c-task-1', source: 'current', kind: 'task', id: 't-1', base: 0,
  body: { title: 'dummy task', project: 'dummy', status: 'todo', priority: 'mid', note: '' },
  ...over
});

const post = (context, url, body, headers = writeHeaders()) =>
  call(context, { method: 'POST', url, headers, body });

test('HTTP-04 a valid new task change returns a receipt with the documented fields', async () => {
  const context = await freshContext();
  const r = await post(context, '/api/change', task());
  assert.equal(r.status, 200, r.body);
  assert.ok(r.json.receipt, 'response must carry a receipt');
  const receipt = r.json.receipt;
  for (const key of ['changeId', 'source', 'kind', 'id', 'base', 'status', 'revision',
    'head', 'slot', 'digest', 'durable']) {
    assert.ok(key in receipt, `receipt must expose \`${key}\``);
  }
  assert.equal(receipt.changeId, 'c-task-1');
  assert.equal(receipt.source, 'current');
  assert.equal(receipt.kind, 'task');
  assert.equal(receipt.durable, true, 'a returned receipt must follow durable commit');
  evidence.modelled('HTTP-04 receipt says durable');
  assert.ok(!receipt.duplicate, 'a first application is not a duplicate');
  assert.equal((await slotCount(context)).slots, 1, 'exactly one slot is published');
});

test('B07-N identical retry reuses the slot, duplicates the receipt, adds no record', async () => {
  const context = await freshContext();
  const first = await post(context, '/api/change', task());
  assert.equal(first.status, 200, first.body);
  const afterFirst = await slotCount(context);

  const retry = await post(context, '/api/change', task());
  assert.equal(retry.status, 200, `identical retry must succeed, got ${retry.status} ${retry.body}`);
  const afterRetry = await slotCount(context);

  assert.equal(retry.json.receipt.slot, first.json.receipt.slot, 'the retry must reuse the slot');
  assert.equal(retry.json.receipt.digest, first.json.receipt.digest, 'same content, same digest');
  assert.equal(retry.json.receipt.duplicate, true, 'the replay must be flagged duplicate');
  assert.deepEqual(afterRetry, afterFirst, 'an identical retry must add neither slot nor record');
  assert.equal(afterRetry.records, 1, 'state shows exactly one record');
});

test('HTTP-04 a note change is accepted with its own field set', async () => {
  const context = await freshContext();
  const r = await post(context, '/api/change', {
    changeId: 'c-note-1', source: 'current', kind: 'note', id: 'n-1', base: 0,
    body: { title: 'dummy note', project: 'dummy', body: 'text', tags: '' }
  });
  assert.equal(r.status, 200, r.body);
  assert.equal(r.json.receipt.kind, 'note');
  assert.equal((await slotCount(context)).slots, 1);
});

test('HTTP-04 top-level and body field validation is enforced', async () => {
  const context = await freshContext();
  const before = await slotCount(context);
  const bad = [
    ['unknown source', task({ source: 'nonsense' })],
    ['unknown kind', task({ kind: 'nonsense' })],
    ['missing changeId', (() => { const t = task(); delete t.changeId; return t; })()],
    ['missing id', (() => { const t = task(); delete t.id; return t; })()],
    ['missing base', (() => { const t = task(); delete t.base; return t; })()],
    ['negative base', task({ base: -1 })],
    ['non-integer base', task({ base: 1.5 })],
    ['missing body', (() => { const t = task(); delete t.body; return t; })()],
    ['bad status', task({ body: { title: 'x', project: 'p', status: 'nope', priority: 'mid', note: '' } })],
    ['bad priority', task({ body: { title: 'x', project: 'p', status: 'todo', priority: 'nope', note: '' } })],
    ['extra top-level field', task({ unexpected: 1 })],
    ['task body on note kind', task({ kind: 'note' })]
  ];
  for (const [label, body] of bad) {
    const r = await post(context, '/api/change', body);
    assert.equal(r.status, 400, `${label} expected 400, got ${r.status} ${r.body}`);
    assert.equal(typeof r.json.error, 'string');
  }
  assert.deepEqual(await slotCount(context), before, 'no invalid change may write');
});

test('HTTP-04 the documented status and priority vocabularies are accepted', async () => {
  for (const status of ['todo', 'doing', 'review', 'done']) {
    for (const priority of ['high', 'mid', 'low']) {
      const context = await freshContext();
      const r = await post(context, '/api/change', task({
        changeId: `c-${status}-${priority}`,
        body: { title: 'x', project: 'p', status, priority, note: '' }
      }));
      assert.equal(r.status, 200, `${status}/${priority} should be accepted: ${r.body}`);
    }
  }
});

// ── HTTP-04 / B07-B · same id different content vs stale base ───────────────

test('B07-B same changeId with different content is 409 and writes nothing', async () => {
  const context = await freshContext();
  await post(context, '/api/change', task());
  const before = await slotCount(context);

  const r = await post(context, '/api/change',
    task({ body: { title: 'DIFFERENT', project: 'dummy', status: 'doing', priority: 'high', note: '' } }));
  assert.equal(r.status, 409, `expected 409, got ${r.status} ${r.body}`);
  assert.equal(typeof r.json.error, 'string');
  assert.deepEqual(await slotCount(context), before, 'a 409 replay must not write');
});

test('B07-B a stale base under a new changeId is retained as a conflict, not a 409', async () => {
  const context = await freshContext();
  await post(context, '/api/change', task());
  // A different client writing the same record from the original base 0.
  const stale = await post(context, '/api/change',
    task({ changeId: 'c-task-2', base: 0,
      body: { title: 'concurrent edit', project: 'dummy', status: 'review', priority: 'low', note: '' } }));
  assert.equal(stale.status, 200,
    `a stale base is data to retain, not a protocol error — got ${stale.status} ${stale.body}`);
  assert.notEqual(stale.json.receipt.slot, undefined);

  const after = await slotCount(context);
  assert.equal(after.slots, 2, 'the conflicting change occupies its own slot');
  const conflicts = after.state.conflicts;
  assert.ok(Array.isArray(conflicts) && conflicts.length >= 1,
    'the stale-base change must surface as an unresolved conflict');
  // The two outcomes are genuinely different: 409 wrote nothing, this retained data.
  assert.ok(stale.json.conflict || conflicts.length >= 1,
    'conflict retention must be observable to the client');
});

// ── HTTP-05 · POST /api/resolve ─────────────────────────────────────────────

/** Drive a store into a retained conflict and return the unresolved slot. */
async function withConflict() {
  const context = await freshContext();
  await post(context, '/api/change', task());
  await post(context, '/api/change', task({ changeId: 'c-task-2', base: 0,
    body: { title: 'concurrent', project: 'dummy', status: 'review', priority: 'low', note: '' } }));
  const { state } = await slotCount(context);
  const entry = state.conflicts[0];
  assert.ok(entry, 'fixture precondition: an unresolved conflict must exist');
  // MEASURED (store-api.mjs:391-396): a resolution's `base` must equal the CURRENT
  // revision of the head record, not the original base the conflicting change used.
  // A stale base is refused with 409 'resolution revision changed'.
  const head = state.records.find(row => row.source === entry.source &&
    row.kind === entry.kind && String(row.id) === String(entry.id));
  assert.ok(head, 'fixture precondition: the conflicted record must have a head');
  return { context, slot: entry.slot, entry, base: head.revision };
}

test('HTTP-05 resolve takes a change plus slot and settles the conflict', async () => {
  const { context, slot, base } = await withConflict();
  const r = await post(context, '/api/resolve',
    task({ changeId: 'c-res-1', slot, base,
      body: { title: 'resolved', project: 'dummy', status: 'done', priority: 'mid', note: '' } }));
  assert.equal(r.status, 200, `resolve should succeed, got ${r.status} ${r.body}`);
  assert.ok(r.json.receipt, 'resolve must return a receipt');
  assert.equal(r.json.receipt.slot !== undefined, true);
  const after = await slotCount(context);
  assert.equal(after.state.conflicts.length, 0, 'the resolved slot leaves the unresolved list');
});

test('HTTP-05 a resolution whose target source/kind/id mismatches is 409', async () => {
  // MEASURED ordering: body SHAPE is validated before the slot target is matched,
  // so a mismatched `kind` must still carry a body valid for that kind — otherwise
  // the answer is 400 'body.body is required', not 409. Both are correct and
  // distinct; the shape error is recorded separately below.
  const taskBody = { title: 'x', project: 'dummy', status: 'done', priority: 'mid', note: '' };
  // MEASURED: a note's `tags` is a single-line STRING (store-api.mjs:160
  // requireLine), not an array as a reader might assume from the name.
  const noteBody = { title: 'x', project: 'dummy', body: 'text', tags: '' };
  const cases = [
    [{ kind: 'note' }, noteBody],
    [{ id: 'other-id' }, taskBody],
    [{ source: 'legacy' }, taskBody]
  ];
  for (const [over, body] of cases) {
    const { context, slot, base } = await withConflict();
    const before = await slotCount(context);
    const r = await post(context, '/api/resolve',
      task({ changeId: `c-res-${Object.keys(over)[0]}`, slot, base, ...over, body }));
    assert.equal(r.status, 409,
      `mismatched ${Object.keys(over)[0]} expected 409, got ${r.status} ${r.body}`);
    assert.match(r.json.error, /different record|not a conflict slot/);
    assert.equal((await slotCount(context)).slots, before.slots, 'a 409 resolve must not write');
  }
});

test('HTTP-05 shape validation precedes target matching', async () => {
  const { context, slot, base } = await withConflict();
  const r = await post(context, '/api/resolve',
    task({ changeId: 'c-res-shape', slot, base, kind: 'note',
      body: { title: 'x', project: 'dummy', status: 'done', priority: 'mid', note: '' } }));
  assert.equal(r.status, 400, `a task body under kind=note expected 400, got ${r.status} ${r.body}`);
  assert.equal(r.json.error, 'body.body is required');
});

test('HTTP-05 slot is required and must be a positive conflict slot number', async () => {
  const { context, base } = await withConflict();
  const body = { title: 'x', project: 'dummy', status: 'done', priority: 'mid', note: '' };
  const missing = await post(context, '/api/resolve', task({ changeId: 'c-res-noslot', base, body }));
  assert.equal(missing.status, 400);
  assert.equal(missing.json.error, 'slot is required to resolve a conflict');
  for (const slot of [0, -1, 1.5, '1', null]) {
    const r = await post(context, '/api/resolve', task({ changeId: 'c-res-badslot', slot, base, body }));
    assert.equal(r.status, 400, `slot ${JSON.stringify(slot)} expected 400, got ${r.status}`);
  }
});

test('HTTP-05 a different resolution of an already resolved slot is 409', async () => {
  const { context, slot, base } = await withConflict();
  const first = await post(context, '/api/resolve',
    task({ changeId: 'c-res-a', slot, base,
      body: { title: 'first', project: 'dummy', status: 'done', priority: 'mid', note: '' } }));
  assert.equal(first.status, 200, first.body);

  const second = await post(context, '/api/resolve',
    task({ changeId: 'c-res-b', slot, base,
      body: { title: 'second', project: 'dummy', status: 'todo', priority: 'high', note: '' } }));
  assert.equal(second.status, 409,
    `re-resolving a settled slot differently expected 409, got ${second.status} ${second.body}`);
});

test('HTTP-05 resending the same resolution matches the existing record', async () => {
  const { context, slot, base } = await withConflict();
  const body = { title: 'settled', project: 'dummy', status: 'done', priority: 'mid', note: '' };
  const first = await post(context, '/api/resolve', task({ changeId: 'c-res-same', slot, base, body }));
  assert.equal(first.status, 200, first.body);
  const before = await slotCount(context);

  const again = await post(context, '/api/resolve', task({ changeId: 'c-res-same', slot, base, body }));
  assert.equal(again.status, 200, `an identical resend must succeed, got ${again.status} ${again.body}`);
  assert.equal(again.json.receipt.slot, first.json.receipt.slot, 'same slot');
  assert.equal(again.json.receipt.digest, first.json.receipt.digest, 'same digest');
  assert.deepEqual(await slotCount(context), before, 'an identical resend adds nothing');
});

// ── HTTP-06 · POST /api/sync when no handler is enabled ─────────────────────

test('HTTP-06 an ordinary server with sync disabled treats /api/sync as unregistered', async () => {
  const context = await freshContext();
  assert.equal(context.sync, undefined, 'fixture precondition: no sync handler');
  const r = await post(context, '/api/sync', { any: 'payload' });
  assert.equal(r.status, 404, `sync-disabled must be an unregistered path, got ${r.status} ${r.body}`);
  assert.deepEqual(Object.keys(r.json), ['error']);
  // No device was contacted: there is no handler to contact one with.
  assert.equal((await slotCount(context)).slots, 0, 'a refused sync writes nothing');
});

test('HTTP-06 sync-disabled refuses before body handling, for every method', async () => {
  const context = await freshContext();
  for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
    const r = await call(context, { method, url: '/api/sync', headers: writeHeaders(), body: { a: 1 } });
    assert.equal(r.status, 404, `${method} /api/sync expected 404, got ${r.status}`);
  }
});

// ── HTTP-07 · POST /api/session with the provider absent ────────────────────

test('HTTP-07 with no provider every session action is refused, never simulated', async () => {
  const context = await freshContext();
  const actions = [
    { action: 'create', taskId: 't-1', role: 'coder', cli: 'claude' },
    { action: 'pause', sessionId: 's-1' },
    { action: 'resume', sessionId: 's-1' },
    { action: 'approve', sessionId: 's-1' },
    { action: 'stop', sessionId: 's-1' },
    { action: 'delegate', sessionId: 's-1', taskId: 't-2' }
  ];
  for (const body of actions) {
    const r = await post(context, '/api/session', body);
    assert.equal(r.status, 503,
      `${body.action} with no provider expected 503, got ${r.status} ${r.body}`);
    assert.equal(typeof r.json.error, 'string');
  }
  // The refusal must not have invented a session.
  const state = await call(context, { url: '/api/session-state', headers: readHeaders() });
  assert.deepEqual(state.json.sessions, [], 'a refused action must not create a session');
});

test('HTTP-07 malformed session bodies are refused and never reach a provider', async () => {
  const context = await freshContext();
  const bad = [
    {},
    { action: 'nonsense', sessionId: 's-1' },
    { action: 'create' },                                        // missing required fields
    { action: 'create', taskId: 't-1', role: 'coder', cli: 'claude', sessionId: 's-1' }, // forbidden
    { action: 'pause' },                                         // sessionId required
    { action: 'create', taskId: 't-1', role: 'coder', cli: 'claude', extra: 'field' }
  ];
  for (const body of bad) {
    const r = await post(context, '/api/session', body);
    assert.ok(r.status === 400 || r.status === 503,
      `${JSON.stringify(body)} expected 400/503, got ${r.status} ${r.body}`);
    assert.equal(typeof r.json.error, 'string');
  }
});

// ── B07-R · lost response reconciliation ────────────────────────────────────

test('B07-R a change whose response was lost is recovered by replaying the id', async () => {
  const context = await freshContext();
  // The write completes server-side, then the client never sees the response.
  const first = await post(context, '/api/change', task({ changeId: 'c-lost' }));
  assert.equal(first.status, 200, first.body);
  const committed = await slotCount(context);
  assert.equal(committed.slots, 1);

  // The client reconnects and asks again with the SAME changeId.
  const replay = await post(context, '/api/change', task({ changeId: 'c-lost' }));
  assert.equal(replay.status, 200, `reconciliation must succeed, got ${replay.status} ${replay.body}`);
  assert.equal(replay.json.receipt.slot, first.json.receipt.slot, 'the original slot is returned');
  assert.equal(replay.json.receipt.digest, first.json.receipt.digest);
  assert.equal(replay.json.receipt.duplicate, true, 'the recovered receipt is flagged duplicate');
  assert.deepEqual(await slotCount(context), committed, 'reconciliation adds no slot');
});

test('B07-R a client that disconnects mid-request does not cancel a published change', async () => {
  const context = await freshContext();
  const req = fakeReq({ method: 'POST', url: '/api/change', headers: writeHeaders(),
    body: task({ changeId: 'c-drop' }) });
  const res = fakeRes();
  res.req = req;
  // Response writes fail as they would on a dead socket; the change is already durable.
  res.end = () => { throw new Error('EPIPE: socket closed by peer'); };
  res.write = () => { throw new Error('EPIPE: socket closed by peer'); };
  await createHandler(context)(req, res).catch(() => {});

  const after = await slotCount(context);
  assert.equal(after.slots, 1, 'a published change survives a dead response socket');
  const replay = await post(context, '/api/change', task({ changeId: 'c-drop' }));
  assert.equal(replay.status, 200, replay.body);
  assert.equal(replay.json.receipt.duplicate, true, 'the dropped change is recoverable by id');
  assert.equal((await slotCount(context)).slots, 1, 'no second slot for the same change');
});

// ── Windows only · what the host itself answers, and what the model must refuse ──

if (evidence.onWindows) {
  evidence.platformCases({
    root: () => TEMP_ROOT,
    made: () => openDataStore(path.join(TEMP_ROOT, 'native-store')).root,
  });

  evidence.receiptCase(async () => {
    const context = await freshContext();
    return async () => (await post(context, '/api/change', task())).json.receipt;
  });

  evidence.nativeCase('the captured data store as it is does not open', async (native) => {
    const asItIs = await import(pathToFileURL(path.join(FIXTURE, 'apps/server/store-api.mjs')).href);
    const root = path.join(ownedTemp('as-it-is'), 'root');
    native('as it is: data root refused without a numeric owner', () =>
      assert.throws(() => asItIs.openDataStore(root), /getuid is not a function/));
    native('as it is: nothing is stored', () => assert.deepEqual(fs.readdirSync(root), []));
  });

  evidence.modelCase('a data root with a foreign owner or a loose mode is refused', (modelled) => {
    const parent = ownedTemp('control');
    const foreign = path.join(parent, 'foreign');
    asOtherUser(() => fs.mkdirSync(foreign, { mode: 0o700 }));
    modelled('control: foreign owner refused', () =>
      assert.throws(() => openDataStore(foreign), /data root has a foreign owner/));
    const loose = path.join(parent, 'loose');
    fs.mkdirSync(loose, { mode: 0o750 });
    modelled('control: loose mode refused', () =>
      assert.throws(() => openDataStore(loose), /data root must be private/));
  });

  evidence.close();
}
