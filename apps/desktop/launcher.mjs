/**
 * Aigentry desktop launcher (task #1366).
 *
 *   node apps/desktop/launcher.mjs --data DIR [--port 7777] [--host 127.0.0.1]
 *                                  [--server path] [--timeout 20000] [--no-open]
 *
 * One visible command that starts the local server, waits until it really
 * answers the shared GET /api/state contract, and then opens the workbench in
 * the user's browser. Nothing else:
 *   - the server is a *foreground child* of this process. Its output goes to
 *     this terminal, Ctrl-C stops it, and this process exits with the child's
 *     exit code. There is no detached process, no daemon, no background
 *     service and no restart loop;
 *   - the address is loopback-only by construction. --host accepts the three
 *     loopback literals and nothing else, so this launcher cannot publish the
 *     server on a LAN interface;
 *   - readiness is proven, not assumed: the browser is opened only after a 2xx
 *     /api/state answer in the contract shape. A port that is silent, or busy
 *     with something else, is reported as such;
 *   - nothing is installed, downloaded or written. Node >= 18 builtins only, no
 *     dependency.
 *
 * The bundled server binds IPv4 loopback and accepts --data and --port.
 * Custom entries retain the host/port arguments and environment.
 */

import { spawn } from 'node:child_process';
import http from 'node:http';
import { isDeepStrictEqual, types } from 'node:util';
import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Loopback literals only. No name is resolved, so no other host is reachable. */
export const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', 'localhost', '::1']);
export const DEFAULT_PORT = 7777;
export const DEFAULT_TIMEOUT_MS = 20000;
const MIN_PORT = 1024;
const MAX_PORT = 65535;
const PROBE_PATH = '/api/state';
const PROBE_INTERVAL_MS = 250;
const PROBE_REQUEST_TIMEOUT_MS = 1500;
const MAX_PROBE_BYTES = 8 * 1024 * 1024;
const SHUTDOWN_GRACE_MS = 5000;

/** Where the server is looked for when --server is not given, repo-root relative. */
export const SERVER_CANDIDATES = Object.freeze([
  'apps/server/server.mjs',
  'apps/server/index.mjs',
  'apps/server/main.mjs',
  'apps/server/server.js',
  'server/server.mjs',
  'server.mjs',
]);

const HELP = `aigentry desktop launcher

  node apps/desktop/launcher.mjs [options]

  --data <DIR>          bundled server only, required absolute existing private directory (0700, no symlinks)
  --port <1024-65535>   port for the local server (default ${DEFAULT_PORT}, or $AIGENTRY_PORT)
  --host <host>         ${LOOPBACK_HOSTS.join(' | ')} (default 127.0.0.1)
  --server <path>       server entry to run (default: first of ${SERVER_CANDIDATES.length} known paths, or $AIGENTRY_SERVER)
  --timeout <ms>        how long to wait for /api/state (default ${DEFAULT_TIMEOUT_MS})
  --no-open             start the server but do not open a browser
  --help                print this and exit

The bundled server uses 127.0.0.1 for localhost and cannot serve ::1.
The server runs in the foreground. Ctrl-C stops it.`;

/**
 * Parse argv (the list after `node launcher.mjs`). Returns the resolved options
 * together with every refusal found; the caller prints the refusals and exits
 * rather than guessing what was meant.
 */
