/**
 * Local UI runtime launcher for aigentry. Node >=18, ESM, core modules only.
 *
 *   import { resolveRuntime, startRuntime } from './runtime.mjs';
 *   startRuntime({ packageRoot, data: '/path/to/data', port: 7777 });
 *
 * This is the one place in the installer that starts a process, and it starts exactly one:
 *
 *   node apps/server/main.mjs --data <dir> --port <n>
 *
 * built as an argv *array* and passed to Node with `shell: false`. There is no
 * command string anywhere in this module, so neither the data directory nor the port can
 * be interpolated into a shell - a path with a space, a quote or a `;` in it is one argv
 * element and nothing else.
 *
 * The runtime is optional. `apps/server/main.mjs` is present only in a package assembled
 * with its `apps/` root, so `resolveRuntime` reports presence as a fact and `startRuntime`
 * refuses instead of inventing a substitute when it is absent.
 *
 * What this never does: it does not install or update anything, it does not detach, it does
 * not daemonize, it registers nothing with the operating system's service manager and it
 * writes nothing outside the child's own stdio. The child runs in the foreground and its
 * exit status is returned verbatim, so a caller cannot mistake a crash for a start.
 */
import * as fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';

/** The documented entry point of the local UI runtime, relative to the package root. */
export const RUNTIME_RELATIVE = Object.freeze(['apps', 'server', 'main.mjs']);
export const RUNTIME_PATH = RUNTIME_RELATIVE.join('/');

/** Unprivileged ports only: binding 0-1023 needs elevation this installer never asks for. */
export const MIN_PORT = 1024;
export const MAX_PORT = 65535;

/** A refusal to start. The reason is safe to print: it names no secret and no credential. */
export class RuntimeError extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'RuntimeError';
    this.reason = reason;
  }
}

function check(condition, reason) {
  if (!condition) throw new RuntimeError(reason);
}

/**
 * Is the local UI runtime present in this package?
 * @returns {{present:boolean, entry:string, detail:string}}
 */
export function resolveRuntime(packageRoot) {
  const entry = join(resolve(packageRoot), ...RUNTIME_RELATIVE);
  const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
  if (!stat) {
    return { present: false, entry, detail: `${RUNTIME_PATH} is not part of this package` };
  }
  if (stat.isSymbolicLink()) {
    return { present: false, entry, detail: `${RUNTIME_PATH} is a symlink` };
  }
  if (!stat.isFile()) {
    return { present: false, entry, detail: `${RUNTIME_PATH} is not a regular file` };
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    return { present: false, entry, detail: `${RUNTIME_PATH} has a foreign owner` };
  }
  return { present: true, entry, detail: `${RUNTIME_PATH} is present` };
}

/**
 * The data directory must already exist: the verb that serves it is not allowed to
 * invent one. the packaging rule: the message used to name the verb `start`, which the CLI calls
 * `serve` (`lib/registry.js`, SERVE_VERB) — a user reading it looked for a verb that
 * does not exist. The rule is the verb's, not this module's, so it is stated without a
 * name and cannot go stale when the public name is decided.
 */
export function assertDataDirectory(data) {
  check(typeof data === 'string' && data.length > 0, '--data DIR is required');
  const dir = resolve(data);
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  check(Boolean(stat), 'the --data directory does not exist (it is never created for you)');
  check(!stat.isSymbolicLink(), 'the --data directory is a symlink');
  check(stat.isDirectory(), 'the --data path is not a directory');
  if (typeof process.getuid === 'function') {
    check(stat.uid === process.getuid(), 'the --data directory has a foreign owner');
  }
  try {
    fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
  } catch {
    throw new RuntimeError('the --data directory is not readable and writable by this user');
  }
  return dir;
}

/** A port is an explicit unprivileged integer. There is no default: the operator decides. */
export function assertPort(port) {
  const value = typeof port === 'number' ? port : Number.parseInt(String(port ?? ''), 10);
  check(Number.isInteger(value) && String(value) === String(port).trim(),
    '--port N must be an integer');
  check(value >= MIN_PORT && value <= MAX_PORT,
    `--port N must be between ${MIN_PORT} and ${MAX_PORT} (a privileged port is never bound)`);
  return value;
}

