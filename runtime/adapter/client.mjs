// adapter/client.mjs — private upper consumer of the JSON Lines wire.
//
// Not exported from any package manifest and not a CLI: it composes the
// unchanged `runRuntime` child runner with the one thing that runner cannot
// do — reach a verdict about the response frames. Public CLI / MCP / SDK /
// HTTP semantics are untouched.
//
// Contract enforced here, for one batch over one child:
//   * every terminal is version 1 and names a requested id, in request order;
//   * result XOR error, exactly one terminal per requested id;
//   * an unterminated trailing line is never settled as anything;
//   * a request with no terminal — child exit, crash, or a missing answer —
//     is reported `unknown`, and is never re-sent to a second engine;
//   * a result is handed back as the *original frame bytes* (`resultText`),
//     so an integer the engine wrote exactly is not rounded by JSON.parse;
//   * errors carry a stable code only; no private request payload is echoed.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { runRuntime, encodeFrame, checkLimits, checkTarget, RuntimeError } from './runtime.mjs';

const VERSION = 1;

const violation = (code, message, details = {}) => {
  throw new RuntimeError(code, message, details);
};

/** The name a key spells, so `"\u0072esult"` is recognised as `result`. */
function keyName(text) {
  try {
    const name = JSON.parse(text);
    return typeof name === 'string' ? name : undefined;
  } catch {
    return undefined;
  }
}

/** Raw text of one top-level member of a known-valid JSON object line. */
function memberText(line, key) {
  let i = line.indexOf('{') + 1;
  while (i < line.length) {
    i = skipWs(line, i);
    if (line[i] === '}') return undefined;
    const kEnd = skipValue(line, i);
    const found = keyName(line.slice(i, kEnd)) === key;
    i = skipWs(line, kEnd);
    if (line[i] !== ':') return undefined;
    const vStart = skipWs(line, i + 1);
    const vEnd = skipValue(line, vStart);
    if (vEnd < 0) return undefined;
    if (found) return line.slice(vStart, vEnd);
    i = skipWs(line, vEnd);
    if (line[i] !== ',') return undefined;
    i += 1;
  }
  return undefined;
}

const skipWs = (s, i) => {
  while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n' || s[i] === '\r')) i += 1;
  return i;
};

/** End index of the value starting at `i`; `-1` if it does not end. */
function skipValue(s, i) {
  const c = s[i];
  if (c === '"') {
    for (i += 1; i < s.length; i += 1) {
      if (s[i] === '\\') i += 1;
      else if (s[i] === '"') return i + 1;
    }
    return -1;
  }
  if (c === '{' || c === '[') {
    const close = c === '{' ? '}' : ']';
    i += 1;
    for (;;) {
      i = skipWs(s, i);
      if (i >= s.length) return -1;
      if (s[i] === close) return i + 1;
      if (s[i] === ',' || s[i] === ':') { i += 1; continue; }
      const j = skipValue(s, i);
      if (j < 0) return -1;
      i = j;
    }
  }
  const m = /^(-?\d[\d.eE+-]*|true|false|null)/.exec(s.slice(i));
  return m ? i + m[0].length : -1;
}

/** Why a terminal that is not the next expected one is wrong. One place, so
 *  the in-order path and the surplus-frame path cannot disagree. */
function misdirected(id, { known, seen }) {
  if (seen.has(id)) return 'duplicate_settlement';
  return known.has(id) ? 'out_of_order' : 'unknown_id';
}

/**
 * Child stdout → the whole, newline-terminated lines it holds.
 *
 * Trailing bytes after the last newline are not decoded at all: a tail cut
 * mid-character is truncation, not bad encoding. What is decoded is decoded
 * strictly, so a replacement character is never substituted into a frame and
 * settled as a success.
 */
function readLines(stdout) {
  const end = stdout.lastIndexOf(0x0a) + 1;
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(stdout.subarray(0, end));
  } catch {
    violation('invalid_encoding', 'the engine wrote bytes that are not valid UTF-8');
  }
  const lines = text.split('\n');
  lines.pop();                                   // the empty tail after the last '\n'
  return { lines, truncated: end !== stdout.length };
}

