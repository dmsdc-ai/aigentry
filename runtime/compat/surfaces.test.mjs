// Characterization tests for the staged v6 surfaces.
// Runs offline with `node --test`. Sources are read-only; AIGENTRY_SURFACE_FIXTURE
// must point at the staged input root (contains logger/, ptymcp/, work/).
// No ports are opened, no real HOME is read, no service is started.
import nodeTest from 'node:test';
import assert from 'node:assert/strict';
import * as os from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { asOtherUser, capturedTree, fs } from './support/legacy-posix.mjs';
import { windowsEvidence } from './support/windows-evidence.mjs';

// On Windows only the store-api cases load a module that is bound to the POSIX model.
const STORE_API_CASES = /^B07(-04|-N|-B| a reserved) /;
const evidence = windowsEvidence('surfaces', nodeTest, name => STORE_API_CASES.test(name));
const { test } = evidence; // node:test itself, except on Windows

const FIX = process.env.AIGENTRY_SURFACE_FIXTURE;
assert.ok(FIX && fs.existsSync(FIX), 'AIGENTRY_SURFACE_FIXTURE must point at the staged input root');
const src = (rel) => pathToFileURL(join(FIX, rel)).href;

// Isolated scratch root; realpath because macOS TMPDIR is reached through a symlink
// and the store refuses a root that is.
const TMP = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), 'surfaces-')));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
const scratch = (name) => { const d = join(TMP, name); fs.mkdirSync(d, { recursive: true, mode: 0o700 }); return d; };

const ndjson = (dir, emitter, date, events) =>
  fs.writeFileSync(join(dir, `${emitter}-${date}.ndjson`),
    events.map((e) => JSON.stringify(e)).join('\n') + '\n');
const event = (kind, role, at) => ({ kind, role, emitted_at: at, payload: { n: 1 } });

// ── B05 · Logger SDK (S2: query(opts) is synchronous {rows, matched, scanned}) ──

const { query } = await import(src('logger/dist/query.js'));

test('B05-N query returns the sync triple without await, per synthetic root', () => {
  const a = scratch('logger-a/telemetry');
  const b = scratch('logger-b/telemetry');
  ndjson(a, 'alpha', '2026-12-19', [event('run', 'tester', '2026-12-19T01:00:00.000Z'),
    event('run', 'coder', '2026-12-19T02:00:00.000Z')]);
  ndjson(b, 'beta', '2026-12-19', [event('run', 'tester', '2026-12-19T03:00:00.000Z')]);

  const ra = query({ baseDir: a });
  assert.equal(types_isPromise(ra), false);
  assert.deepEqual(Object.keys(ra).sort(), ['matched', 'rows', 'scanned']);
  assert.equal(ra.matched, 2);
  assert.equal(ra.scanned, 2);
  assert.equal(ra.rows.length, 2);

  // Two independent roots do not mix: each call sees only its own baseDir.
  const rb = query({ baseDir: b });
  assert.equal(rb.matched, 1);
  assert.equal(rb.rows[0].role, 'tester');
  assert.equal(query({ baseDir: a, role: 'coder' }).matched, 1);
});

function types_isPromise(v) { return typeof v?.then === 'function'; }

test('B05-B missing and empty roots give the same sync shape, zeroed', () => {
  const empty = scratch('logger-empty/telemetry');
  for (const dir of [empty, join(TMP, 'logger-absent', 'telemetry')]) {
    const r = query({ baseDir: dir });
    assert.deepEqual(r, { rows: [], matched: 0, scanned: 0 });
  }
});

test('B05-X staged dist is a subset: the barrel entry point fails to load', async () => {
  // Characterizes the fixture, not the product: index.js re-exports emit/schema/cli,
  // which are not staged, so `.` is unusable while `./query` is usable.
  await assert.rejects(() => import(src('logger/dist/index.js')),
    (e) => e.code === 'ERR_MODULE_NOT_FOUND');
});

test('B05 scanned counts rows read, matched counts rows kept (filter is not a scan)', () => {
  const d = scratch('logger-filter/telemetry');
  ndjson(d, 'alpha', '2026-12-19', [event('run', 'tester', '2026-12-19T01:00:00.000Z'),
    event('stop', 'tester', '2026-12-19T02:00:00.000Z')]);
  const r = query({ baseDir: d, kind: 'run' });
  assert.equal(r.scanned, 2);
  assert.equal(r.matched, 1);
});