export function parseArgs(argv, env = {}) {
  const options = {
    port: DEFAULT_PORT,
    host: '127.0.0.1',
    server: typeof env.AIGENTRY_SERVER === 'string' && env.AIGENTRY_SERVER !== '' ? env.AIGENTRY_SERVER : null,
    timeout: DEFAULT_TIMEOUT_MS,
    open: true,
    help: false,
  };
  const errors = [];

  if (typeof env.AIGENTRY_PORT === 'string' && env.AIGENTRY_PORT !== '') {
    const port = parsePort(env.AIGENTRY_PORT);
    if (port === null) errors.push('AIGENTRY_PORT must be an integer between ' + MIN_PORT + ' and ' + MAX_PORT);
    else options.port = port;
  }

  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    const value = () => argv[++index];
    switch (argument) {
      case '--help':
      case '-h':
        options.help = true;
        break;
      case '--no-open':
        options.open = false;
        break;
      case '--data': {
        const dir = value();
        if (options.data !== undefined) errors.push('--data may only be specified once');
        else if (typeof dir !== 'string' || !isAbsolute(dir) || dir.includes('\0')) {
          errors.push('--data requires an absolute directory path');
        } else options.data = dir;
        break;
      }
      case '--port': {
        const port = parsePort(value());
        if (port === null) errors.push('--port must be an integer between ' + MIN_PORT + ' and ' + MAX_PORT);
        else options.port = port;
        break;
      }
      case '--host': {
        const host = value();
        if (!LOOPBACK_HOSTS.includes(host)) {
          errors.push('--host must be one of ' + LOOPBACK_HOSTS.join(', ') + ' (this launcher is loopback-only)');
        } else options.host = host;
        break;
      }
      case '--server': {
        const path = value();
        if (typeof path !== 'string' || path === '') errors.push('--server needs a path');
        else options.server = path;
        break;
      }
      case '--timeout': {
        const timeout = Number(value());
        if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 600000) {
          errors.push('--timeout must be an integer between 1000 and 600000 milliseconds');
        } else options.timeout = timeout;
        break;
      }
      default:
        errors.push('Unknown argument: ' + String(argument));
    }
  }
  return { options, errors };
}

function parsePort(value) {
  if (typeof value !== 'string' || !/^[0-9]{1,5}$/.test(value)) return null;
  const port = Number(value);
  return port >= MIN_PORT && port <= MAX_PORT ? port : null;
}

/** The browsable URL. IPv6 is bracketed; nothing else is ever formatted here. */
export function buildUrl(host, port) {
  const authority = host.includes(':') ? '[' + host + ']' : host;
  return 'http://' + authority + ':' + port + '/';
}

/**
 * The command that opens a URL in the user's default browser, per platform, as
 * argv - never a shell string, so the URL cannot be interpreted as syntax.
 * Returns null on a platform with no known handler.
 */
export function openCommand(platform, url) {
  if (platform === 'darwin') return { command: 'open', args: [url] };
  // rundll32 instead of `cmd /c start`: no shell, no quoting rules, no window.
  if (platform === 'win32') return { command: 'rundll32', args: ['url.dll,FileProtocolHandler', url] };
  if (platform === 'linux' || platform === 'freebsd' || platform === 'openbsd') {
    return { command: 'xdg-open', args: [url] };
  }
  return null;
}

/**
 * True only for a GET /api/state body in the shared contract shape - the same
 * gate the Obsidian view applies. Duplicated on purpose: the three clients run
 * in three runtimes (Node ESM, Obsidian CommonJS, browser) and sharing one
 * module across them would mean a bundler, which the brief forbids.
 */
export function isStateShape(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value.schemaVersion !== 1) return false;
  if (typeof value.slots !== 'number' || !Number.isFinite(value.slots)) return false;
  for (const key of ['records', 'conflicts', 'sessions', 'hosts', 'devices']) {
    if (!Array.isArray(value[key])) return false;
  }
  const capabilities = value.capabilities;
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) return false;
  if (typeof capabilities.sessions !== 'boolean') return false;
  return typeof value.storeId === 'string';
}

/** Resolve the server entry to an existing absolute file, or report the search. */
export function resolveServerEntry(root, explicit, exists = existsSync) {
  if (explicit) {
    const path = isAbsolute(explicit) ? explicit : resolve(root, explicit);
    if (!exists(path)) return { ok: false, reason: 'Server entry not found: ' + path };
    return { ok: true, path };
  }
  for (const candidate of SERVER_CANDIDATES) {
    const path = resolve(root, candidate);
    if (exists(path)) return { ok: true, path };
  }
  return {
    ok: false,
    reason: 'No server entry found. Looked for:\n  ' + SERVER_CANDIDATES.map(c => resolve(root, c)).join('\n  ') +
      '\nPass --server <path> to point at it.',
  };
}

