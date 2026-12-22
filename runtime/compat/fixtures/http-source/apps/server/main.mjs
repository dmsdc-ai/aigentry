/**
 * Local product server for the aigentry task/note web UI (task #1366).
 *
 *   node apps/server/main.mjs --data <private root> [--port <n>] [--sync-config FILE]
 *   import { startServer } from './apps/server/main.mjs';
 *   const server = await startServer({ data: '/private/root', port: 0 });
 *
 * Node builtins only - no dependency, no framework, no bundler, no CDN. The
 * socket is bound to 127.0.0.1 and nothing else: there is no --host flag, no
 * 0.0.0.0 path and no CORS header anywhere in this tree, so the surface cannot
 * be exposed to another machine by configuration. A connection whose peer is not
 * a loopback address is destroyed before a request is parsed, and every request
 * must address the loopback authority this process is listening on.
 *
 * Surface, exactly:
 *
 *   GET  /, /index.html, /sw.js, /manifest.webmanifest, /icon.svg   apps/web
 *   GET  /api/terminal         terminal evidence for this server process
 *   GET  /api/state            full product state + session surface
 *   POST /api/change           one idempotent record change            X-Aigentry: 1
 *   POST /api/resolve          one conflict resolution                 X-Aigentry: 1
 *   GET  /api/session-state    sessions, hosts, capabilities
 *   POST /api/sync             signed device push/pull (opt-in only)   X-Aigentry: 1
 *   POST /api/session          one session action on a verified host   X-Aigentry: 1
 *
 * Any other path is 404, any other method is 405, and every non-2xx body is the
 * JSON object { error }. Durability, idempotency and conflict retention belong to
 * modules/tasks/store.mjs, which is the only writer of <data root>/store; the
 * operational queue is never read or written by this server.
 *
 * Sessions are supplied by the separately owned apps/server/sessions.mjs through
 * an optional dynamic import. When it is absent the server reports
 * capabilities.sessions === false with empty sessions, hosts and devices, and
 * refuses POST /api/session with 503 - it never simulates a session or a host.
 */
import * as http from 'node:http';
import * as fs from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { types } from 'node:util';

import {
  HttpError, badRequest, notFound, isLoopbackAddress,
  readJsonObject, requireOrigin, requireSameOrigin, sendError, sendJson,
} from './http.mjs';
import { isStaticPath, serveStatic } from './static.mjs';
import * as storeApi from './store-api.mjs';
const { applyChange, applyResolve, buildState, openDataStore } = storeApi;
import { loadSessionBridge } from './session-bridge.mjs';
import { logEvent, describeError } from './log.mjs';

/** Loopback only. A fixed default keeps a service worker's origin stable. */
const LOOPBACK_HOST = '127.0.0.1';
export const EDITOR_INTENT_VERSION = 1;
export const DEFAULT_PORT = 8787;

const WEB_DIR = fileURLToPath(new URL('../web/', import.meta.url));

const READ_METHODS = Object.freeze(['GET', 'HEAD']);

function requireMethod(req, res, allowed) {
  if (allowed.includes(req.method)) return true;
  sendError(res, 405, `${req.method} is not allowed here`, { Allow: allowed.join(', ') });
  return false;
}

/** Route one request. Throws HttpError for every refusal. */
async function route(req, res, pathname, origin, context) {
  const { dataStore, sessions } = context;
  if (context.desktopCheck) {
    if (!context.desktopReady || pathname === '/api/resolve') throw new Error('Desktop unavailable');
    context.desktopCheck();
  }
  context.managed?.check();
  function respond(body) {
    context.managed?.check(pathname === '/api/change' ? body.receipt : undefined);
    if (context.desktopCheck) {
      context.desktopCheck();
      if (!context.desktopReady) throw new Error('Desktop unavailable');
    }
    sendJson(res, 200, body);
  }

  if (isStaticPath(pathname)) {
    if (!requireMethod(req, res, READ_METHODS)) return;
    serveStatic(res, WEB_DIR, pathname);
    return;
  }

  if (pathname === '/api/terminal') {
    if (!requireMethod(req, res, ['GET'])) return;
    const sent = req.headers.origin;
    const site = req.headers['sec-fetch-site'];
    if (sent !== undefined && (typeof sent !== 'string' || sent.toLowerCase() !== origin)) {
      throw new HttpError(403, 'cross-origin request refused');
    }
    if (site !== undefined && site !== 'same-origin' && site !== 'none') {
      throw new HttpError(403, 'cross-site request refused');
    }
    const { terminalObservation } = await import('../../modules/terminals/hosts.mjs');
    respond(terminalObservation('server'));
    return;
  }

  if (pathname === '/api/state') {
    if (!requireMethod(req, res, READ_METHODS)) return;
    const view = await sessions.view();
    context.managed?.active();
    const state = buildState(dataStore, view);
    respond(context.desktopCheck && req.method === 'GET' ? { ...state, desktopEditor: true } : state);
    return;
  }

  if (pathname === '/api/session-state') {
    if (!requireMethod(req, res, READ_METHODS)) return;
    const view = await sessions.view();
    respond({ sessions: view.sessions, hosts: view.hosts, capabilities: view.capabilities });
    return;
  }

  if (pathname === '/api/sync' && context.sync) {
    if (!requireMethod(req, res, ['POST'])) return;
    requireSameOrigin(req, origin);
    const body = await readJsonObject(req);
    respond(await context.sync(body));
    return;
  }

  if (pathname === '/api/change' || pathname === '/api/resolve' || pathname === '/api/session') {
    if (!requireMethod(req, res, ['POST'])) return;
    requireSameOrigin(req, origin);
    const body = await readJsonObject(req);
    if (pathname === '/api/change') {
      respond(await applyChange(dataStore, body));
      return;
    }
    if (pathname === '/api/resolve') {
      respond(applyResolve(dataStore, body));
      return;
    }
    context.managed?.active();
    context.desktopCheck?.();
    respond(await sessions.act(body));
    return;
  }

  throw notFound('not found');
}