// ── B07 · Workbench HTTP boundary (S4 HTTP-04, HTTP-08, HTTP-09, HTTP-10) ──

const http = await import(src('work/apps/server/http.mjs'));

/** Inert request: headers plus a body stream. Never bound to a socket. */
const inertReq = (headers = {}, body = '') => ({
  headers,
  async *[Symbol.asyncIterator]() { if (body !== '') yield Buffer.from(body, 'utf8'); },
});

test('B07-X Host guard: absent 400, foreign authority 421, bare name only on port 80', () => {
  assert.deepEqual(http.allowedAuthorities(7777), ['127.0.0.1:7777', 'localhost:7777', '[::1]:7777']);
  assert.ok(http.allowedAuthorities(80).includes('localhost'));
  assert.equal(http.requireOrigin(inertReq({ host: 'LOCALHOST:7777' }), 7777), 'http://localhost:7777');
  assert.throws(() => http.requireOrigin(inertReq({}), 7777), (e) => e.status === 400);
  assert.throws(() => http.requireOrigin(inertReq({ host: 'evil.test:7777' }), 7777), (e) => e.status === 421);
  assert.throws(() => http.requireOrigin(inertReq({ host: '127.0.0.1:7778' }), 7777), (e) => e.status === 421);
});

test('B07-X change guard: origin, X-Aigentry and Sec-Fetch-Site each refuse with 403', () => {
  const origin = 'http://127.0.0.1:7777';
  const ok = { origin, 'x-aigentry': '1' };
  assert.equal(http.requireSameOrigin(inertReq(ok), origin), undefined);
  assert.equal(http.requireSameOrigin(inertReq({ ...ok, 'sec-fetch-site': 'none' }), origin), undefined);
  for (const h of [{ ...ok, origin: 'http://evil.test' }, { origin }, { ...ok, 'x-aigentry': '2' },
    { ...ok, 'sec-fetch-site': 'cross-site' }]) {
    assert.throws(() => http.requireSameOrigin(inertReq(h), origin), (e) => e.status === 403);
  }
});

test('B07 loopback peer test accepts 127.0.0.0/8 and ::1 only', () => {
  for (const a of ['127.0.0.1', '127.9.9.9', '::1', '::ffff:127.0.0.1']) assert.equal(http.isLoopbackAddress(a), true);
  for (const a of ['192.168.0.1', '::2', '', undefined]) assert.equal(http.isLoopbackAddress(a), false);
});

test('B07 body reader: 415 / 400 / 413 are distinct, object required', async () => {
  const json = { 'content-type': 'application/json' };
  assert.deepEqual(await http.readJsonObject(inertReq(json, '{"a":1}')), { a: 1 });
  const rejects = (req, status) => assert.rejects(() => http.readJsonObject(req), (e) => e.status === status);
  await rejects(inertReq({ 'content-type': 'text/plain' }, '{}'), 415);
  await rejects(inertReq(json, ''), 400);
  await rejects(inertReq(json, '{nope'), 400);
  await rejects(inertReq(json, '[1,2]'), 400);
  await rejects(inertReq(json, 'null'), 400);
  await rejects(inertReq({ ...json, 'content-length': String(http.MAX_BODY_BYTES + 1) }, '{}'), 413);
  await rejects(inertReq(json, 'x'.repeat(http.MAX_BODY_BYTES + 1)), 413);
});

test('B07-10 error body is always { error } and HEAD carries no payload', () => {
  const calls = [];
  const res = { req: { method: 'HEAD' }, writeHead: (s, h) => calls.push([s, h]), end: (p) => calls.push(['end', p]) };
  http.sendError(res, 404, 'not found');
  assert.equal(calls[0][0], 404);
  assert.equal(calls[0][1]['Content-Length'], Buffer.byteLength('{"error":"not found"}'));
  assert.equal(calls[0][1]['Cache-Control'], 'no-store');
  assert.equal(calls[1][1], undefined, 'HEAD must end without a body');
});

// ── B07 · store-api request validation and receipt replay (S4 HTTP-04, store receipt) ──

const workUrl = capturedTree(join(FIX, 'work'),
  ['apps/server/store-api.mjs', 'modules/tasks/store.mjs'], ['apps/server/http.mjs']);