/** One /api/state probe. Resolves to a reason string instead of throwing. */
function probeOnce(host, port) {
  return new Promise(resolvePromise => {
    const request = http.request({
      host,
      port,
      path: PROBE_PATH,
      method: 'GET',
      timeout: PROBE_REQUEST_TIMEOUT_MS,
      headers: { accept: 'application/json' },
    }, response => {
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_PROBE_BYTES) {
          request.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        const status = response.statusCode ?? 0;
        if (status < 200 || status > 299) {
          resolvePromise({ ok: false, reason: PROBE_PATH + ' answered HTTP ' + status });
          return;
        }
        try {
          const state = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!isStateShape(state)) {
            resolvePromise({ ok: false, reason: PROBE_PATH + ' answered, but not in the aigentry state contract shape' });
            return;
          }
          resolvePromise({ ok: true, state });
        } catch (error) {
          resolvePromise({ ok: false, reason: PROBE_PATH + ' answered with invalid JSON: ' + error.message });
        }
      });
    });
    request.on('timeout', () => request.destroy(new Error('request timed out')));
    request.on('error', error => resolvePromise({ ok: false, reason: error.message }));
    request.end();
  });
}

const sleep = ms => new Promise(done => setTimeout(done, ms));

/** Poll until the server answers the contract, the deadline passes, or it exits. */
async function waitForServer(host, port, timeoutMs, stillRunning) {
  const deadline = Date.now() + timeoutMs;
  let last = { ok: false, reason: 'no attempt made' };
  while (Date.now() < deadline) {
    if (!stillRunning()) return { ok: false, reason: 'the server process exited before it answered' };
    last = await probeOnce(host, port);
    if (last.ok) return last;
    await sleep(PROBE_INTERVAL_MS);
  }
  return { ok: false, reason: 'timed out after ' + timeoutMs + 'ms (last: ' + last.reason + ')' };
}

// Match the installed CLI and the bundled store's private-root requirements.
// The server can create a missing root, so check it before starting the child.
function checkedDataDirectory(data) {
  if (!data) throw new Error('--data DIR is required for the bundled server');
  const dir = resolve(data);
  try {
    if (realpathSync(dir) !== dir) throw new Error('symlink');
    const stat = statSync(dir);
    if (!stat.isDirectory()) throw new Error('not a directory');
    if (typeof process.getuid === 'function') {
      if (stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) {
        throw new Error('invalid owner or permissions');
      }
      accessSync(dir, constants.R_OK | constants.W_OK | constants.X_OK);
    }
  } catch {
    throw new Error('--data must be an existing accessible private directory owned by you (0700, no symlinks)');
  }
  return dir;
}

function exactFields(value, names) {
  if (!value || typeof value !== 'object' || types.isProxy(value) ||
      Object.getPrototypeOf(value) !== Object.prototype ||
      Reflect.ownKeys(value).length !== names.length) throw new Error();
  for (const name of names) {
    const field = Object.getOwnPropertyDescriptor(value, name);
    if (!field?.enumerable || !Object.hasOwn(field, 'value')) throw new Error();
  }
}

function synchronous(value) {
  if (types.isPromise(value)) {
    // Only attach a rejection handler to a plain promise without a custom constructor.
    if (Object.getPrototypeOf(value) === Promise.prototype && !Object.hasOwn(value, 'constructor')) {
      Promise.prototype.then.call(value, undefined, () => {});
    }
    throw new Error();
  }
  return value;
}

// In-process only. The owner retains the device and supplies a fresh grant per start.
export async function startPairedDesktop(options) {
  try {
    exactFields(options, ['data', 'port', 'owner']);
    const { data, port, owner } = options;
    if (typeof data !== 'string' || !data.trim() ||
        !Number.isInteger(port) || port < 0 || port > 65535) throw new Error();
    exactFields(owner, ['acquire', 'live']);
    if (!Object.isFrozen(owner)) throw new Error();
    for (const fn of [owner.acquire, owner.live]) {
      if (typeof fn !== 'function' || types.isProxy(fn) ||
          types.isAsyncFunction(fn) || types.isGeneratorFunction(fn)) throw new Error();
    }
    const root = checkedDataDirectory(data);
    const grant = synchronous(owner.acquire());
    exactFields(grant, ['device', 'scope', 'authorize']);
    if (!Object.isFrozen(grant)) throw new Error();
    let revoked = false;
    function live() {
      if (revoked) return false;
      try {
        if (synchronous(owner.live(grant)) === true) return true;
      } catch { /* Loss of the owner ends this activation. */ }
      revoked = true;
      return false;
    }
    if (!live()) throw new Error();
    const { startDesktopEditor } = await import('../server/main.mjs');
    return await startDesktopEditor({ data: root, port, editorIntent: grant }, live);
  } catch {
    throw new Error('Paired desktop unavailable');
  }
}

