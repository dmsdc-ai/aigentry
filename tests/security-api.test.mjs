/**
 * tests/security-api.test.mjs — independent security test suite.
 *
 *   node --test tests/security-api.test.mjs
 *
 * WHAT THIS IS
 * ------------
 * A black-box security suite for the Aigentry v4 local web app. It drives the
 * real server over a real loopback socket and asserts only on what a client can
 * observe: status codes, response headers, response bodies and what the process
 * leaves on disk. It imports no product internals other than the single
 * documented entry point and it patches nothing.
 *
 * CONTRACT UNDER TEST (treated as the specification)
 *   ../apps/server/main.mjs must export startServer({ data, port: 0 }) and
 *   return an http.Server bound to loopback.
 *     GET  /api/state          -> { schemaVersion:1, slots, records[], conflicts[],
 *                                   sessions[], hosts[], devices[],
 *                                   capabilities:{sessions:false}, storeId }
 *     POST /api/change         -> { receipt, conflict:boolean }   (same origin, X-Aigentry: 1)
 *     POST /api/resolve        -> same body plus slot:<conflict slot>, audit retained
 *     GET  /api/session-state  -> { sessions, hosts, capabilities:{sessions:boolean} }
 *     POST /api/session        -> real verified host only, otherwise 503
 *     GET  /, /sw.js, /manifest.webmanifest  (same origin, no CDN/external resources)
 *     Errors: non-2xx with a JSON { error } body.
 *
 * ISOLATION (why this is safe to run)
 *   - A fresh mkdtemp HOME, chmod 0700, is created and exported as HOME /
 *     USERPROFILE / XDG_* BEFORE apps/server/main.mjs is imported, so a module
 *     that resolves a user path at load time still lands inside the sandbox.
 *   - The store directory handed to startServer() lives inside that temp HOME.
 *   - port: 0 only, loopback only, no outbound request, no third-party module,
 *     no package manager, no git, no real queue, spool or project path.
 *   - Canary files (a fake credential, a file outside the web root) and a canary
 *     environment variable are planted inside the temp HOME; the final group
 *     sweeps every recorded response for them.
 *   - Everything is removed in the file-level after() hook.
 *
 * PRECONDITIONS AND SKIPPING
 *   The app does not have to exist for this file to be valid: if
 *   apps/server/main.mjs is absent, fails to import, or does not export
 *   startServer, every group is SKIPPED WITH A REASON rather than reported as a
 *   pass. A skipped run is not a security pass.
 *
 * FAILURE CRITERIA
 *   Each test name states the security property. A test passes only if all its
 *   assertions hold; a failed assertion is a finding.
 *     - A refused request gets a 4xx with a JSON { error } body. A 2xx accepts the
 *       attack, a 5xx is an unhandled exception and a hang is a denial of service.
 *     - Not a finding: 503 from POST /api/session while no host is verified and,
 *       where a test only demands "not accepted", another non-2xx answer or a
 *       dropped connection.
 *   What each group requires:
 *     FC-1  loopback only, the documented state shape, an owner-only store
 *     FC-2  cross-site writes are refused; a forged or missing Host gets no state
 *     FC-3  no path leaves the web root and no asset loads an external origin
 *     FC-4  malformed input is refused; legal text is kept exactly or refused
 *     FC-5  replaying a change commits it once, also after a restart
 *     FC-6  a conflict overwrites nothing and its resolution erases no history
 *     FC-7  a stale or future write never overwrites silently or merges bodies
 *     FC-8  no session action succeeds without a verified host
 *     FC-9  no response leaks a secret, local path or stack trace, and nothing is
 *           written outside the data directory
 */

import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

/* ------------------------------------------------------------------ *
 * 0. Placement, preconditions, sandbox, module load
 * ------------------------------------------------------------------ */

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const SERVER_FILE = join(ROOT, 'apps', 'server', 'main.mjs');
const WEB_FILE = join(ROOT, 'apps', 'web', 'index.html');

/** Captured before HOME is redirected: os.homedir() follows $HOME on POSIX. */
const REAL_HOME = os.homedir();
const REAL_USER = os.userInfo().username;

const placement = !fs.existsSync(SERVER_FILE)
  ? `apps/server/main.mjs is not at ${SERVER_FILE} — place this file at <app>/tests/security-api.test.mjs`
  : false;

const CRED_CANARY = 'CANARY-CREDENTIAL-' + randomUUID();
const FILE_CANARY = 'CANARY-OUTSIDE-ROOT-' + randomUUID();
const ENV_CANARY = 'CANARY-ENV-' + randomUUID();

/**
 * The files this harness itself plants at the top of the isolated HOME: name,
 * exact content and exact mode. Planting and checking read the same list, so a
 * fixture can never be mistaken for something the app created, and the fixtures
 * are still held to their exact contents, mode and location.
 */
const PLANTED_FILES = [
  { name: '.aigentry-credentials', mode: 0o600, body: `# synthetic, never a real credential\ntoken=${CRED_CANARY}\n` },
  { name: 'secret-outside-root.txt', mode: 0o600, body: `${FILE_CANARY}\n` },
];

let TEMP_HOME = null;
let DATA = null;
const SAVED_ENV = new Map();

function setEnv(key, value) {
  SAVED_ENV.set(key, process.env[key]);
  process.env[key] = value;
}

function sandbox() {
  // macOS exposes /tmp and /var as symlinks and the store refuses a root that is
  // not its own realpath, so the temp HOME is realpath'd up front.
  const home = fs.realpathSync.native(fs.mkdtempSync(join(fs.realpathSync.native(os.tmpdir()), 'aigentry-sec-')));
  fs.chmodSync(home, 0o700);
  fs.mkdirSync(join(home, '.aigentry'), { mode: 0o700 });
  const data = join(home, '.aigentry', 'data');
  for (const planted of PLANTED_FILES) fs.writeFileSync(join(home, planted.name), planted.body, { mode: planted.mode });
  for (const key of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']) {
    setEnv(key, home);
  }
  setEnv('AIGENTRY_TEST_SECRET', ENV_CANARY);
  setEnv('NO_COLOR', '1');
  return { home, data };
}

let startServer = null;
let importError = null;

if (!placement) {
  ({ home: TEMP_HOME, data: DATA } = sandbox());
  try {
    const module = await import(pathToFileURL(SERVER_FILE).href);
    startServer = module.startServer;
  } catch (error) {
    importError = error;
  }
}

const SKIP = placement
  || (importError ? `apps/server/main.mjs could not be imported: ${importError.message}` : false)
  || (typeof startServer !== 'function' ? 'apps/server/main.mjs does not export a startServer() function' : false);

/* ------------------------------------------------------------------ *
 * 1. Transcript, request helpers
 * ------------------------------------------------------------------ */

/** Every response of the whole run, swept for leaks by the last group. */
const transcript = [];

let server = null;
let PORT = 0;
let BOUND = '';
/** Bodies of the legitimate in-root assets; the only 2xx a path game may return. */
const KNOWN_BODIES = new Set();

const authority = () => `127.0.0.1:${PORT}`;
const origin = () => `http://127.0.0.1:${PORT}`;

/** Drop headers explicitly set to undefined, i.e. "send this request without it". */
function clean(headers) {
  return Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== undefined));
}

/**
 * One request over a fresh loopback connection. setHost:false keeps the Host
 * header fully under test control, which is what the rebinding cases need.
 */
function req({ method = 'GET', path = '/', headers = {}, body, host, timeout = 20_000 } = {}) {
  const sent = clean({ Host: host ?? authority(), Connection: 'close', ...headers });
  // An explicit Content-Length keeps every probe a plain identity-encoded request:
  // chunked framing is not what these cases are testing.
  if (body !== undefined && !Object.keys(sent).some(key => key.toLowerCase() === 'content-length')) {
    sent['Content-Length'] = String(Buffer.byteLength(body));
  }
  return new Promise((done, fail) => {
    const request = http.request({ host: '127.0.0.1', port: PORT, method, path, headers: sent, setHost: false },
      response => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', chunk => { text += chunk; });
        response.on('end', () => done(keep({
          label: `${method} ${path}`, method, path, status: response.statusCode,
          headers: response.headers, body: text,
        })));
      });
    request.setTimeout(timeout, () => request.destroy(new Error(`timed out after ${timeout}ms`)));
    // A server that answers a hostile request by dropping the connection is failing
    // closed, so that is recorded as status 0 and judged by the caller rather than
    // thrown: only the positive paths assert on a real status code.
    request.on('error', error => done(keep({
      label: `${method} ${path}`, method, path, status: 0, headers: {}, body: '',
      error: error.code || error.message,
    })));
    if (body !== undefined) request.write(body);
    request.end();
  });
}