/** One response line → the settlement it carries, or a thrown violation. */
function readTerminal(line, expected) {
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    violation('invalid_terminal', 'a response line is not a JSON object');
  }
  if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) {
    violation('invalid_terminal', 'a response line is not a JSON object');
  }
  if (frame.version !== VERSION) {
    violation('unsupported_version',
      `a response frame declared a version this client does not speak (expected ${VERSION})`);
  }
  if (typeof frame.id !== 'string' || frame.id === '') {
    violation('untargeted_terminal', 'a response frame settles no request id');
  }
  const hasResult = Object.hasOwn(frame, 'result');
  const hasError = Object.hasOwn(frame, 'error');
  if (hasResult === hasError) {
    violation('invalid_terminal', 'a response frame must carry exactly one of result or error');
  }
  if (hasError && (typeof frame.error !== 'string' || frame.error === '')) {
    violation('invalid_terminal', 'a response error must be a stable category string');
  }
  if (frame.id !== expected.id) {
    violation(misdirected(frame.id, expected),
      'a response frame does not settle the next requested id');
  }
  return hasResult
    ? { id: frame.id, status: 'ok', resultText: memberText(line, 'result') }
    : { id: frame.id, status: 'error', error: frame.error };
}

/** The ids of a batch, once its shape has been checked. */
function requestIds(requests) {
  if (!Array.isArray(requests) || requests.length === 0) {
    violation('invalid_argument', 'requests must be a non-empty array');
  }
  const ids = requests.map((r) => r?.id);
  if (ids.some((id) => typeof id !== 'string' || id === '') || new Set(ids).size !== ids.length) {
    violation('invalid_argument', 'each request needs a unique non-empty string id');
  }
  return ids;
}

/** What one finished child wrote → the settled batch. Both callers below use it. */
function settleBatch(ids, child) {
  // Fail closed *before* any terminal is read. When the runner
  // stopped waiting for pipes that were still open, the captured bytes may be a
  // short read: an apparently complete terminal may be followed by frames that
  // were discarded, and an earlier `ok` would be laundered into a verdict this
  // adapter is not entitled to make. The batch is therefore unresolved as a
  // whole — not `no_result`, which would blame the engine, and not a partial
  // success for the frames that happened to arrive. No line is parsed here, so
  // nothing from the child's output can reach the caller through this path.
  if (child.stdioDetached) {
    violation('stdio_unsettled',
      'the child was reaped while its output pipes were still open; the captured '
      + 'output may be incomplete and no terminal can be trusted');
  }

  const { lines, truncated } = readLines(child.stdout);

  const known = new Set(ids);
  const seen = new Set();
  const settlements = [];
  for (const line of lines) {
    if (line.trim() === '') continue;
    const next = ids[settlements.length];
    if (next === undefined) {
      violation(misdirected(readId(line), { known, seen }),
        'the engine sent more terminals than there were requests');
    }
    const settled = readTerminal(line, { id: next, known, seen });
    seen.add(settled.id);
    settlements.push(settled);
  }
  // Missing answers — exit, crash, or a truncated tail — are unknown, not failed.
  for (const id of ids.slice(settlements.length)) settlements.push({ id, status: 'unknown' });

  return { settlements, truncated, exit: { code: child.code, signal: child.signal } };
}

/**
 * Send one batch of prevalidated version-1 frames to one child and settle it.
 *
 * @param {object} o
 * @param {object} o.artifact   locally built artifact, as `runRuntime` requires
 * @param {string} o.cwd        working directory for the child
 * @param {Array<{version:number,id:string,op:string,payload:*}>} o.requests
 *        unique non-empty string ids; shape is the caller's responsibility
 * @param {AbortSignal} [o.signal]  pass-through
 * @param {{maxOutputBytes?:number,timeoutMs?:number}} [o.limits]
 *        opt-in per-call limits, handed to the runner only when given
 * @param {Function} [o.run]    injection seam for tests (default `runRuntime`)
 * @returns {Promise<{settlements:Array, truncated:boolean, exit:object}>}
 *
 * Nothing else reaches the child runner: an `input`, `argv`, `env` or `spawn`
 * sent by a caller is dropped here, so no option can replace the request bytes
 * this function serialised or widen what the child is started with.
 */
export async function requestBatch({ artifact, cwd, requests, signal, limits, run = runRuntime }) {
  const ids = requestIds(requests);

  // Validated here, once, on the caller's own keys: a malformed or inherited
  // limit is refused before any runner — injected or real — is reached.
  const checked = limits === undefined ? undefined : checkLimits(limits);

  // One child, one write, no retry: an unknown outcome stays unknown.
  // `limits` is the one other thing a caller may hand down, and only when it
  // gave one: with no limits the call is byte-for-byte the route it always
  // was. The runner validates the bag; nothing is normalised or echoed here.
  const child = await run({
    artifact, cwd, input: requests.map(encodeFrame).join(''), signal,
    ...(checked === undefined ? {} : { limits: checked })
  });

  return settleBatch(ids, child);
}