function requireRecovery(ok) {
  if (!ok) throw new Error();
}

function checkGrant(grant, method) {
  exactFields(grant, ['live', method]);
  requireRecovery(Object.isFrozen(grant));
  for (const fn of [grant.live, grant[method]]) {
    requireRecovery(typeof fn === 'function' && !types.isProxy(fn) &&
      !types.isAsyncFunction(fn) && !types.isGeneratorFunction(fn));
  }
}

function approvedBatch(snapshot, inspection, scope, authorize, entityKey) {
  const { deviceId, source } = scope;
  const { edits } = snapshot;
  requireRecovery(edits.length > 0 && isDeepStrictEqual(snapshot,
    { version: 1, deviceId, source, since: 0, blocked: false, edits }));
  const keys = new Set();
  const ids = new Set();
  requireRecovery(inspection.length === edits.length);
  for (const [i, row] of edits.entries()) {
    const { delivery } = row;
    const { changeId } = delivery;
    const key = entityKey(delivery);
    requireRecovery(isDeepStrictEqual(row, { delivery, status: 'pending' }) &&
      delivery.device === deviceId && delivery.source === source && delivery.base === 0 &&
      !keys.has(key) && !ids.has(changeId) &&
      isDeepStrictEqual(inspection[i], { changeId, delivery: 'pending' }));
    keys.add(key);
    ids.add(changeId);
    Object.freeze(delivery.body); // The editor admitted only flat text fields.
    Object.freeze(delivery);
    Object.freeze(row);
  }
  Object.freeze(edits);
  Object.freeze(snapshot);
  for (const { delivery } of edits) authorize(delivery);
}

// The peer channel constructs and verifies the signed envelopes. Restrict
// their payloads here, before disclosure and again after authentication.
function recoveryPass(snapshot, entityKey, exchange, live) {
  const { edits, deviceId, since } = snapshot;
  const committed = [];
  const changes = [];
  let phase = 'hello';
  function match(request) {
    const next = edits[committed.length];
    const proof = next ? request.delivery?.proof : request.query?.proof;
    requireRecovery(typeof proof === 'string' && proof.length > 0 &&
      isDeepStrictEqual(request, next
        ? { op: 'push', delivery: { ...next.delivery, proof } }
        : { op: 'pull', query: { device: deviceId, since, proof } }));
  }

  async function send(frame) {
    live();
    requireRecovery(frame.type === phase && (phase === 'hello' || phase === 'commit'));
    if (phase === 'hello') requireRecovery(!Object.hasOwn(frame, 'request'));
    else match(frame.request);
    phase = phase === 'hello' ? 'commit' : 'result';
    const reply = await exchange(frame);
    live();
    return reply;
  }

  function fence(request, response) {
    live();
    if (request === undefined) return committed.length > 0;
    requireRecovery(phase === 'result');
    match(request);
    const next = edits[committed.length];
    if (next) {
      const { delivery } = next;
      const { source, kind, id, changeId, body } = delivery;
      const key = entityKey(delivery);
      // A dedicated journal has one initial registration and one slot per write.
      const enrollmentSeq = 1;
      const seq = enrollmentSeq + committed.length + 1;
      const commit = response.ack?.commit;
      const ack = { changeId, seq, commit };
      requireRecovery(typeof commit === 'string' && /^receipt:[1-9]\d{0,15}:[a-f0-9]{16}$/.test(commit) &&
        commit.split(':')[1] === String(seq) &&
        isDeepStrictEqual(response, { status: 'committed', key, revision: 1, ack }));
      committed.push({ delivery, status: 'committed', ack });
      changes.push({ key, source, kind, id, changeId, body, revision: 1, seq });
      phase = 'hello';
    } else {
      requireRecovery(isDeepStrictEqual(response,
        { status: 'ok', deviceId, cursor: changes.at(-1).seq, changes }));
      phase = 'done';
    }
    return live();
  }

  function verify(doc, sides) {
    requireRecovery(phase === 'done' && isDeepStrictEqual(sides, changes) &&
      isDeepStrictEqual(doc, { ...snapshot, edits: committed, since: changes.at(-1).seq }));
  }
  return { send, fence, verify };
}