const api = await import(workUrl('apps/server/store-api.mjs'));

const taskChange = (over = {}) => ({
  changeId: 'c-1', source: 'current', kind: 'task', id: '12', base: 0,
  body: { title: 'synthetic', project: 'p', status: 'todo', priority: 'mid', note: '' }, ...over,
});

test('B07-04 validateChange enforces the documented top-level and task body contract', () => {
  assert.deepEqual(api.validateChange(taskChange()), taskChange());
  const bad = (over, re) => assert.throws(() => api.validateChange(taskChange(over)),
    (e) => e.status === 400 && re.test(e.message), `${JSON.stringify(over)}`);
  bad({ extra: 1 }, /unknown field extra/);
  bad({ changeId: 'has space' }, /changeId/);
  bad({ source: 'other' }, /source must be/);
  bad({ kind: 'blob' }, /kind must be/);
  bad({ id: 'Upper' }, /id must be/);
  bad({ base: -1 }, /base must be/);
  bad({ body: { ...taskChange().body, status: 'wip' } }, /status/);
  bad({ body: { ...taskChange().body, title: '  ' } }, /title must not be empty/);
  // Observed asymmetry: a stray TOP-LEVEL field is refused, a stray BODY field is kept
  // verbatim. validateBody checks required fields and shape safety, not a key whitelist.
  assert.equal(api.validateChange(taskChange({ body: { ...taskChange().body, extra: 1 } })).body.extra, 1);
  // The shape guard still applies inside the body.
  bad({ body: { ...taskChange().body, note: 'a\u0000b' } }, /note/);
});

test('B07-N replay of one change yields one record, one slot, a duplicate receipt', () => {
  const editor = api.openDataStore(join(TMP, 'work-store'));
  const first = api.applyChange(editor, taskChange());
  assert.equal(first.conflict, false);
  assert.equal(first.receipt.status, 'applied');
  assert.equal(first.receipt.duplicate, false);
  assert.equal(first.receipt.base, 0);
  assert.equal(first.receipt.revision, 1);

  const replay = api.applyChange(editor, taskChange());
  assert.equal(replay.receipt.duplicate, true);
  assert.equal(replay.receipt.slot, first.receipt.slot);
  assert.equal(replay.receipt.digest, first.receipt.digest);

  const view = { sessions: false, hosts: [], devices: [], capabilities: {} };
  const state = api.buildState(editor, view);
  assert.equal(state.schemaVersion, 1);
  assert.equal(state.records.length, 1);
  assert.equal(state.slots, first.receipt.slot);
  assert.equal(state.sessions, false);
  assert.match(state.storeId, /^[0-9a-f]{32}$/);
});

test('B07-B same changeId with different content is 409; the store gains no slot', () => {
  const editor = api.openDataStore(join(TMP, 'work-409'));
  const before = api.applyChange(editor, taskChange()).receipt.slot;
  assert.throws(() => api.applyChange(editor, taskChange({ body: { ...taskChange().body, title: 'other' } })),
    (e) => e.status === 409 && /Replay of changeId/.test(e.message));
  assert.equal(api.buildState(editor, { sessions: false, hosts: [], devices: [], capabilities: {} }).slots, before);
});

test('B07 a reserved r<slot>. changeId is refused before the store is touched', () => {
  const editor = api.openDataStore(join(TMP, 'work-reserved'));
  assert.throws(() => api.applyChange(editor, taskChange({ changeId: 'r1.x' })), (e) => e.status === 400);
  assert.equal(api.buildState(editor, { sessions: false, hosts: [], devices: [], capabilities: {} }).slots, 0);
});

// ── B04 · Telepty MCP tool registry (S3) ──
// Runtime limit: the staged fixture is mcp-server/index.mjs alone, with no
// node_modules and no ../src. Importing it cannot work, so the tool contract is
// characterized statically from the server.tool(...) registrations in the source.

// `ptymcp/` is withheld from the public tree (fixtures/NOTICE.md): no LICENSE
// text at its root and publishing it is the user's open decision. The four B04
// cases below read those bytes, so from the public tree they are NOT RUNNABLE.
// They are named with that reason and never counted as a pass; stage the tree
// yourself and they run unchanged.
const mcpPath = join(FIX, 'ptymcp/mcp-server/index.mjs');
const B04 = fs.existsSync(mcpPath)
  ? {}
  : { skip: 'not runnable from the public tree: fixture withheld — fixtures/ptymcp' };
