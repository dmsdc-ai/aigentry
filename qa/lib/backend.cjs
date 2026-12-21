'use strict';
/**
 * Ephemeral local backend for one QA run.
 *
 * Starts exactly the documented command of the target app
 *   node apps/server/main.mjs --data <absolute private root> --port <number>
 * as a child process bound to loopback, waits until GET /api/state answers,
 * and tears it down afterwards. An absent, crashing or silent backend is
 * reported with the child's own output instead of a timeout with no cause.
 */
const { spawn } = require('node:child_process');
const net = require('node:net');
const { BackendError } = require('./errors.cjs');

const LOOPBACK = '127.0.0.1';
const LOG_LIMIT = 16384;

/**
 * Ask the OS for a free loopback port, then hand the number to the server.
 * A sandbox that forbids listening is reported as such instead of surfacing a
 * bare EPERM from deep inside node:net.
 */
function findFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on('error', error => reject(new BackendError(
      `Could not reserve a loopback port: ${error.code || error.name} ${error.message}`,
      [
        `This environment does not allow listening on ${LOOPBACK}, so no local backend can be started here`,
        'Run the harness where a loopback listener is permitted, or pass --port <number> if one is already bound',
      ],
      '',
    )));
    probe.listen({ host: LOOPBACK, port: 0 }, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * @param {object} spec
 * @param {string} spec.appDir       cwd for the child
 * @param {string} spec.serverEntry  absolute path of main.mjs
 * @param {string} spec.dataDir      absolute private data root
 * @param {number|null} spec.port    fixed port, or null for an ephemeral one
 * @param {number} spec.readyTimeoutMs
 * @returns {Promise<{origin:string, port:number, pid:number, command:string, logTail:()=>string, stop:()=>Promise<void>}>}
 */
async function startBackend(spec) {
  const port = spec.port === null || spec.port === undefined ? await findFreePort() : spec.port;
  const args = [spec.serverEntry, '--data', spec.dataDir, '--port', String(port)];
  const command = `node ${args.map(quote).join(' ')}`;
  const child = spawn(process.execPath, args, {
    cwd: spec.appDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NO_COLOR: '1' },
  });

  let log = '';
  const collect = chunk => {
    log = (log + chunk.toString('utf8')).slice(-LOG_LIMIT);
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);

  let exit = null;
  child.on('exit', (code, signal) => {
    exit = { code, signal };
  });
  const spawnFailure = new Promise(resolve => child.once('error', resolve));

  const origin = `http://${LOOPBACK}:${port}`;
  const logTail = () => (log.trim() ? log.trim() : '(the backend produced no output)');
  const handle = {
    origin,
    port,
    pid: child.pid,
    command,
    logTail,
    stop: () => stopChild(child, () => exit),
  };

  const deadline = Date.now() + spec.readyTimeoutMs;
  let lastProbeError = 'not attempted';
  while (Date.now() < deadline) {
    const failure = await Promise.race([spawnFailure, Promise.resolve(null)]);
    if (failure) {
      throw new BackendError(`Could not start the backend: ${failure.code || failure.name} ${failure.message}`, [
        `command: ${command}`,
        `cwd: ${spec.appDir}`,
      ], logTail());
    }
    if (exit) {
      throw new BackendError(
        `The backend exited before it was ready (code ${exit.code}, signal ${exit.signal})`,
        [`command: ${command}`, `cwd: ${spec.appDir}`, 'The harness changed nothing in the app; this is the app\'s own startup output'],
        logTail(),
      );
    }
    const probe = await probeState(origin);
    if (probe.ok) return handle;
    lastProbeError = probe.reason;
    await sleep(150);
  }

  await handle.stop();
  throw new BackendError(
    `The backend did not answer GET ${origin}/api/state within ${spec.readyTimeoutMs} ms (last probe: ${lastProbeError})`,
    [`command: ${command}`, `cwd: ${spec.appDir}`, 'Raise the window with --timeout <ms> if the app is merely slow to boot'],
    logTail(),
  );
}

async function probeState(origin) {
  try {
    const response = await fetch(`${origin}/api/state`, { headers: { accept: 'application/json' } });
    if (!response.ok) return { ok: false, reason: `HTTP ${response.status}` };
    await response.text();
    return { ok: true, reason: 'ok' };
  } catch (error) {
    return { ok: false, reason: `${error.cause ? error.cause.code || error.cause.message : error.message}` };
  }
}

function stopChild(child, readExit) {
  return new Promise(resolve => {
    if (readExit() || child.exitCode !== null) return resolve();
    const done = () => resolve();
    child.once('exit', done);
    child.kill('SIGTERM');
    setTimeout(() => {
      if (!readExit() && child.exitCode === null) child.kill('SIGKILL');
    }, 2000).unref();
    setTimeout(done, 5000).unref();
  });
}

const quote = value => (/[\s"']/.test(value) ? JSON.stringify(value) : value);

module.exports = { startBackend, findFreePort, LOOPBACK };