/**
 * One explicit activation by a trusted in-process owner. The host holds
 * exclusive roots across handoff, binds both grants to these keys and paths,
 * and owns cancellation, admission and drain of the dedicated enrolled peer.
 * Its exchange must check admission before disclosure and mutation, verify
 * journal receipts/content and retain evidence for ambiguous outcomes.
 */
export async function runPairedWorker(input) {
  try {
    exactFields(input, ['data', 'port', 'options', 'scope', 'offline', 'transport', 'exchange', 'signal']);
    const { data, port, options, scope, offline, transport, exchange, signal } = input;
    checkGrant(offline, 'authorize');
    checkGrant(transport, 'confirm');
    requireRecovery(offline !== transport && typeof exchange === 'function' && !types.isProxy(exchange));
    const identity = ['deviceId', 'source', 'serverId', 'storeId', 'generation'];
    exactFields(scope, [...identity, 'originStoreId', 'user', 'task', 'session', 'attempt', 'purpose']);
    requireRecovery(Object.isFrozen(scope) && scope.source === 'current' &&
      scope.purpose === 'offline-pending-only' && !types.isProxy(options));
    const fields = ['directory', 'directoryId', 'privateKey', 'serverKey', ...identity];
    if (Object.hasOwn(options, 'intervalMs')) fields.push('intervalMs');
    if (!Object.hasOwn(options, 'source')) fields.splice(fields.indexOf('source'), 1);
    exactFields(options, fields);
    const config = Object.freeze({ source: 'current', ...options });
    requireRecovery(identity.every(name => config[name] === scope[name]));
    requireRecovery(typeof data === 'string' && data.trim() && Number.isInteger(port) &&
      port >= 0 && port <= MAX_PORT && typeof config.directory === 'string');
    const root = checkedDataDirectory(data);
    const directory = checkedDataDirectory(config.directory);
    requireRecovery(directory === config.directory && root !== directory &&
      !root.startsWith(directory + '/') && !directory.startsWith(root + '/'));

    const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted').get;
    let handle, lost = false;
    function stop() {
      lost = true;
      handle?.stop();
    }
    function live() {
      try {
        requireRecovery(!lost && !aborted.call(signal) && synchronous(offline.live()) === true &&
          !aborted.call(signal) && synchronous(transport.live()) === true && !aborted.call(signal) && !lost);
        return true;
      } catch {
        stop();
        throw new Error();
      }
    }
    function approve(fn) {
      live();
      requireRecovery(synchronous(fn()) === true);
      live();
    }
    live();
    EventTarget.prototype.addEventListener.call(signal, 'abort', stop, { once: true });
    try {
      const { openLocalDevice } = await import('../../modules/sync/local-device.mjs');
      live();
      const { __internals: { entityKey } } = await import('../../modules/sync/replica.mjs');
      live();
      // Leave interrupted publications untouched for explicit reconciliation.
      requireRecovery(!existsSync(resolve(directory, '.next')));
      handle = openLocalDevice(config);
      live();
      const { snapshot, enqueue } = handle;
      // Startup normally replays missing intents. This inspection grants no
      // new enqueue, and uses the original lease functions even after drain.
      const grant = Object.freeze({ scope, device: Object.freeze({ snapshot, enqueue }), authorize: () => false });
      const owner = Object.freeze({ acquire: () => grant, live: candidate => candidate === grant && live() });
      const server = await startPairedDesktop({ data: root, port, owner });
      try {
        live();
      } finally {
        await new Promise((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve());
          server.closeAllConnections?.();
        });
      }
      live();
      const inspection = await server.inspectDeliveries(grant);
      live();
      const initial = await snapshot();
      live();
      requireRecovery((await handle.changes()).length === 0);
      live();
      approvedBatch(initial, inspection, scope, row => approve(() => offline.authorize(scope, row)), entityKey);
      const pass = recoveryPass(initial, entityKey, exchange, live);
      live();
      handle.close();
      handle = undefined;
      live();
      requireRecovery(!existsSync(resolve(directory, '.next')));
      handle = openLocalDevice({ ...config, exchange: pass.send }, pass.fence);
      live();
      requireRecovery(isDeepStrictEqual(await handle.snapshot(), initial));
      live();
      requireRecovery((await handle.changes()).length === 0);
      live();
      approve(() => transport.confirm(scope, initial));
      requireRecovery(await handle.reconnect() === 'ok');
      live();
      const saved = await handle.snapshot();
      live();
      pass.verify(saved, await handle.changes());
      live();
    } finally {
      try {
        handle?.close();
      } finally {
        EventTarget.prototype.removeEventListener.call(signal, 'abort', stop);
      }
    }
    live();
  } catch {
    throw new Error('Paired recovery unavailable');
  }
}