const mcpSource = B04.skip ? '' : fs.readFileSync(mcpPath, 'utf8');

/** Tool name -> argument-schema text, read from each server.tool( registration. */
function registeredTools(text) {
  const tools = new Map();
  const re = /server\.tool\(\s*"([a-z_]+)"\s*,/g;
  for (let m; (m = re.exec(text));) {
    const rest = text.slice(m.index + m[0].length);
    const open = rest.indexOf('{');
    let depth = 0, end = -1;
    for (let i = open; i < rest.length; i += 1) {
      if (rest[i] === '{') depth += 1;
      else if (rest[i] === '}' && --depth === 0) { end = i; break; }
    }
    tools.set(m[1], rest.slice(open, end + 1));
  }
  return tools;
}

/** A field is required when its schema chain carries neither .optional() nor .default(). */
const fieldsOf = (schema) => [...schema.matchAll(/(\w+):\s*z\.([^\n]*)/g)]
  .map(([, name, chain]) => ({ name, required: !/\.optional\(\)|\.default\(/.test(chain) }));
const required = (schema) => fieldsOf(schema).filter((f) => f.required).map((f) => f.name).sort();
const optional = (schema) => fieldsOf(schema).filter((f) => !f.required).map((f) => f.name).sort();

test('B04-CH staged MCP server registers exactly the S3 tool names', B04, () => {
  assert.deepEqual([...registeredTools(mcpSource).keys()].sort(), [
    'telepty_diagnose_session', 'telepty_inject_session',
    'telepty_list_sessions', 'telepty_session_status',
  ]);
});

test('B04-X required and optional fields match the S3 table per tool', B04, () => {
  const t = registeredTools(mcpSource);
  assert.deepEqual(required(t.get('telepty_list_sessions')), []);
  assert.deepEqual(required(t.get('telepty_session_status')), ['session_id']);
  assert.deepEqual(required(t.get('telepty_inject_session')), ['session_id', 'text']);
  assert.deepEqual(optional(t.get('telepty_inject_session')), ['from', 'no_enter']);
  assert.deepEqual(required(t.get('telepty_diagnose_session')), ['machine_id', 'target']);
  assert.deepEqual(optional(t.get('telepty_diagnose_session')),
    ['inject_id', 'process_state', 'session_epoch', 'tcp_probe']);
});

test('B04 stdout stays protocol-only: no bare console.log in the server source', B04, () => {
  assert.equal(/^\s*console\.log\(/m.test(mcpSource), false);
});

test('B04 runtime limit: the staged fixture cannot be loaded (no SDK, no ../src)', B04, async () => {
  await assert.rejects(() => import(pathToFileURL(mcpPath).href), (e) => e.code === 'ERR_MODULE_NOT_FOUND');
});

// ── Windows only · what the host itself answers, and what the model must refuse ──

if (evidence.onWindows) {
  evidence.platformCases({
    root: () => TMP,
    made: () => api.openDataStore(join(TMP, 'native-store')).root,
  });

  evidence.nativeCase('the captured data store as it is does not open', async (native) => {
    const asItIs = await import(src('work/apps/server/store-api.mjs'));
    const root = join(TMP, 'as-it-is');
    native('as it is: data root refused without a numeric owner', () =>
      assert.throws(() => asItIs.openDataStore(root), /getuid is not a function/));
    native('as it is: nothing is stored', () => assert.deepEqual(fs.readdirSync(root), []));
  });

  evidence.modelCase('a data root with a foreign owner or a loose mode is refused', (modelled) => {
    const foreign = join(TMP, 'control-foreign');
    asOtherUser(() => fs.mkdirSync(foreign, { mode: 0o700 }));
    modelled('control: foreign owner refused', () =>
      assert.throws(() => api.openDataStore(foreign), /data root has a foreign owner/));
    const loose = join(TMP, 'control-loose');
    fs.mkdirSync(loose, { mode: 0o750 });
    modelled('control: loose mode refused', () =>
      assert.throws(() => api.openDataStore(loose), /data root must be private/));
  });

  evidence.close();
}