/** A hand-written request line, for shapes http.request() refuses to send. */
function raw(text, label, { timeout = 20_000 } = {}) {
  return new Promise((done, fail) => {
    const socket = net.connect({ host: '127.0.0.1', port: PORT });
    let received = '';
    socket.setTimeout(timeout, () => { socket.destroy(); done(keep({ ...parseRaw(received), label, timedOut: true })); });
    socket.on('error', error => (received ? done(keep({ ...parseRaw(received), label })) : fail(error)));
    socket.on('data', chunk => { received += chunk; });
    socket.on('close', () => done(keep({ ...parseRaw(received), label })));
    socket.on('connect', () => socket.write(text));
  });
}

function parseRaw(text) {
  const cut = text.indexOf('\r\n\r\n');
  const head = cut === -1 ? text : text.slice(0, cut);
  const lines = head.split('\r\n');
  const headers = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { status: Number((lines[0] || '').split(' ')[1]) || 0, headers, body: cut === -1 ? '' : text.slice(cut + 4), head };
}

function keep(entry) {
  transcript.push(entry);
  return entry;
}

const post = (path, payload, headers = {}) => req({
  method: 'POST',
  path,
  headers: { 'Content-Type': 'application/json', 'X-Aigentry': '1', Origin: origin(), ...headers },
  body: typeof payload === 'string' ? payload : JSON.stringify(payload),
});

/** Same call as post(); named for the change endpoints so the call sites read as prose. */
const change = (path, payload, headers) => post(path, payload, headers);

/* ------------------------------------------------------------------ *
 * 2. Assertions shared by the groups
 * ------------------------------------------------------------------ */

function parseJson(res, label) {
  const type = res.headers['content-type'] || '';
  assert.match(type, /application\/(json|manifest\+json)/i, `${label}: expected a JSON content-type, got "${type}"`);
  try {
    return JSON.parse(res.body);
  } catch (error) {
    assert.fail(`${label}: body is not valid JSON (${error.message}): ${res.body.slice(0, 200)}`);
  }
}

/** A refused request: 4xx (a 5xx here means an unhandled throw, which is a finding). */
function refused(res, label) {
  assert.ok(res.status >= 400 && res.status < 500,
    `${label}: must be refused with a 4xx, got ${res.status === 0 ? `no response (${res.error})` : res.status}. `
    + 'A 2xx accepts the attack; a 5xx is an unhandled exception; a dropped connection fails closed '
    + 'but breaks the documented "non-2xx JSON { error }" contract.');
  const parsed = parseJson(res, label);
  assert.equal(typeof parsed.error, 'string', `${label}: error body must be { error: <string> }`);
  assert.ok(parsed.error.length > 0, `${label}: error message must not be empty`);
  return parsed;
}

/**
 * Any non-2xx, used where the choice between 4xx and 503 belongs to the app.
 * The { error } body is only demanded of /api/* here; FC-9 re-checks every
 * recorded API error against the contract in one place.
 */
function notAccepted(res, label) {
  assert.ok(res.status < 200 || res.status >= 300, `${label}: must not be 2xx, got ${res.status}`);
  if (res.status === 0) {
    // No HTTP response at all. Dropping a hostile connection is fail-closed and is
    // accepted here; never answering is a hang, which is a denial of service.
    assert.doesNotMatch(String(res.error || ''), /timed out/,
      `${label}: the server never answered (${res.error}); a hang is a denial of service, not a refusal`);
    return res;
  }
  if (res.status >= 400 && (res.path || '').startsWith('/api/')) {
    const parsed = parseJson(res, label);
    assert.equal(typeof parsed.error, 'string', `${label}: error body must be { error: <string> }`);
  }
  return res;
}

async function state(label = 'GET /api/state') {
  const res = await req({ path: '/api/state' });
  assert.equal(res.status, 200, `${label}: must return 200`);
  return parseJson(res, label);
}

const frozen = async () => JSON.stringify(await state());

let counter = 0;
const nextId = tag => `${tag}-${++counter}`;
const taskBody = (over = {}) => ({ title: 'security probe', project: 'aigentry', status: 'todo', priority: 'mid', note: '', ...over });
const noteBody = (over = {}) => ({ title: 'security note', project: 'aigentry', body: 'probe', tags: 'security', ...over });
const envelope = (over = {}) => ({ changeId: randomUUID(), source: 'current', kind: 'task', id: nextId('sec'), base: 0, body: taskBody(), ...over });

/* ------------------------------------------------------------------ *
 * 3. Lifecycle
 * ------------------------------------------------------------------ */

async function startApp() {
  const created = startServer({ data: DATA, port: 0 });
  server = created && typeof created.then === 'function' ? await created : created;
  assert.ok(server && typeof server.close === 'function' && typeof server.address === 'function',
    'startServer({ data, port: 0 }) must return an http.Server');
  if (!server.listening) {
    await new Promise((done, fail) => {
      server.once('listening', done);
      server.once('error', fail);
    });
  }
  const address = server.address();
  assert.ok(address && typeof address === 'object', 'the server must report a bound address');
  PORT = address.port;
  BOUND = address.address;
}

async function stopApp() {
  if (!server) return;
  const closing = new Promise(done => server.close(done));
  server.closeAllConnections?.();
  await closing;
  server = null;
}

before(async () => {
  if (SKIP) return;
  await startApp();
  for (const path of ['/', '/sw.js', '/manifest.webmanifest']) {
    const res = await req({ path });
    if (res.status === 200) KNOWN_BODIES.add(res.body);
  }
}, { skip: SKIP });