function handleFailure(res, error, pathname) {
  if (res.headersSent || res.writableEnded) return;
  if (error instanceof HttpError) {
    if (error.status >= 500) logEvent('request.failed', { path: pathname, status: error.status, reason: error.message });
    sendError(res, error.status, error.expose ? error.message : 'request refused');
    return;
  }
  logEvent('request.error', { path: pathname, reason: describeError(error) });
  sendError(res, 500, 'internal server error');
}

function createHandler(context) {
  return async function handler(req, res) {
    let pathname = '-';
    try {
      // Defence in depth: the listener is loopback-bound, and a peer that is
      // somehow not loopback is dropped without parsing anything further.
      if (!isLoopbackAddress(req.socket.remoteAddress)) {
        req.destroy();
        return;
      }
      // Origin-form targets only: an absolute or protocol-relative target is
      // refused rather than parsed into somebody else's authority.
      if (typeof req.url !== 'string' || !req.url.startsWith('/') || req.url.startsWith('//')) {
        throw badRequest('unsupported request target');
      }
      const origin = requireOrigin(req, context.port);
      // The path is matched as received - never decoded, never normalized.
      pathname = new URL(req.url, origin).pathname;
      await route(req, res, pathname, origin, context);
    } catch (error) {
      if (context.desktopCheck) {
        handleFailure(res, new HttpError(503, 'desktop request refused'), '-');
      } else if (context.managed) {
        handleFailure(res, new HttpError(503, 'managed request refused'), '-');
      } else handleFailure(res, error, pathname);
    }
  };
}

// Socket closure can precede completion of a disconnected client's sync.
// Stop admission before taking the snapshot, including requests reading JSON.
function attachSyncCleanup(server, context) {
  const handle = context.sync;
  const pending = new Set();
  let stopping = false;
  let cleanup;

  context.sync = async body => {
    if (stopping) throw new HttpError(503, 'server stopping');
    const operation = Promise.resolve().then(() => handle(body));
    pending.add(operation);
    try {
      return await operation;
    } finally {
      pending.delete(operation);
    }
  };

  async function drain() {
    if (pending.size) await Promise.allSettled(pending);
    try {
      handle.close?.();
    } catch (error) {
      logEvent('sync.close.failed', { reason: describeError(error) });
      return error;
    }
  }

  function release() {
    stopping = true;
    return cleanup ??= drain();
  }

  context.sync.close = release;
  server.once('close', release);
  const close = server.close;
  server.close = function (callback) {
    stopping = true;
    return close.call(this, function (error) {
      release().then(failure => callback?.call(this, error || failure));
    });
  };
}

/**
 * Start the server. Resolves once the socket is listening, so the returned
 * http.Server always has an address. `port: 0` picks a free port.
 */
export async function startServer(options = {}) {
  if (types.isProxy(options)) throw new Error('startServer: invalid options');
  const intent = Object.getOwnPropertyDescriptor(options, 'editorIntent');
  if (intent ? !Object.hasOwn(intent, 'value') : 'editorIntent' in options) {
    throw new Error('startServer: invalid editor intent');
  }
  const managed = intent && storeApi.managedCandidate(intent.value);
  if (managed && ('sync' in options || 'replicaImport' in options)) {
    throw new Error('startServer: incompatible editor options');
  }
  try {
    return await startLocal(options, intent, managed);
  } catch (error) {
    if (managed) throw new Error('managed server unavailable');
    throw error;
  }
}