/**
 * The exact argv the runtime is started with. Pure: building it starts nothing.
 * @returns {string[]} arguments after `process.execPath`
 */
export function runtimeArgv(entry, { data, port }) {
  return [entry, '--data', data, '--port', String(port)];
}

function runtimePlan(input) {
  const runtime = resolveRuntime(input.packageRoot);
  check(runtime.present, `the local UI runtime is unavailable — ${runtime.detail}`);
  const data = assertDataDirectory(input.data);
  const port = assertPort(input.port);
  const argv = runtimeArgv(runtime.entry, { data, port });

  const result = {
    started: false,
    command: process.execPath,
    entry: runtime.entry,
    data,
    port,
    argv,
    code: null,
    signal: null
  };
  return Object.freeze(result);
}

function spawnOptions(input) {
  return {
    cwd: resolve(input.packageRoot),
    stdio: 'inherit',
    shell: false,
    windowsHide: true,
    env: input.env || process.env
  };
}

/**
 * Start the local UI runtime in the foreground.
 *
 * @param {object} input
 * @param {string} input.packageRoot  the assembled package root to look for apps/ in
 * @param {string} input.data         an existing data directory
 * @param {number|string} input.port  an explicit unprivileged port
 * @param {boolean} [input.dryRun]    resolve and validate, print nothing, start nothing
 * @param {Function} [input.spawn]    seam for tests; defaults to child_process.spawnSync
 * @returns {{started:boolean, command:string, entry:string, data:string, port:number,
 *            argv:string[], code:number|null, signal:string|null}}
 */
export function startRuntime(input) {
  const result = runtimePlan(input);
  if (input.dryRun) return result;
  const run = input.spawn || spawnSync;
  const child = run(result.command, result.argv, spawnOptions(input));
  check(!child || !child.error, `the local UI runtime could not be started (${child && child.error && child.error.code})`);
  return Object.freeze({
    ...result,
    started: true,
    code: child && typeof child.status === 'number' ? child.status : null,
    signal: (child && child.signal) || null
  });
}

// Only the CLI owns process signal listeners. A failed stop must never release
// the caller while the foreground child is still running.
export async function startRuntimeForeground(input, onError = () => {}) {
  const plan = runtimePlan(input);
  if (input.dryRun) return plan;

  const child = spawn(plan.command, plan.argv, spawnOptions(input));
  let spawned = false;
  let ended = false;
  let requested = null;
  let failed = false;

  function fail(error) {
    if (failed) return;
    failed = true;
    const action = requested ? `could not forward ${requested}` : 'runtime process error';
    onError(`${action} (${error?.code || 'unknown'}), waiting for runtime exit`);
  }

  function forward(signal) {
    if (ended || requested) return;
    requested = signal;
    if (spawned) sendStop();
  }

  function sendStop() {
    if (ended || child.exitCode != null || child.signalCode != null) return;
    try {
      if (!child.kill(requested)) fail();
    } catch (error) {
      fail(error);
    }
  }

  const interrupt = () => forward('SIGINT');
  const terminate = () => forward('SIGTERM');
  try {
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
    const exit = await new Promise((resolveExit, reject) => {
      child.once('spawn', () => {
        spawned = true;
        if (requested) sendStop();
      });
      child.on('error', error => {
        if (ended) return;
        if (spawned) return fail(error);
        ended = true;
        reject(new RuntimeError(`the local UI runtime could not be started (${error.code})`));
      });
      child.once('exit', (code, signal) => {
        ended = true;
        resolveExit({ code, signal });
      });
    });
    return Object.freeze({ ...plan, started: true, ...exit, failed });
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

/** Human-readable rendering of a start result. Returns a string; writes nothing. */
export function renderStart(result) {
  const how = result.started ? 'local UI runtime exited' : 'local UI runtime — plan only (nothing was started)';
  return `\n  aigentry start — ${how}\n\n`
    + `  entry           ${result.entry}\n`
    + `  data            ${result.data}\n`
    + `  port            ${result.port}\n`
    + `  argv            ${result.command} ${RUNTIME_PATH} --data <dir> --port ${result.port}\n`
    + (result.started
      ? `  exit            ${result.code === null ? `signal ${result.signal}` : result.code}\n`
      : '  No process was spawned, nothing was installed and no service was changed.\n')
    + '\n';
}