async function main(argv, env, platform) {
  const { options, errors } = parseArgs(argv, env);
  if (options.help) {
    console.log(HELP);
    return 0;
  }
  if (errors.length > 0) {
    for (const error of errors) console.error('error: ' + error);
    console.error('\n' + HELP);
    return 2;
  }

  const here = dirname(fileURLToPath(import.meta.url));
  const root = resolve(here, '..', '..');
  const entry = resolveServerEntry(root, options.server);
  if (!entry.ok) {
    console.error('error: ' + entry.reason);
    return 2;
  }

  const bundled = resolve(root, 'apps/server/main.mjs');
  let serverArgs;
  try {
    if (entry.path === bundled || (existsSync(bundled) && realpathSync(entry.path) === realpathSync(bundled))) {
      if (options.host === '::1') throw new Error('the bundled server only listens on 127.0.0.1, not ::1');
      options.host = '127.0.0.1';
      serverArgs = ['--data', checkedDataDirectory(options.data)];
    } else {
      if (options.data !== undefined) throw new Error('--data cannot be used with a custom server');
      serverArgs = ['--host', options.host];
    }
  } catch (error) {
    console.error('error: ' + error.message);
    return 2;
  }

  const url = buildUrl(options.host, options.port);
  console.log('aigentry: starting ' + entry.path);
  console.log('aigentry: address  ' + url + ' (loopback only)');

  const child = spawn(process.execPath, [entry.path, ...serverArgs, '--port', String(options.port)], {
    cwd: root,
    // Inherited stdio is the point: the server is visible in this terminal.
    stdio: 'inherit',
    env: { ...env, AIGENTRY_HOST: options.host, AIGENTRY_PORT: String(options.port), PORT: String(options.port) },
  });

  let exited = null;
  child.on('exit', (code, signal) => { exited = { code, signal }; });
  child.on('error', error => {
    console.error('error: could not start the server: ' + error.message);
    exited = { code: 1, signal: null };
  });

  const stop = signal => {
    if (exited === null) child.kill(signal);
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));

  const ready = await waitForServer(options.host, options.port, options.timeout, () => exited === null);
  if (!ready.ok) {
    console.error('error: the local server did not become ready: ' + ready.reason);
    if (exited === null) {
      child.kill('SIGTERM');
      await Promise.race([new Promise(done => child.once('exit', done)), sleep(SHUTDOWN_GRACE_MS)]);
      if (exited === null) child.kill('SIGKILL');
    }
    return 1;
  }

  console.log('aigentry: ready — ' + ready.state.records.length + ' records, ' +
    ready.state.conflicts.length + ' conflicts, store ' + ready.state.storeId);

  if (options.open) {
    const opener = openCommand(platform, url);
    if (!opener) console.log('aigentry: no known browser opener for ' + platform + ' — open ' + url + ' yourself');
    else {
      const result = spawn(opener.command, opener.args, { stdio: 'ignore' });
      result.on('error', error => console.log('aigentry: could not open a browser (' + error.message + ') — open ' + url + ' yourself'));
    }
  } else {
    console.log('aigentry: --no-open — open ' + url + ' yourself');
  }

  console.log('aigentry: serving in the foreground. Press Ctrl-C to stop.');
  if (exited !== null) return exited.code ?? 0;
  const result = await new Promise(done => child.once('exit', (code, signal) => done({ code, signal })));
  if (result.signal) console.log('aigentry: server stopped (' + result.signal + ')');
  return result.code ?? 0;
}

/** Only run when this file is the entry point, so tests can import the helpers. */
function invokedDirectly() {
  const entry = process.argv[1];
  if (typeof entry !== 'string' || entry === '') return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  process.exitCode = await main(process.argv.slice(2), process.env, process.platform);
}