// Embedding only. Snapshot own data properties before the first async handoff.
// The offline editor and connected importer hold different device leases.
export async function startPairedServer(options) {
  return startPaired(options);
}

// Separate embedding entry so ordinary options can never select strict saves.
export async function startDesktopEditor(options, live) {
  if (typeof live !== 'function' || types.isProxy(live)) throw new Error('Invalid desktop owner');
  return startPaired(options, live);
}

async function startPaired(options, desktopLive) {
  try {
    if (!options || typeof options !== 'object' || types.isProxy(options) ||
        ![null, Object.prototype].includes(Object.getPrototypeOf(options))) throw new Error();
    const config = Object.create(null);
    for (const key of Reflect.ownKeys(options)) {
      const field = Object.getOwnPropertyDescriptor(options, key);
      if (!['data', 'port', 'editorIntent', 'replicaImport'].includes(key) ||
          !Object.hasOwn(field, 'value')) throw new Error();
      config[key] = field.value;
    }
    const intent = Object.getOwnPropertyDescriptor(config, 'editorIntent');
    const importing = Object.hasOwn(config, 'replicaImport');
    if (Boolean(intent) === importing || !(importing ? config.replicaImport : intent.value) ||
        ('editorIntent' in options) !== Boolean(intent) || ('replicaImport' in options) !== importing ||
        'sync' in options) throw new Error();
    if (desktopLive && !intent) throw new Error();
    return await startLocal(config, intent, false, true, desktopLive);
  } catch {
    throw new Error('Paired server unavailable');
  }
}

async function startLocal(options, intent, managed, paired = false, desktopLive) {
  for (const key of Object.keys(options)) {
    if (!['data', 'port', 'sync', 'editorIntent', 'replicaImport'].includes(key)) throw new Error(`startServer: unknown option ${key}`);
  }
  const { data, port = DEFAULT_PORT } = options;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('startServer: port must be an integer between 0 and 65535');
  }
  const root = managed ? storeApi.preflightManagedEditor(data, intent.value) : data;
  const dataStore = managed || paired ? openDataStore(root, { existing: true }) : openDataStore(root);
  if (paired) {
    await storeApi.bindOrdinaryEditor(dataStore, intent?.value, options.replicaImport);
    storeApi.checkPairedStartup(dataStore);
  }
  let subscribe;
  const field = Object.getOwnPropertyDescriptor(options, 'replicaImport');
  if (!managed && field && Object.hasOwn(field, 'value') && field.value) {
    const { prepareReplicaImport } = await import('./store-api.mjs');
    if (typeof prepareReplicaImport !== 'function') throw new Error('startServer: replicaImport requires prepareReplicaImport');
    subscribe = prepareReplicaImport(dataStore, options);
    if (paired && !subscribe) throw new Error('Invalid paired importer');
  }
  const sessions = await loadSessionBridge();

  const context = { dataStore, sessions, port };
  if (desktopLive) {
    context.desktopReady = false;
    context.desktopCheck = () => {
      if (desktopLive() !== true) throw new Error('Desktop unavailable');
      storeApi.checkPairedStartup(dataStore);
    };
  }
  if (!managed && options.sync !== undefined) {
    const { createDeviceSync } = await import('./device-sync.mjs');
    context.sync = createDeviceSync(dataStore.root, options.sync);
  }
  let server;
  let replica;
  function stopReplica() {
    try { replica?.stop(); } catch { logEvent('replica.stop.failed', {}); }
  }
  try {
    server = http.createServer(createHandler(context));
    if (context.sync) attachSyncCleanup(server, context);
    if (intent) {
      const { editorService } = await import('./store-api.mjs');
      if (typeof editorService !== 'function') throw new Error('startServer: editorIntent requires editorService');
      const editor = await editorService(dataStore, intent.value, desktopLive);
      if (paired && !editor) throw new Error('Invalid paired editor');
      if (!!managed !== !!editor?.check) throw new Error('editor configuration changed');
      if (managed) context.managed = editor;
      if (editor) {
        dataStore.editor = editor;
        if (desktopLive) Object.defineProperty(server, 'inspectDeliveries', {
          value: editor.inspectDeliveries,
        });
        const close = server.close;
        server.once('close', editor.stop);
        server.close = function (callback) {
          if (desktopLive) context.desktopReady = false;
          const drained = editor.stop();
          return close.call(this, function (error) {
            drained.then(() => callback?.call(this, error));
          });
        };
      }
    }
    if (subscribe) {
      try {
        replica = await subscribe(server);
        if (paired && !replica) throw new Error('Invalid paired subscription');
      } catch (error) {
        if (paired) throw error;
        // An unavailable device or refused grant leaves the local editor usable.
        logEvent('replica.unavailable', {});
      }
      if (replica) {
        server.once('close', stopReplica);
        const close = server.close;
        server.close = function (...args) {
          stopReplica();
          return close.apply(this, args);
        };
      }
    }
    server.headersTimeout = 10_000;
    server.requestTimeout = 30_000;
    server.keepAliveTimeout = 5_000;
    server.on('clientError', (error, socket) => {
      if (!socket.destroyed) socket.destroy();
    });

    if (managed) {
      await context.managed.resume();
      context.managed.check();
    }
    if (desktopLive) context.desktopCheck();
    else if (paired) storeApi.checkPairedStartup(dataStore);
    await new Promise((resolve, reject) => {
      const onError = (error) => reject(error);
      server.once('error', onError);
      server.listen({ host: LOOPBACK_HOST, port, exclusive: true }, () => {
        server.removeListener('error', onError);
        resolve();
      });
    });
    // With port 0 the real port is only known now, and the Host guard needs it.
    context.port = server.address().port;
    if (paired) storeApi.checkPairedStartup(dataStore);
    if (managed) context.managed.active();
    else if (dataStore.editor) await dataStore.editor.resume();
    if (desktopLive) {
      context.desktopCheck();
      context.desktopReady = true;
    }
    server.on('error', (error) => logEvent('server.error', { reason: describeError(error) }));
    logEvent('server.listening', {
      url: `http://${LOOPBACK_HOST}:${context.port}/`,
      store: dataStore.storeId,
      sessions: sessions.available,
      web: fs.existsSync(WEB_DIR),
    });
    replica?.activate();
    return server;
  } catch (error) {
    stopReplica();
    const drain = dataStore.editor?.stop();
    try {
      if (server?.listening) await new Promise(resolve => server.close(resolve));
    } finally {
      await drain;
      await context.sync?.close?.();
    }
    throw error;
  }
}