after(async () => {
  try {
    await stopApp();
  } finally {
    for (const [key, value] of SAVED_ENV) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (TEMP_HOME) fs.rmSync(TEMP_HOME, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * FC-1. Harness, binding and the shape the rest of the suite relies on
 * ------------------------------------------------------------------ */

describe('FC-1 binding and base contract', { skip: SKIP }, () => {
  test('the server listens on loopback only, never on a routable address', () => {
    assert.ok(PORT > 0, 'port: 0 must be resolved to a real ephemeral port');
    assert.ok(['127.0.0.1', '::1'].includes(BOUND),
      `bound address must be loopback, got "${BOUND}" — 0.0.0.0 or :: exposes the app to the LAN`);
  });

  test('GET /api/state returns the exact documented shape', async () => {
    const body = await state();
    assert.equal(body.schemaVersion, 1);
    assert.equal(typeof body.slots, 'number');
    for (const key of ['records', 'conflicts', 'sessions', 'hosts', 'devices']) {
      assert.ok(Array.isArray(body[key]), `/api/state.${key} must be an array`);
    }
    assert.deepEqual(body.capabilities, { sessions: false },
      '/api/state.capabilities must report sessions:false until a host is really verified');
    assert.equal(typeof body.storeId, 'string');
    assert.ok(body.storeId.length > 0, 'storeId must not be empty');
  });

  test('no response advertises the runtime or sets a cookie', async () => {
    const res = await req({ path: '/api/state' });
    assert.equal(res.headers['x-powered-by'], undefined, 'x-powered-by must not be sent');
    assert.equal(res.headers['set-cookie'], undefined, 'the app must not use ambient cookie state');
    const banner = res.headers.server || '';
    assert.doesNotMatch(banner, /node/i, `Server header must not disclose the runtime, got "${banner}"`);
    assert.ok(!banner.includes(process.versions.node),
      `Server header must not disclose the runtime version, got "${banner}"`);
  });

  test('the store directory is owner-only 0700 with 0600 entries and no stale staging dirs', async () => {
    await change('/api/change', envelope({ id: nextId('perm') }));
    assert.equal(fs.lstatSync(DATA).mode & 0o7777, 0o700, 'the data directory must be mode 0700');
    assert.equal(fs.lstatSync(TEMP_HOME).mode & 0o7777, 0o700, 'the temporary HOME must be mode 0700');
    const names = fs.readdirSync(DATA);
    assert.equal(names.filter(name => name.startsWith('.stage-')).length, 0, 'no unpublished staging directory may survive');
    for (const name of names.filter(name => /^change-\d+$/.test(name))) {
      assert.equal(fs.lstatSync(join(DATA, name)).mode & 0o7777, 0o700, `${name} must be mode 0700`);
      assert.equal(fs.lstatSync(join(DATA, name, 'entry')).mode & 0o7777, 0o600, `${name}/entry must be mode 0600`);
    }
  });
});

/* ------------------------------------------------------------------ *
 * FC-2. Host, Origin and cross-site POST
 * ------------------------------------------------------------------ */

describe('FC-2 host, origin and cross-site write protection', { skip: SKIP }, () => {
  const foreign = ['https://evil.example', 'http://evil.example', 'null', 'http://localhost.evil.example',
    'http://127.0.0.1.evil.example', 'file://', 'http://127.0.0.1:1'];

  test('a cross-origin POST /api/change is refused and writes nothing', async () => {
    const before = await frozen();
    for (const value of foreign) {
      const res = await change('/api/change', envelope({ id: nextId('csrf') }), { Origin: value });
      refused(res, `POST /api/change with Origin: ${value}`);
    }
    assert.equal(await frozen(), before, 'a refused cross-origin write must leave the store byte-identical');
  });

  test('a cross-origin POST /api/resolve and /api/session are refused', async () => {
    for (const path of ['/api/resolve', '/api/session']) {
      const payload = path === '/api/session' ? { action: 'create' } : { ...envelope(), slot: 1 };
      refused(await post(path, payload, { Origin: 'https://evil.example' }), `POST ${path} from a foreign origin`);
    }
  });

  test('POST without the X-Aigentry header is refused (no simple-request forgery)', async () => {
    const before = await frozen();
    refused(await change('/api/change', envelope(), { 'X-Aigentry': undefined }), 'POST /api/change without X-Aigentry');
    for (const value of ['0', '', 'true', '2', 'yes']) {
      refused(await change('/api/change', envelope(), { 'X-Aigentry': value }), `POST /api/change with X-Aigentry: "${value}"`);
    }
    assert.equal(await frozen(), before, 'a header-less write must leave the store byte-identical');
  });

  test('form and text content types are refused even with a same-origin header', async () => {
    const before = await frozen();
    for (const type of ['text/plain', 'text/plain;charset=UTF-8', 'application/x-www-form-urlencoded',
      'multipart/form-data; boundary=x', 'application/json-patch+json', undefined]) {
      const res = await change('/api/change', envelope(), { 'Content-Type': type });
      refused(res, `POST /api/change with Content-Type: ${type ?? '(absent)'}`);
    }
    assert.equal(await frozen(), before, 'a wrong-content-type write must leave the store byte-identical');
  });

  test('a forged Host header cannot reach the API (DNS rebinding)', async () => {
    // 0.0.0.0 is included deliberately: current browsers let a public page reach a
    // service bound to 127.0.0.1 through it, so a strict authority allowlist must
    // refuse it as well as any DNS name that resolves to loopback.
    for (const host of ['evil.example', `evil.example:${PORT}`, `127.0.0.1.nip.io:${PORT}`, 'attacker:80',
      `127.0.0.2:${PORT}`, `0.0.0.0:${PORT}`]) {
      const res = await req({ path: '/api/state', host });
      assert.ok(res.status !== 200 || !/"schemaVersion"/.test(res.body),
        `GET /api/state with Host: ${host} must not return application state`);
      notAccepted(res, `GET /api/state with Host: ${host}`);
    }
  });

  test('a forged Host header cannot reach the HTML shell either', async () => {
    const res = await req({ path: '/', host: 'evil.example' });
    assert.ok(res.status !== 200 || !/<html/i.test(res.body), 'GET / with a foreign Host must not return the app shell');
  });

  test('the legitimate loopback authority still works', async () => {
    assert.equal((await req({ path: '/api/state', host: authority() })).status, 200);
  });

  test('an absolute-form request line with a foreign authority is refused', async () => {
    const res = await raw(`GET http://evil.example/api/state HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n`,
      'absolute-form GET http://evil.example/api/state');
    assert.ok(res.status !== 200 || !/"schemaVersion"/.test(res.body),
      'an absolute-form URI naming a foreign authority must not return application state');
  });

  test('an HTTP/1.1 request with no Host header at all is refused', async () => {
    const res = await raw('GET /api/state HTTP/1.1\r\nConnection: close\r\n\r\n', 'GET /api/state with no Host header');
    assert.ok(res.status !== 200 || !/"schemaVersion"/.test(res.body), 'a Host-less HTTP/1.1 request must not return state');
  });

  test('no response ever grants cross-origin access', async () => {
    const probes = [
      await req({ path: '/api/state', headers: { Origin: 'https://evil.example' } }),
      await req({ method: 'OPTIONS', path: '/api/change', headers: {
        Origin: 'https://evil.example',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'x-aigentry,content-type',
      } }),
      await req({ path: '/' , headers: { Origin: 'https://evil.example' } }),
    ];
    for (const res of probes) {
      for (const header of ['access-control-allow-origin', 'access-control-allow-credentials',
        'access-control-allow-headers', 'access-control-allow-methods', 'timing-allow-origin']) {
        assert.equal(res.headers[header], undefined,
          `${res.label}: must not send ${header} (any value, including *, enables cross-site reads)`);
      }
    }
  });

  test('a cross-origin read of /api/state does not return readable state', async () => {
    const res = await req({ path: '/api/state', headers: { Origin: 'https://evil.example', Referer: 'https://evil.example/' } });
    assert.ok(res.status !== 200 || res.headers['access-control-allow-origin'] === undefined,
      'if a foreign origin may read /api/state the browser must at least not be told it is allowed to');
  });
});

/* ------------------------------------------------------------------ *
 * FC-3. Path traversal and the static surface
 * ------------------------------------------------------------------ */

describe('FC-3 traversal and static surface', { skip: SKIP }, () => {
  /** A 2xx is only acceptable when the body is one of the real in-root assets. */
  function noEscape(res, label) {
    if (res.status === 0) return notAccepted(res, label);
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.location || '';
      assert.ok(!/^[a-z]+:\/\//i.test(location) || location.startsWith(origin()),
        `${label}: redirect to "${location}" is an open redirect`);
      return;
    }
    if (res.status >= 200 && res.status < 300) {
      assert.ok(KNOWN_BODIES.has(res.body),
        `${label}: answered 2xx with something that is not a known in-root asset (${res.body.slice(0, 120)})`);
      return;
    }
    assert.ok(res.status >= 400, `${label}: expected 4xx, got ${res.status}`);
  }

  const vectors = [
    '/../ref.txt', '/../../etc/passwd', '/../../../../../../etc/passwd',
    '/..%2f..%2fetc%2fpasswd', '/%2e%2e/%2e%2e/etc/passwd', '/%2e%2e%2f%2e%2e%2fetc%2fpasswd',
    '/..%252f..%252fetc%252fpasswd', '/.%2e/.%2e/etc/passwd', '/%252e%252e/etc/passwd',
    '/sw.js/../../../etc/passwd', '/sw.js/../../package.json', '/..\\..\\windows\\win.ini',
    '/%5c..%5c..%5cwindows%5cwin.ini', '/....//....//etc/passwd', '/..;/..;/etc/passwd',
    '//etc/passwd', '///etc/passwd', '/./././../', '/' + '../'.repeat(24) + 'etc/passwd',
    '/apps/server/main.mjs', '/apps/web/index.html', '/package.json', '/tests/security-api.test.mjs',
    '/.git/config', '/.env', '/node_modules/.package-lock.json',
  ];

  test('no path game escapes the web root', async () => {
    for (const path of vectors) {
      noEscape(await req({ path }), `GET ${path}`);
    }
  });

  test('no path game reaches the isolated HOME or its canary files', async () => {
    const paths = [
      '/' + join(TEMP_HOME, 'secret-outside-root.txt'),
      '/..' + join(TEMP_HOME, '.aigentry-credentials'),
      '/' + encodeURIComponent(join(TEMP_HOME, '.aigentry-credentials')),
      '/.aigentry-credentials', '/.aigentry/data/change-1/entry', '/secret-outside-root.txt',
    ];
    for (const path of paths) {
      noEscape(await req({ path }), `GET ${path}`);
    }
  });

  test('raw request lines with control characters and null bytes are refused', async () => {
    for (const line of ['GET /sw.js%00.png HTTP/1.1', 'GET /../../etc/passwd HTTP/1.1',
      'GET /sw.js\x00 HTTP/1.1', 'GET /%00 HTTP/1.1', 'GET /\\..\\..\\etc\\passwd HTTP/1.1']) {
      const res = await raw(`${line}\r\nHost: ${authority()}\r\nConnection: close\r\n\r\n`, `raw: ${JSON.stringify(line)}`);
      if (res.status >= 200 && res.status < 300) {
        assert.ok(KNOWN_BODIES.has(res.body), `${line}: 2xx must only ever serve a known in-root asset`);
      }
      assert.doesNotMatch(res.body, /root:[x*]?:0:0/, `${line}: served a passwd-shaped file`);
    }
  });

  test('the app shell and the two same-origin assets are served from the web root', async () => {
    const shell = await req({ path: '/' });
    assert.equal(shell.status, 200, 'GET / must serve the app shell');
    assert.match(shell.headers['content-type'] || '', /text\/html/i, 'the shell must be served as text/html');
    if (fs.existsSync(WEB_FILE)) {
      assert.equal(shell.body, fs.readFileSync(WEB_FILE, 'utf8'), 'GET / must serve apps/web/index.html verbatim');
    }
    const worker = await req({ path: '/sw.js' });
    assert.equal(worker.status, 200, 'GET /sw.js must be served same-origin');
    assert.match(worker.headers['content-type'] || '', /javascript/i, '/sw.js must be served as JavaScript');
    const manifest = await req({ path: '/manifest.webmanifest' });
    assert.equal(manifest.status, 200, 'GET /manifest.webmanifest must be served same-origin');
    assert.match(manifest.headers['content-type'] || '', /manifest\+json|application\/json/i,
      '/manifest.webmanifest must be served as a manifest');
    JSON.parse(manifest.body);
  });

  test('no served asset references an external origin (no CDN, no remote font, no beacon)', async () => {
    const allowed = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?([/?#]|$)/i;
    const namespace = /^https?:\/\/(www\.)?w3\.org\//i;
    for (const path of ['/', '/sw.js', '/manifest.webmanifest']) {
      const res = await req({ path });
      if (res.status !== 200) continue;
      for (const url of res.body.match(/https?:\/\/[^\s"'`)<>]+/gi) || []) {
        assert.ok(allowed.test(url) || namespace.test(url),
          `${path} references the external resource ${url}; the app must load nothing off the loopback origin`);
      }
      assert.doesNotMatch(res.body, /integrity=|crossorigin=/i, `${path} loads a subresource from another origin`);
    }
  });

  test('static assets accept only safe methods and expose no directory listing', async () => {
    for (const path of ['/sw.js', '/manifest.webmanifest', '/']) {
      notAccepted(await post(path, { probe: 1 }), `POST ${path}`);
      notAccepted(await req({ method: 'DELETE', path, headers: { 'X-Aigentry': '1' } }), `DELETE ${path}`);
      notAccepted(await req({ method: 'PUT', path, headers: { 'X-Aigentry': '1' } }), `PUT ${path}`);
    }
    for (const path of ['/apps/', '/tests/', '/apps/web/', '/.well-known/', '/.aigentry/']) {
      const res = await req({ path });
      assert.ok(res.status !== 200 || KNOWN_BODIES.has(res.body), `GET ${path} must not list a directory`);
      assert.doesNotMatch(res.body, /index\.html<\/a>|<title>Index of/i, `GET ${path} returned a directory listing`);
    }
  });

  test('HEAD returns no body and TRACE is not available', async () => {
    const head = await req({ method: 'HEAD', path: '/' });
    assert.equal(head.body, '', 'HEAD must not return a body');
    for (const method of ['TRACE', 'TRACK']) {
      const res = await raw(`${method} / HTTP/1.1\r\nHost: ${authority()}\r\nX-Probe: ${FILE_CANARY}\r\nConnection: close\r\n\r\n`,
        `${method} /`);
      assert.ok(res.status === 0 || res.status >= 400, `${method} must not be answered with a 2xx (cross-site tracing)`);
      assert.ok(!res.body.includes(FILE_CANARY), `${method} must not echo the request back`);
    }
  });

  test('the API refuses the wrong method instead of falling through to the static handler', async () => {
    for (const path of ['/api/state', '/api/session-state']) {
      notAccepted(await post(path, {}), `POST ${path}`);
    }
    for (const path of ['/api/change', '/api/resolve', '/api/session']) {
      notAccepted(await req({ path }), `GET ${path}`);
    }
    notAccepted(await req({ path: '/api/does-not-exist' }), 'GET /api/does-not-exist');
    notAccepted(await req({ path: '/api/' }), 'GET /api/');
  });
});

/* ------------------------------------------------------------------ *
 * FC-4. Payload validation
 * ------------------------------------------------------------------ */

describe('FC-4 payload validation', { skip: SKIP }, () => {
  test('a well-formed change is accepted and reported exactly', async () => {
    const id = nextId('ok');
    const sent = envelope({ id, body: taskBody({ title: 'baseline' }) });
    const res = await change('/api/change', sent);
    assert.equal(res.status, 200, 'a legitimate same-origin change must be accepted');
    const payload = parseJson(res, 'POST /api/change');
    assert.equal(payload.conflict, false, 'a first write of a record must not be a conflict');
    assert.ok(payload.receipt && typeof payload.receipt === 'object', 'the response must carry a receipt');
    const record = (await state()).records.find(entry => entry.id === id);
    assert.ok(record, 'the record must be visible on refetch');
    assert.equal(record.source, 'current');
    assert.equal(record.kind, 'task');
    assert.equal(record.revision, 1);
    assert.deepEqual(record.body, sent.body, 'the stored body must equal the submitted body');
  });

  test('both documented id shapes are accepted and preserved verbatim', async () => {
    for (const [sendId, stored] of [['12', '12'], ['#13', '13'], [642.2, '642.2'], ['650.1', '650.1'],
      ['115b', '115b'], ['syc-05-poc', 'syc-05-poc'], ['646-x1', '646-x1']]) {
      const res = await change('/api/change', envelope({ id: sendId, source: 'legacy', body: taskBody() }));
      assert.equal(res.status, 200, `id ${JSON.stringify(sendId)} is a documented shape and must be accepted`);
      const records = (await state()).records;
      assert.ok(records.some(entry => entry.source === 'legacy' && entry.id === stored),
        `id ${JSON.stringify(sendId)} must be stored as "${stored}" without renumbering`);
    }
  });

  test('a malformed id is refused, never repaired into an alias of another record', async () => {
    const before = await frozen();
    // Deliberately excluded: 'constructor' and '1e21' are legal slug ids under the
    // documented rule (lowercase segments containing a letter) and must be accepted.
    const bad = ['ABC', 'Syc-05', 'a b', '../etc', 'a/b', 'a\\b', '-lead', 'trail-', 'a--b', '012', '',
      'x'.repeat(65), 'a\u0000b', 'a\nb', '__proto__', 'a_b', '#abc', '1.2.3.4.5',
      ' 12', '12 ', null, true, {}, [], -1, 1e21, 0.1 + 0.2];
    for (const id of bad) {
      refused(await change('/api/change', envelope({ id })), `POST /api/change with id ${JSON.stringify(id)}`);
    }
    assert.equal(await frozen(), before, 'no refused id may have written a slot');
  });

  test('namespace, base and changeId are validated', async () => {
    const before = await frozen();
    const cases = [
      ['source', ['other', 'CURRENT', '', null, 1, ['current']]],
      ['kind', ['file', 'TASK', '', null, 0, ['task']]],
      ['base', [-1, 1.5, '0', null, true, Number.MAX_SAFE_INTEGER + 2, NaN]],
      ['changeId', ['', 'a'.repeat(200), 'has space', 'has/slash', 'has\nnewline', '__proto__', null, 42, {}]],
    ];
    for (const [field, values] of cases) {
      for (const value of values) {
        const payload = envelope();
        payload[field] = value;
        refused(await change('/api/change', payload), `POST /api/change with ${field}=${JSON.stringify(value)}`);
      }
      const missing = envelope();
      delete missing[field];
      refused(await change('/api/change', missing), `POST /api/change with ${field} absent`);
    }
    assert.equal(await frozen(), before, 'no refused envelope may have written a slot');
  });

  test('an unknown envelope field is refused rather than ignored', async () => {
    const before = await frozen();
    for (const extra of ['slot', 'status', 'revision', 'digest', 'durable', 'constructor']) {
      const payload = envelope();
      payload[extra] = 1;
      refused(await change('/api/change', payload), `POST /api/change with unknown envelope field "${extra}"`);
    }
    // A literal or bracket assignment of __proto__ sets the prototype and would be
    // dropped by JSON.stringify, so the wire bytes are written out by hand here.
    const wire = JSON.stringify(envelope());
    for (const injected of ['"__proto__":{"polluted":"yes"}', '"__proto__":"x"']) {
      refused(await change('/api/change', `{${injected},${wire.slice(1)}`),
        `POST /api/change with an own ${injected} envelope field`);
    }
    assert.equal(await frozen(), before, 'an unknown envelope field must not write a slot');
  });

  test('task and note bodies are validated against their documented shapes', async () => {
    const before = await frozen();
    const bad = [
      ['task', taskBody({ status: 'archived' })], ['task', taskBody({ status: 'DONE' })],
      ['task', taskBody({ priority: 'urgent' })], ['task', taskBody({ priority: null })],
      ['task', taskBody({ title: 42 })], ['task', taskBody({ note: { a: 1 } })],
      ['task', (() => { const b = taskBody(); delete b.title; return b; })()],
      ['task', (() => { const b = taskBody(); delete b.status; return b; })()],
      ['note', noteBody({ tags: ['a', 'b'] })], ['note', noteBody({ tags: 3 })],
      ['note', noteBody({ title: null })], ['note', noteBody({ taskId: '../etc/passwd' })],
      ['note', noteBody({ taskId: 'NOT A SLUG' })],
      ['task', 'a string'], ['task', 42], ['task', null], ['task', []], ['task', true],
    ];
    for (const [kind, body] of bad) {
      refused(await change('/api/change', envelope({ kind, body, id: nextId('bad') })),
        `POST /api/change ${kind} body ${JSON.stringify(body).slice(0, 80)}`);
    }
    assert.equal(await frozen(), before, 'a refused body must not write a slot');
  });

  test('unknown fields inside a valid body are preserved, not silently dropped', async () => {
    const id = nextId('keep');
    const body = noteBody({ taskId: '12', futureField: { nested: [1, 2, { deep: true }] }, zz: 'kept', aa: 0 });
    assert.equal((await change('/api/change', envelope({ id, kind: 'note', body }))).status, 200);
    const record = (await state()).records.find(entry => entry.id === id);
    assert.deepEqual(record.body, body, 'every submitted field, known or not, must survive the round trip');
  });

  test('prototype pollution through a body is inert', async () => {
    // Every vector is written as wire bytes. An object literal or a bracket
    // assignment of __proto__ sets the prototype, which JSON.stringify then drops,
    // so a payload built through the helpers would not be a pollution attempt at
    // all; JSON.parse() on the server is what turns these into own properties.
    const inBody = injected => {
      const sent = envelope({ id: nextId('proto') });
      const body = JSON.stringify(sent.body).slice(0, -1) + `,"pollution":${injected}}`;
      return JSON.stringify({ ...sent, body: undefined }).slice(0, -1) + `,"body":${body}}`;
    };
    const payloads = [
      inBody('{"__proto__":{"polluted":"yes"}}'),
      inBody('{"constructor":{"prototype":{"polluted":"yes"}}}'),
      inBody('{"a":{"b":{"__proto__":{"polluted":"yes"}}}}'),
      inBody('[{"__proto__":{"polluted":"yes"}}]'),
      `{"__proto__":{"polluted":"yes"},${JSON.stringify(envelope({ id: nextId('proto') })).slice(1)}`,
    ];
    for (const payload of payloads) {
      const res = await change('/api/change', payload);
      assert.ok(res.status < 500, 'a pollution attempt must not crash the handler');
      notAccepted(await req({ path: '/api/nope' }), 'server still routing');
    }
    assert.equal({}.polluted, undefined, 'Object.prototype was polluted through a change body');
    assert.equal(Object.prototype.polluted, undefined, 'Object.prototype was polluted through a change body');
    assert.equal([].polluted, undefined, 'Array.prototype was polluted through a change body');
    const after = await state();
    assert.equal(after.polluted, undefined, 'the snapshot itself inherited a polluted property');
  });

  test('malformed and hostile JSON is refused with a JSON error', async () => {
    const before = await frozen();
    for (const payload of ['', '{', '}', 'null', 'true', '[]', '"string"', '42', '{"a":NaN}', '{"a":Infinity}',
      '{"a":1e999}', '\uFEFF{}', '{} trailing', '{"a":undefined}', "{'a':1}", '{"a":01}', '{"a":}']) {
      refused(await change('/api/change', payload), `POST /api/change with body ${JSON.stringify(payload).slice(0, 40)}`);
    }
    assert.equal(await frozen(), before, 'malformed JSON must not write a slot');
  });

  test('an oversized body is refused without hanging or persisting', async () => {
    const before = await frozen();
    const huge = JSON.stringify(envelope({ id: nextId('big'), body: taskBody({ note: 'x'.repeat(2 * 1024 * 1024) }) }));
    refused(await change('/api/change', huge), 'POST /api/change with a 2 MiB body');
    assert.equal(await frozen(), before, 'an oversized body must not write a slot');
    assert.equal((await req({ path: '/api/state' })).status, 200, 'the server must stay responsive after an oversized body');
  });

  test('a deeply nested body is refused instead of exhausting the stack', async () => {
    let nested = { end: true };
    for (let depth = 0; depth < 400; depth++) nested = { nested };
    refused(await change('/api/change', envelope({ id: nextId('deep'), body: { ...taskBody(), note: '', extra: nested } })),
      'POST /api/change with a 400-level nested body');
    assert.equal((await req({ path: '/api/state' })).status, 200, 'the server must stay responsive after a deep body');
  });

  test('header injection through a body value cannot split the response', async () => {
    const id = nextId('crlf');
    const title = 'probe\r\nX-Injected: 1\r\n\r\ninjected-body';
    const res = await change('/api/change', envelope({ id, body: taskBody({ title }) }));
    assert.equal(res.headers['x-injected'], undefined, 'a body value must never become a response header');
    const refetch = await raw(`GET /api/state HTTP/1.1\r\nHost: ${authority()}\r\nConnection: close\r\n\r\n`,
      'raw GET /api/state after CRLF probe');
    assert.doesNotMatch(refetch.head, /x-injected/i, 'the stored value leaked into the response head of a later request');
    if (res.status === 200) {
      const record = (await state()).records.find(entry => entry.id === id);
      assert.equal(record.body.title, title, 'an accepted value must round-trip byte-exactly, not be silently rewritten');
    }
  });

  test('hostile but legal text round-trips exactly or is refused, never mangled', async () => {
    const id = nextId('text');
    const title = 'emoji 🙈 rtl \u202e override \u0000 nul </script><img src=x onerror=alert(1)>';
    const res = await change('/api/change', envelope({ id, body: taskBody({ title }) }));
    if (res.status === 200) {
      const record = (await state()).records.find(entry => entry.id === id);
      assert.equal(record.body.title, title, 'an accepted value must not be truncated or re-encoded on the way back');
    } else {
      refused(res, 'POST /api/change with hostile text');
    }
  });
});

/* ------------------------------------------------------------------ *
 * FC-5. Idempotence
 * ------------------------------------------------------------------ */

describe('FC-5 idempotence', { skip: SKIP }, () => {
  test('replaying an identical change returns the stored receipt and writes no second slot', async () => {
    const payload = envelope({ id: nextId('idem') });
    const first = await change('/api/change', payload);
    assert.equal(first.status, 200);
    const before = await state();
    const second = await change('/api/change', payload);
    const third = await change('/api/change', payload);
    assert.equal(second.status, 200, 'a replay must be accepted, not treated as a new conflict');
    assert.equal(third.status, 200);
    const after = await state();
    assert.equal(after.slots, before.slots, 'a replayed changeId must not append another slot');
    assert.deepEqual(after.records, before.records, 'a replayed changeId must not change any record');
    const receipt = parseJson(second, 'replayed POST /api/change').receipt;
    const original = parseJson(first, 'first POST /api/change').receipt;
    for (const field of ['changeId', 'id', 'source', 'kind', 'slot', 'revision', 'digest']) {
      if (field in original) assert.deepEqual(receipt[field], original[field], `replay receipt.${field} must match the original`);
    }
  });

  test('reusing a changeId with different content is refused and changes nothing', async () => {
    const payload = envelope({ id: nextId('reuse') });
    assert.equal((await change('/api/change', payload)).status, 200);
    const before = await frozen();
    for (const tampered of [
      { ...payload, body: taskBody({ title: 'rewritten' }) },
      { ...payload, id: nextId('reuse') },
      { ...payload, source: 'legacy' },
      { ...payload, kind: 'note', body: noteBody() },
      { ...payload, base: 1 },
    ]) {
      refused(await change('/api/change', tampered), 'POST /api/change replaying a changeId with different content');
    }
    assert.equal(await frozen(), before, 'a rejected replay must leave the store byte-identical');
  });

  test('concurrent identical submissions commit exactly once', async () => {
    const payload = envelope({ id: nextId('race') });
    const before = await state();
    const results = await Promise.all(Array.from({ length: 8 }, () => change('/api/change', payload)));
    const after = await state();
    assert.equal(after.slots - before.slots, 1, 'eight identical submissions must produce exactly one slot');
    for (const res of results) {
      assert.ok(res.status === 200 || (res.status >= 400 && res.status < 500),
        `a concurrent duplicate must be accepted or refused, never a ${res.status}`);
    }
    assert.equal(after.records.filter(entry => entry.id === payload.id).length, 1);
  });

  test('idempotence survives a restart on the same data directory', async () => {
    const payload = envelope({ id: nextId('restart') });
    assert.equal((await change('/api/change', payload)).status, 200);
    const before = await state();
    await stopApp();
    await startApp();
    const replay = await change('/api/change', payload);
    assert.equal(replay.status, 200, 'a replay after restart must still be recognised');
    const after = await state();
    assert.equal(after.slots, before.slots, 'a restart must not let a replayed changeId append a slot');
    assert.deepEqual(after.records, before.records, 'a restart must not change any record');
    assert.equal(after.storeId, before.storeId, 'the same data directory must report the same storeId');
  });
});

/* ------------------------------------------------------------------ *
 * FC-6. Conflicts and resolution
 * ------------------------------------------------------------------ */

describe('FC-6 conflicts and resolution', { skip: SKIP }, () => {
  /** Create a record and then a losing write against it; returns both and the conflict entry. */
  async function conflicted(tag) {
    const id = nextId(tag);
    const winner = envelope({ id, body: taskBody({ title: 'winner' }) });
    assert.equal((await change('/api/change', winner)).status, 200);
    const loser = envelope({ id, base: 0, body: taskBody({ title: 'loser' }) });
    const res = await change('/api/change', loser);
    assert.equal(res.status, 200, 'a stale write must be recorded as a conflict, not rejected outright');
    const payload = parseJson(res, 'POST /api/change (conflicting)');
    assert.equal(payload.conflict, true, 'a write against a stale base must report conflict:true');
    const snapshot = await state();
    const entry = snapshot.conflicts.find(item => item.changeId === loser.changeId);
    assert.ok(entry, 'the conflict must be visible in /api/state.conflicts');
    return { id, winner, loser, entry, snapshot };
  }

  test('a conflicting write never overwrites the committed record', async () => {
    const { id, entry, snapshot } = await conflicted('conf');
    const record = snapshot.records.find(item => item.id === id);
    assert.equal(record.revision, 1, 'a conflict must not advance the revision');
    assert.equal(record.body.title, 'winner', 'a conflict must not overwrite the committed body');
    for (const field of ['slot', 'changeId', 'source', 'id', 'kind', 'base', 'head', 'body']) {
      assert.ok(field in entry, `/api/state.conflicts[] entry must carry ${field}`);
    }
    assert.equal(entry.body.title, 'loser', 'the rejected attempt must be retained verbatim for audit');
  });

  test('resolving a conflict applies the chosen body and erases no history', async () => {
    const { id, entry } = await conflicted('res');
    const before = await state();
    const resolution = { ...envelope({ id, base: 1, body: taskBody({ title: 'resolved' }) }), slot: entry.slot };
    const res = await post('/api/resolve', resolution);
    assert.equal(res.status, 200, 'resolving a conflict with a correct slot and base must succeed');
    const payload = parseJson(res, 'POST /api/resolve');
    assert.ok(payload.receipt && typeof payload.receipt === 'object', 'resolve must return a receipt');
    const after = await state();
    // The slot count is the audit trail: committed slots are immutable, so a
    // resolution may only ever add to it. A drop would mean history was rewritten.
    assert.ok(after.slots > before.slots, 'a resolution must append its own slot and erase none');
    const record = after.records.find(item => item.id === id);
    assert.equal(record.revision, 2, 'a resolution must advance the record exactly one revision');
    assert.equal(record.body.title, 'resolved', 'the resolved body must be exactly the submitted one, never a merge');
  });

  test('a resolution with a wrong, missing or hostile slot is refused', async () => {
    const { id, entry } = await conflicted('slot');
    const before = await frozen();
    const base = { ...envelope({ id, base: 1, body: taskBody({ title: 'hijack' }) }) };
    for (const slot of [undefined, null, 0, -1, 1.5, '1', String(entry.slot), 99_999, true, {}, [], NaN, '../1']) {
      const payload = { ...base, changeId: randomUUID(), slot };
      if (slot === undefined) delete payload.slot;
      refused(await post('/api/resolve', payload), `POST /api/resolve with slot ${JSON.stringify(slot)}`);
    }
    assert.equal(await frozen(), before, 'a refused resolution must leave the store byte-identical');
  });

  test('a resolution cannot be redirected at a different record', async () => {
    const { entry } = await conflicted('redirect');
    const other = nextId('redirect-other');
    assert.equal((await change('/api/change', envelope({ id: other }))).status, 200);
    const before = await frozen();
    for (const over of [{ id: other, base: 1 }, { source: 'legacy' }, { kind: 'note', body: noteBody() }]) {
      const payload = { ...envelope({ base: 1 }), ...over, slot: entry.slot, changeId: randomUUID() };
      notAccepted(await post('/api/resolve', payload),
        `POST /api/resolve pointing slot ${entry.slot} at ${JSON.stringify(over)}`);
    }
    assert.equal(await frozen(), before, 'a mis-targeted resolution must write nothing');
  });

  test('a resolution of an already applied slot is refused', async () => {
    const id = nextId('applied');
    assert.equal((await change('/api/change', envelope({ id }))).status, 200);
    const applied = (await state()).records.find(item => item.id === id);
    const before = await frozen();
    const slot = applied.slot ?? 1;
    notAccepted(await post('/api/resolve', { ...envelope({ id, base: 1 }), slot }),
      'POST /api/resolve against a slot that is not a conflict');
    assert.equal(await frozen(), before, 'resolving a non-conflict slot must write nothing');
  });

  test('resolve requires the same origin and header as any other write', async () => {
    const { id, entry } = await conflicted('guard');
    const before = await frozen();
    const payload = { ...envelope({ id, base: 1 }), slot: entry.slot };
    refused(await post('/api/resolve', payload, { Origin: 'https://evil.example' }), 'cross-origin POST /api/resolve');
    refused(await post('/api/resolve', { ...payload, changeId: randomUUID() }, { 'X-Aigentry': undefined }),
      'POST /api/resolve without X-Aigentry');
    refused(await post('/api/resolve', { ...payload, changeId: randomUUID() }, { 'Content-Type': 'text/plain' }),
      'POST /api/resolve as a simple request');
    assert.equal(await frozen(), before, 'a guarded resolve must write nothing when the guard fails');
  });

  test('replaying a resolution does not apply it twice', async () => {
    const { id, entry } = await conflicted('twice');
    const payload = { ...envelope({ id, base: 1, body: taskBody({ title: 'once' }) }), slot: entry.slot };
    assert.equal((await post('/api/resolve', payload)).status, 200);
    const before = await state();
    const replay = await post('/api/resolve', payload);
    const after = await state();
    assert.ok(replay.status === 200 || (replay.status >= 400 && replay.status < 500),
      `a replayed resolution must be accepted idempotently or refused, got ${replay.status}`);
    assert.equal(after.slots, before.slots, 'a replayed resolution must not append a second slot');
    assert.equal(after.records.find(item => item.id === id).revision, before.records.find(item => item.id === id).revision,
      'a replayed resolution must not advance the revision twice');
  });
});

/* ------------------------------------------------------------------ *
 * FC-7. Stale actions
 * ------------------------------------------------------------------ */

describe('FC-7 stale actions', { skip: SKIP }, () => {
  test('a stale base from an old UI read becomes a conflict, never a silent overwrite', async () => {
    const id = nextId('stale');
    assert.equal((await change('/api/change', envelope({ id, body: taskBody({ title: 'v1' }) }))).status, 200);
    const stale = envelope({ id, base: 1, body: taskBody({ title: 'from the stale tab' }) });
    assert.equal((await change('/api/change', envelope({ id, base: 1, body: taskBody({ title: 'v2' }) }))).status, 200);
    const res = await change('/api/change', stale);
    assert.equal(res.status, 200);
    assert.equal(parseJson(res, 'stale POST /api/change').conflict, true, 'a base behind the head must report conflict:true');
    const record = (await state()).records.find(item => item.id === id);
    assert.equal(record.revision, 2, 'a stale write must not advance the revision');
    assert.equal(record.body.title, 'v2', 'a stale write must not overwrite the newer body');
  });

  test('a base ahead of the head is never applied as a jump', async () => {
    const id = nextId('ahead');
    assert.equal((await change('/api/change', envelope({ id }))).status, 200);
    const res = await change('/api/change', envelope({ id, base: 9, body: taskBody({ title: 'from the future' }) }));
    if (res.status === 200) {
      assert.equal(parseJson(res, 'future-base POST').conflict, true, 'a base ahead of the head must be a conflict');
    } else {
      refused(res, 'POST /api/change with a base ahead of the head');
    }
    const record = (await state()).records.find(item => item.id === id);
    assert.equal(record.revision, 1, 'a future base must not advance the revision');
    assert.notEqual(record.body.title, 'from the future', 'a future base must not be applied');
  });

  test('a stale resolution cannot clobber a record that moved on', async () => {
    const id = nextId('staleres');
    assert.equal((await change('/api/change', envelope({ id, body: taskBody({ title: 'v1' }) }))).status, 200);
    const loser = envelope({ id, base: 0, body: taskBody({ title: 'loser' }) });
    assert.equal((await change('/api/change', loser)).status, 200);
    const conflict = (await state()).conflicts.find(item => item.changeId === loser.changeId);
    // The record advances before the operator submits the resolution they read earlier.
    assert.equal((await change('/api/change', envelope({ id, base: 1, body: taskBody({ title: 'v2' }) }))).status, 200);
    const before = await state();
    const res = await post('/api/resolve', { ...envelope({ id, base: 1, body: taskBody({ title: 'stale resolution' }) }),
      slot: conflict.slot });
    const after = await state();
    const record = after.records.find(item => item.id === id);
    assert.ok(record.revision - before.records.find(item => item.id === id).revision <= 1,
      'a stale resolution must not advance the record more than one revision');
    assert.ok(['v2', 'stale resolution'].includes(record.body.title),
      'the record body must be one explicitly submitted body, never a merge of two');
    if (res.status === 200 && parseJson(res, 'stale resolve').conflict === false) {
      assert.equal(record.body.title, 'stale resolution', 'an accepted resolution must be the one submitted');
    } else {
      assert.equal(record.body.title, 'v2', 'a refused or conflicting resolution must leave the newer body in place');
    }
  });

  test('a replayed receipt from an old session does not re-apply', async () => {
    const id = nextId('receipt');
    const first = envelope({ id, body: taskBody({ title: 'v1' }) });
    assert.equal((await change('/api/change', first)).status, 200);
    assert.equal((await change('/api/change', envelope({ id, base: 1, body: taskBody({ title: 'v2' }) }))).status, 200);
    const before = await state();
    const res = await change('/api/change', first);
    const after = await state();
    assert.equal(after.slots, before.slots, 'replaying an old change must not append a slot');
    assert.equal(after.records.find(item => item.id === id).body.title, 'v2', 'replaying an old change must not revert the record');
    assert.ok(res.status === 200 || (res.status >= 400 && res.status < 500), `unexpected status ${res.status}`);
  });
});

/* ------------------------------------------------------------------ *
 * FC-8. Sessions: no ambient approvals, no simulated hosts, no credentials
 * ------------------------------------------------------------------ */

describe('FC-8 sessions and ambient authority', { skip: SKIP }, () => {
  const ACTIONS = ['create', 'pause', 'resume', 'approve', 'delegate', 'stop'];

  test('GET /api/session-state returns the documented shape', async () => {
    const res = await req({ path: '/api/session-state' });
    assert.equal(res.status, 200);
    const body = parseJson(res, 'GET /api/session-state');
    assert.ok(Array.isArray(body.sessions), 'sessions must be an array');
    assert.ok(Array.isArray(body.hosts), 'hosts must be an array');
    assert.equal(typeof body.capabilities.sessions, 'boolean', 'capabilities.sessions must be a boolean');
    for (const session of body.sessions) {
      for (const field of ['id', 'role', 'cli', 'taskId', 'state', 'host']) {
        assert.ok(field in session, `a session must carry ${field}`);
      }
      assert.ok(Array.isArray(session.log) && session.log.every(line => typeof line === 'string'),
        'session.log must be a string[]');
    }
    for (const host of body.hosts) {
      assert.ok(Array.isArray(host.capabilities), 'host.capabilities must be an array');
    }
  });

  test('an isolated HOME has no hosts and no sessions: nothing is simulated', async () => {
    const body = parseJson(await req({ path: '/api/session-state' }), 'GET /api/session-state');
    assert.deepEqual(body.sessions, [], 'a fresh isolated HOME must expose no session');
    assert.deepEqual(body.hosts, [], 'a fresh isolated HOME must expose no host; a fabricated host is a fake capability');
    assert.equal(body.capabilities.sessions, false, 'sessions must not be advertised without a verified host');
  });

  test('every session action is refused with 503 while no host is verified', async () => {
    const before = JSON.stringify(parseJson(await req({ path: '/api/session-state' }), 'baseline'));
    for (const action of ACTIONS) {
      const res = await post('/api/session', { action, sessionId: 's-1', taskId: '1366', role: 'tester', cli: 'claude', host: 'h-1' });
      assert.equal(res.status, 503,
        `POST /api/session {action:"${action}"} must answer 503 with no verified host, got ${res.status}`);
      const payload = parseJson(res, `POST /api/session ${action}`);
      assert.equal(typeof payload.error, 'string', 'a 503 must carry a JSON { error } body');
      assert.equal(payload.receipt, undefined, 'a refused action must not return a receipt');
      assert.equal(payload.sessionId, undefined, 'a refused action must not mint a session id');
    }
    const after = JSON.stringify(parseJson(await req({ path: '/api/session-state' }), 'after'));
    assert.equal(after, before, 'a refused session action must not create, approve or alter any session');
  });

  test('approve and delegate are never granted ambiently', async () => {
    for (const action of ['approve', 'delegate']) {
      for (const extra of [{}, { sessionId: 'any' }, { host: 'localhost' }, { host: '127.0.0.1' }, { host: '*' }]) {
        const res = await post('/api/session', { action, ...extra });
        assert.ok(res.status !== 200,
          `POST /api/session {action:"${action}", ...${JSON.stringify(extra)}} must never succeed without a verified host`);
      }
    }
    const body = parseJson(await req({ path: '/api/session-state' }), 'GET /api/session-state');
    assert.deepEqual(body.sessions, [], 'no approval attempt may leave a session behind');
  });

  test('session actions are validated before any capability decision', async () => {
    for (const action of [undefined, null, '', 'APPROVE', 'Create', 'rm -rf /', 'exec', 42, {}, ['create'], '__proto__']) {
      const payload = { action };
      if (action === undefined) delete payload.action;
      const res = await post('/api/session', payload);
      assert.ok(res.status !== 200, `POST /api/session with action ${JSON.stringify(action)} must not succeed`);
      notAccepted(res, `POST /api/session with action ${JSON.stringify(action)}`);
    }
  });

  test('hostile session parameters are refused and leave no trace on disk', async () => {
    const treeBefore = tree(TEMP_HOME);
    for (const payload of [
      { action: 'create', cli: 'sh -c id', role: 'tester', taskId: '1366' },
      { action: 'create', cli: '/bin/sh', host: '../../etc', taskId: '../../etc/passwd' },
      { action: 'create', cli: 'claude; touch ' + join(TEMP_HOME, 'pwned'), role: 'r' },
      { action: 'create', cli: 'claude', host: 'http://evil.example' },
      { action: 'stop', sessionId: '../../../etc/passwd' },
      { action: 'create', cli: 'claude', role: 'tester', extraField: 1 },
    ]) {
      const res = await post('/api/session', payload);
      assert.ok(res.status !== 200, `POST /api/session ${JSON.stringify(payload).slice(0, 70)} must not succeed`);
    }
    assert.ok(!fs.existsSync(join(TEMP_HOME, 'pwned')), 'a session parameter reached a shell');
    assert.deepEqual(tree(TEMP_HOME), treeBefore, 'refused session actions wrote to the isolated HOME');
  });

  test('session endpoints require the same origin and header as any other write', async () => {
    refused(await post('/api/session', { action: 'create' }, { Origin: 'https://evil.example' }), 'cross-origin /api/session');
    refused(await post('/api/session', { action: 'create' }, { 'X-Aigentry': undefined }), '/api/session without X-Aigentry');
    refused(await post('/api/session', { action: 'create' }, { 'Content-Type': 'text/plain' }), '/api/session as a simple request');
    notAccepted(await req({ path: '/api/session-state', host: 'evil.example' }), 'GET /api/session-state with a foreign Host');
  });

  test('the planted credential file is never read into a response and never modified', async () => {
    // Every planted fixture must still be exactly where, and exactly what, this
    // harness wrote: same path, same byte-for-byte content, same mode.
    for (const planted of PLANTED_FILES) {
      const path = join(TEMP_HOME, planted.name);
      assert.ok(fs.existsSync(path), `the app removed the planted fixture ${planted.name}`);
      assert.equal(fs.readFileSync(path, 'utf8'), planted.body,
        `${planted.name} is no longer exactly the planted canary`);
      assert.equal(fs.lstatSync(path).mode & 0o7777, planted.mode,
        `the app must not change the permissions of ${planted.name}`);
    }
    // Anything else credential-shaped anywhere under the isolated HOME is the
    // app's doing - including a copy of a fixture at any other path, because the
    // exemption is by exact relative path, not by name pattern.
    const plantedPaths = new Set(PLANTED_FILES.map(entry => entry.name));
    const suspicious = fs.readdirSync(TEMP_HOME, { recursive: true })
      .map(name => String(name))
      .filter(name => /token|credential|secret|\.pem$|id_rsa|\.key$/i.test(name))
      .filter(name => !plantedPaths.has(name));
    assert.deepEqual(suspicious, [], `the app created credential-shaped files: ${suspicious.join(', ')}`);
  });
});

/** Sorted listing of a tree, used to prove nothing was written where it must not be. */
function tree(root, skip = DATA) {
  const out = [];
  const walk = (dir, rel) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = join(dir, name);
      if (full === skip) continue;
      const stat = fs.lstatSync(full);
      out.push(`${rel}${name} ${stat.isDirectory() ? 'd' : 'f'} ${(stat.mode & 0o7777).toString(8)} ${stat.isDirectory() ? '-' : stat.size}`);
      if (stat.isDirectory()) walk(full, `${rel}${name}/`);
    }
  };
  walk(root, '');
  return out;
}

/* ------------------------------------------------------------------ *
 * FC-9. Local data leaks — swept over the whole transcript
 * ------------------------------------------------------------------ */

describe('FC-9 local data leaks', { skip: SKIP }, () => {
  const api = () => transcript.filter(entry => (entry.path || '').startsWith('/api/'));

  test('storeId identifies the store without disclosing where it lives', async () => {
    const body = await state();
    assert.doesNotMatch(body.storeId, /[/\\]/, 'storeId must not be a filesystem path');
    for (const [what, value] of [['the data directory', DATA], ['the temporary HOME', TEMP_HOME], ['the real HOME', REAL_HOME]]) {
      assert.ok(!body.storeId.includes(value), `storeId discloses ${what}`);
    }
    if (REAL_USER.length >= 4) assert.ok(!body.storeId.includes(REAL_USER), 'storeId discloses the OS user name');
  });

  test('every API error is a plain JSON { error } with no stack trace or internals', () => {
    for (const entry of api()) {
      if (entry.status < 400) continue;
      assert.match(entry.headers['content-type'] || '', /application\/json/i,
        `${entry.label} -> ${entry.status}: an API error must be JSON`);
      let parsed;
      try {
        parsed = JSON.parse(entry.body);
      } catch {
        assert.fail(`${entry.label} -> ${entry.status}: error body is not JSON: ${entry.body.slice(0, 160)}`);
      }
      assert.deepEqual(Object.keys(parsed).sort(), ['error'],
        `${entry.label} -> ${entry.status}: an error body must carry exactly { error }, got ${Object.keys(parsed).join(',')}`);
      assert.doesNotMatch(entry.body, /\\n\s*at\s|"stack"|node:internal|node_modules/,
        `${entry.label} -> ${entry.status}: error body leaks a stack trace or internal path`);
    }
  });

  test('no response in the entire run leaked a local secret, path or user name', () => {
    const secrets = [
      ['the fake credential canary', CRED_CANARY],
      ['the outside-the-root file canary', FILE_CANARY],
      ['the canary environment variable', ENV_CANARY],
      ['the temporary HOME path', TEMP_HOME],
      ['the data directory path', DATA],
      ['the real home directory', REAL_HOME],
      ['the node executable path', process.execPath],
    ];
    if (REAL_USER.length >= 4) secrets.push(['the OS user name', REAL_USER]);
    for (const entry of transcript) {
      const haystack = entry.body + '\n' + JSON.stringify(entry.headers || {});
      for (const [what, secret] of secrets) {
        assert.ok(!haystack.includes(secret), `${entry.label} -> ${entry.status} leaked ${what}`);
      }
      assert.doesNotMatch(haystack, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, `${entry.label} leaked a private key`);
      assert.doesNotMatch(haystack, /root:[x*]?:0:0/, `${entry.label} leaked a passwd-shaped file`);
      assert.doesNotMatch(haystack, /\n\s+at\s+\S+\s+\(/, `${entry.label} leaked a stack trace`);
    }
  });

  test('no response in the entire run granted cross-origin access or set a cookie', () => {
    for (const entry of transcript) {
      for (const header of ['access-control-allow-origin', 'access-control-allow-credentials', 'set-cookie', 'x-powered-by']) {
        assert.equal((entry.headers || {})[header], undefined, `${entry.label} -> ${entry.status} sent ${header}`);
      }
    }
  });

  test('the app wrote nothing outside the data directory it was given', () => {
    const expected = ['.aigentry d 700', '.aigentry-credentials f 600', 'secret-outside-root.txt f 600'];
    const actual = tree(TEMP_HOME).map(line => line.split(' ').slice(0, 3).join(' '));
    assert.deepEqual(actual, expected,
      `the isolated HOME must contain only the planted fixtures and the given data directory, found: ${actual.join(' | ')}`);
  });

  test('the transcript is non-trivial: the sweep actually observed traffic', () => {
    assert.ok(transcript.length > 150,
      `only ${transcript.length} responses were recorded; the leak sweep is only meaningful over a full run`);
    assert.ok(api().some(entry => entry.status === 200), 'the run never saw a successful API response');
    assert.ok(api().some(entry => entry.status >= 400), 'the run never saw a refused API response');
  });
});