/** sha256 of a file, read in pieces. `deadline` is on the `performance.now()` clock. */
export function digestFileSync(file, deadline = Infinity) {
  const hash = createHash('sha256');
  const piece = Buffer.allocUnsafe(1 << 20);
  const fd = fs.openSync(file, 'r');
  try {
    for (let n; (n = fs.readSync(fd, piece)) > 0;) {
      if (performance.now() > deadline) {
        violation('timeout', 'the artifact could not be checked in time');
      }
      hash.update(piece.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/** `lstat` of the artifact, or `null` when it cannot be read. */
function lookAt(file) {
  try {
    return fs.lstatSync(file, { bigint: true });
  } catch {
    return null;
  }
}

/** Still the same file with the same contents, as far as its entry can say. */
const sameFile = (a, b) => b !== null && a.dev === b.dev && a.ino === b.ino
  && a.size === b.size && a.mtimeNs === b.mtimeNs;

/**
 * `validateArtifact` for a caller that cannot wait for a promise: the same
 * target, file and digest rules, in the same order and with the same codes.
 */
function validateArtifactSync(artifact, deadline) {
  const file = checkTarget(artifact);
  const entry = lookAt(file);
  if (entry === null) violation('not_found', 'the artifact cannot be read');
  if (!entry.isFile()) violation('not_regular_file', 'the artifact is not a regular file');
  // Windows reports no execute bit, so there the native extension decides.
  const runnable = process.platform === 'win32'
    ? path.extname(file).toLowerCase() === '.exe'
    : (entry.mode & 0o111n) !== 0n;
  if (!runnable) violation('not_executable', 'the artifact is not executable');
  if (digestFileSync(file, deadline) !== artifact.sha256) {
    violation('digest_mismatch', 'the artifact does not match the declared sha256');
  }
  return { file, entry };
}

/**
 * `requestBatch` for a caller that must have the answer before it returns.
 *
 * One child, no retry, and the same reading of what it wrote. Nothing else runs
 * on this thread meanwhile, so both limits are required, and `timeoutMs` covers
 * the digest check and the child together. A child still running at the limit is
 * killed and reaped before this returns.
 *
 * @param {object} o  `artifact`, `cwd` and `requests` as for `requestBatch`
 * @param {{maxOutputBytes:number,timeoutMs:number}} o.limits  both above zero
 * @returns {{settlements:Array, truncated:boolean, exit:object}}
 */
export function requestBatchSync({ artifact, cwd, requests, limits }) {
  const ids = requestIds(requests);
  const { timeoutMs = 0, maxOutputBytes = 0 } = checkLimits(limits);
  if (timeoutMs === 0 || maxOutputBytes === 0) {
    violation('invalid_argument', 'a synchronous batch needs both limits');
  }
  if (typeof cwd !== 'string' || cwd === '') {
    violation('invalid_argument', 'cwd must be a non-empty string');
  }
  const input = requests.map(encodeFrame).join('');

  const deadline = performance.now() + timeoutMs;
  const { file, entry } = validateArtifactSync(artifact, deadline);
  const left = Math.ceil(deadline - performance.now());
  if (left < 1) violation('timeout', 'no time was left to start the child');

  const { error, status, signal, stdout } = spawnSync(file, [], {
    cwd,
    input,
    // As in the asynchronous runner: nothing of this process's environment.
    env: { PATH: '', LANG: 'C.UTF-8' },
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: left,
    killSignal: 'SIGKILL',
    maxBuffer: maxOutputBytes,
  });
  if (error?.code === 'ETIMEDOUT') {
    violation('timeout', `the child did not finish within ${timeoutMs}ms`);
  }
  if (error?.code === 'ENOBUFS') {
    violation('output_limit_exceeded',
      `the child wrote more than the ${maxOutputBytes}-byte output budget`);
  }
  // Without a status and a signal there was no child. With one of them, the
  // error is only about stdin closed early, and what the child wrote decides.
  if (error && status === null && signal === null) {
    violation('spawn_failed', 'could not start the runtime', { cause: error.code });
  }
  // The answer counts only if the file that was checked is still the one there.
  if (!sameFile(entry, lookAt(file))) {
    violation('artifact_changed', 'the artifact was replaced while it was in use');
  }
  return settleBatch(ids, { code: status, signal, stdout, stdioDetached: false });
}

/** Best-effort id of an unexpected extra frame, for the violation code only. */
function readId(line) {
  try {
    return JSON.parse(line)?.id;
  } catch {
    return undefined;
  }
}