const USAGE = `aigentry local product server (task/note UI, loopback only)

  node apps/server/main.mjs --data <private root> [--port <n>] [--sync-config FILE]

  --data <dir>   private data root; records live in <dir>/store (created 0700)
  --port <n>     TCP port on 127.0.0.1, 0 picks a free one (default ${DEFAULT_PORT})
  --sync-config FILE  absolute path to private Ed25519 device configuration
  --help         this text

The listening URL is printed on stdout; diagnostics are JSON lines on stderr.
`;

/** Argument parsing is strict: an unknown or malformed flag stops the server. */
export function parseArgs(argv) {
  const options = { data: undefined, port: DEFAULT_PORT, help: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--data' || arg === '--port' || arg === '--sync-config') {
      const value = argv[++index];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} requires a value`);
      if (arg === '--data') {
        options.data = value;
      } else if (arg === '--sync-config') {
        if (options.sync !== undefined || !value.startsWith('/')) {
          throw new Error('--sync-config requires one absolute path');
        }
        options.sync = value;
      } else {
        if (!/^\d{1,5}$/.test(value) || Number(value) > 65535) throw new Error('--port must be 0..65535');
        options.port = Number(value);
      }
    } else {
      throw new Error(`unknown argument ${arg}`);
    }
  }
  return options;
}

async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${describeError(error)}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (options.data === undefined) {
    process.stderr.write(`--data <private root> is required\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  let server;
  try {
    server = await startServer({ data: options.data, port: options.port, sync: options.sync });
  } catch (error) {
    process.stderr.write(`${describeError(error)}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`http://${LOOPBACK_HOST}:${server.address().port}/\n`);
  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      logEvent('server.stopping', { signal });
      server.close(error => process.exit(error ? 1 : 0));
      server.closeAllConnections?.();
    });
  }
}

/**
 * Run only when executed directly, never when imported by a test or a tool.
 * The entry path is compared both as given and as its realpath, so the guard
 * holds whether or not node resolved this module through a symlink.
 */
function invokedDirectly() {
  const entry = process.argv[1];
  if (typeof entry !== 'string' || entry === '') return false;
  const candidates = [];
  try {
    candidates.push(pathToFileURL(resolve(entry)).href);
    candidates.push(pathToFileURL(fs.realpathSync.native(entry)).href);
  } catch {
    // An entry path that cannot be resolved is not this module.
  }
  return candidates.includes(import.meta.url);
}

if (invokedDirectly()) await main(process.argv.slice(2));
