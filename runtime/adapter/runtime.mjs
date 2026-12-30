// adapter/runtime.mjs — opt-in private ES-module wrapper around a local Rust
// JSON-lines runtime.
//
// Not a CLI, not exported from any package manifest: a caller that already
// holds a trusted locally built artifact imports this directly. The wrapper
// never searches PATH, never downloads, installs, builds or falls back to a
// second engine, and never uses a shell. `artifact.sha256` is an integrity
// check on the bytes the caller named — it is not authority: trust comes from
// the caller having built the artifact locally. Hostile-path hardening (TOCTOU
// on the artifact directory, adversarial mounts) is explicitly out of scope.
//
// Wire shape (one JSON object per line, UTF-8):
//   {"version":1,"id":"one","op":"echo","payload":null}\n
//
// Node built-ins only. On Windows the artifact must be a regular `.exe` file; no
// further Windows contract is claimed.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';

/** Typed failure; `code` is the stable discriminator callers switch on. */
export class RuntimeError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'RuntimeError';
    this.code = code;
    this.details = details;
  }
}

/** Quote a path for a message: a newline or quote in it cannot garble a log. */
const q = (p) => JSON.stringify(String(p));

const fail = (code, message, details) => {
  throw new RuntimeError(code, message, details);
};

/** sha256 of a file, streamed so a large artifact is not held in memory. */
export async function digestFile(file) {
  const hash = createHash('sha256');
  const stream = fs.createReadStream(file);
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

/** Host check only — pure, so the caller can pre-flight without touching disk. */
export function checkTarget(artifact, host = process) {
  if (typeof artifact?.path !== 'string' || artifact.path === '') {
    fail('invalid_artifact', 'artifact.path must be a non-empty string');
  }
  if (!path.isAbsolute(artifact.path)) {
    fail('path_not_absolute',
      `artifact.path must be absolute (no PATH lookup): ${q(artifact.path)}`);
  }
  if (artifact.platform !== host.platform) {
    fail('platform_mismatch',
      `artifact is for ${artifact.platform}, host is ${host.platform}`);
  }
  if (artifact.arch !== host.arch) {
    fail('arch_mismatch',
      `artifact is for ${artifact.arch}, host is ${host.arch}`);
  }
  if (!/^[0-9a-f]{64}$/.test(String(artifact.sha256 ?? ''))) {
    fail('invalid_artifact', 'artifact.sha256 must be a 64-char lowercase hex digest');
  }
  return artifact.path;
}

/**
 * Full pre-spawn gate: target, simple regular executable file, then digest.
 * Resolves to the verified absolute path; rejects with a RuntimeError.
 */
export async function validateArtifact(artifact, host = process) {
  const file = checkTarget(artifact, host);

  let st;
  try {
    st = await fsp.lstat(file);
  } catch (cause) {
    fail('not_found', `artifact not found: ${q(file)}`, { cause: cause.code });
  }
  if (!st.isFile()) {
    fail('not_regular_file', `artifact is not a regular file: ${q(file)}`);
  }
  // Windows reports no execute bit. Its native executables are named `.exe`;
  // a script or any other extension is refused there.
  const runnable = host.platform === 'win32'
    ? path.extname(file).toLowerCase() === '.exe'
    : (st.mode & 0o111) !== 0;
  if (!runnable) {
    fail('not_executable', `artifact is not executable: ${q(file)}`);
  }

  const actual = await digestFile(file);
  if (actual !== artifact.sha256) {
    fail('digest_mismatch', `artifact digest does not match the declared sha256: ${q(file)}`,
      { expected: artifact.sha256, actual });
  }
  return file;
}

/**
 * One JSON-lines frame: compact JSON plus the terminating newline.
 *
 * JSON.stringify answers `undefined` for an unencodable value and drops an
 * unencodable member silently. Either one would hand the engine a line that is
 * not a frame — `undefined\n` parses as nothing, and a dropped key arrives as a
 * shape the caller never wrote — so both are refused here, before any spawn.
 */
export function encodeFrame(object) {
  const text = JSON.stringify(object);
  if (typeof text !== 'string') {
    fail('invalid_argument', 'frame value cannot be encoded as JSON');
  }
  // A toJSON() owns its own shape, so its members are not inspected here.
  if (object !== null && typeof object === 'object' && !Array.isArray(object)
      && typeof object.toJSON !== 'function') {
    for (const key of Object.keys(object)) {
      if (JSON.stringify(object[key]) === undefined) {
        fail('invalid_argument', `frame member ${q(key)} cannot be encoded as JSON`);
      }
    }
  }
  return text + '\n';
}

/**
 * Environment handed to the child: a minimal, explicit set. The parent's
 * environment — and therefore any auth material in it — is never forwarded.
 */
function childEnv(extra = {}) {
  const base = { PATH: '', LANG: 'C.UTF-8' };
  for (const [k, v] of Object.entries(extra)) {
    if (typeof v === 'string') base[k] = v;
  }
  return base;
}

/**
 * How long a cancelled child is given to act on the SIGTERM it was already
 * sent before it is killed. Internal and provisional: not configurable, not
 * part of any public contract, and not a promise about shutdown duration.
 */
const TERM_GRACE_MS = 200;

/**
 * How long stdio is given to reach EOF *after* the direct child has already
 * been reaped.
 *
 * `'close'` only arrives once every pipe is at EOF, and a pipe a grandchild
 * inherited stays open after our own child is gone — so `'close'` alone is an
 * unbounded wait on a writer we neither own nor may signal. Once `'exit'` has
 * confirmed the death of the direct child, settlement gets this bounded grace
 * (long enough that an ordinary child's own stdio closes first, so the normal
 * path still resolves on `'close'` with everything drained) and then the call
 * stops waiting. Internal and provisional: not configurable, not a public
 * contract, and not a promise about flush duration.
 */
const STDIO_SETTLE_MS = 150;

/**
 * Buffer a stream, up to `budget.max` bytes across *all* collected streams.
 * Once the budget is passed nothing more is buffered — the overflow ends the
 * call, so an engine that never stops writing cannot grow this process.
 */
function collect(stream, chunks, budget) {
  if (!stream) return;
  stream.on('data', (c) => {
    if (budget.over) return;
    budget.seen += c.length;
    if (budget.max > 0 && budget.seen > budget.max) {
      budget.over = true;
      budget.onOverflow();
      return;
    }
    chunks.push(c);
  });
}

/** The only per-call limits there are. Anything else is a caller mistake. */
const LIMIT_KEYS = ['maxOutputBytes', 'timeoutMs'];
const MAX_MS = 2 ** 31 - 1;             // the largest delay setTimeout keeps exact

/**
 * Validate the opt-in `limits` bag before anything is spawned.
 *
 * Both limits are explicit: there is no default budget and no default
 * deadline. `0` means "no budget / no deadline", the same as omitting the key,
 * so a computed 0 does not turn into an instant failure.
 */
export function checkLimits(limits) {
  if (limits === undefined) return {};
  const proto = limits === null ? undefined : Object.getPrototypeOf(limits);
  if (typeof limits !== 'object' || limits === null
      || (proto !== Object.prototype && proto !== null)) {
    fail('invalid_argument',
      'limits must be a plain object with own maxOutputBytes / timeoutMs');
  }
  // Own keys only, read once: an inherited or re-read member can never become
  // a live limit. Nothing the caller passed is echoed back in the message.
  const checked = {};
  for (const key of Object.keys(limits)) {
    if (!LIMIT_KEYS.includes(key)) {
      fail('invalid_argument', 'limits carries a key that is not a supported limit');
    }
    const value = limits[key];
    if (value === undefined) continue;
    const max = key === 'maxOutputBytes' ? Number.MAX_SAFE_INTEGER : MAX_MS;
    if (!Number.isInteger(value) || value < 0 || value > max) {
      fail('invalid_argument',
        `limits.${key} must be an integer between 0 and ${max}`);
    }
    checked[key] = value;
  }
  return checked;
}

/**
 * Validate, then run the artifact exactly once.
 *
 * @param {object} o
 * @param {{path:string,platform:string,arch:string,sha256:string}} o.artifact
 * @param {string[]} [o.argv]    passed through verbatim; one entry = one argv slot
 * @param {string} o.cwd         working directory for the child
 * @param {string|Buffer} [o.input]  written to the child's stdin, then stdin ends;
 *                               any other type is rejected before spawn
 * @param {AbortSignal} [o.signal]   cancels: kills the child and waits for it
 * @param {object} [o.env]       extra child env vars (explicit opt-in only)
 * @param {Function} [o.spawn]   injection seam for tests
 * @returns {Promise<{code:number|null, signal:string|null,
 *                    stdout:Buffer, stderr:Buffer, canceled:boolean,
 *                    stdioDetached:boolean}>}
 *          `stdioDetached` is true when the call stopped waiting for pipes that
 *          were still open after the child was reaped: `stdout`/`stderr` are
 *          then whatever had arrived, possibly a short read.
 */
export async function runRuntime(o) {
  const { artifact, argv = [], cwd, input = '', signal, env = {}, limits,
    spawn = nodeSpawn } = o ?? {};
  const { maxOutputBytes = 0, timeoutMs = 0 } = checkLimits(limits);
  if (typeof cwd !== 'string' || cwd === '') {
    fail('invalid_argument', 'cwd must be a non-empty string');
  }
  if (!Array.isArray(argv) || argv.some((a) => typeof a !== 'string')) {
    fail('invalid_argument', 'argv must be an array of strings');
  }
  if (typeof input !== 'string' && !Buffer.isBuffer(input)) {
    fail('invalid_argument', 'input must be a string or a Buffer');
  }
  signal?.throwIfAborted();

  const file = await validateArtifact(artifact);

  // Validation is asynchronous: an abort can land while it is in flight. Check
  // again on the far side so a cancelled call never starts a child at all.
  signal?.throwIfAborted();

  // A failure after this point is returned as-is: never retried, and never
  // re-run on a second engine (an outcome may be unknown).
  const child = spawn(file, argv, {
    cwd,
    env: childEnv(env),
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  });

  const out = [];
  const err = [];
  const budget = {
    max: maxOutputBytes, seen: 0, over: false,
    onOverflow: () => stop(new RuntimeError('output_limit_exceeded',
      `the child wrote more than the ${maxOutputBytes}-byte output budget`))
  };
  collect(child.stdout, out, budget);
  collect(child.stderr, err, budget);

  // Cancel = terminate our own child and then wait for it; we never resolve
  // before the process has actually been reaped, and we never start another.
  //
  // SIGTERM alone is not a bound: a child may ignore it, and then a cancelled
  // call would wait for however long that child chooses to live. So the
  // cancellation is settled: TERM first, and if *this same* still-open child
  // is still there a short moment later, SIGKILL it. The delay only gives the
  // already-sent TERM time to be delivered and handled; it is an internal
  // provisional value, not a public contract, and no caller can set it.
  let canceled = false;
  let closed = false;
  let escalation = null;
  const escalate = () => {
    escalation = null;
    if (closed) return;                       // reaped already: signal nothing
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  };
  //
  // Abort, deadline and output budget can all fire, and can race. The FIRST
  // one owns the outcome: a later reason never replaces it, never re-signals
  // the child, and never turns a cancellation into an error. One TERM, then at
  // most one KILL, for the whole call.
  let failure = null;
  let triggered = false;
  let termSent = false;
  const terminate = () => {
    if (closed) return;                       // already reaped: signal nothing
    if (!termSent) {
      termSent = true;
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
    }
    if (escalation) return;                   // one escalation per call, no retry
    escalation = setTimeout(escalate, TERM_GRACE_MS);
    escalation.unref?.();                     // never holds the event loop open
  };
  /** `error` null = caller cancellation; otherwise the limit that fired. */
  const trigger = (error) => {
    if (triggered) return;
    triggered = true;
    if (error === null) canceled = true;
    else failure = error;
    terminate();
  };
  const onAbort = () => trigger(null);
  signal?.addEventListener('abort', onAbort, { once: true });

  // A limit that fires ends the call with its own code, but only after the
  // child has actually been reaped — the same single cancellation, no retry.
  const stop = (error) => trigger(error);
  // The time budget is a minimum, but a timer can fire just under a millisecond
  // early. So the end is fixed once, on the monotonic clock, and a timer that
  // comes too soon is set again for what is really left.
  let deadline = null;
  let endsAt = 0n;
  const armDeadline = (ms) => {
    deadline = setTimeout(() => {
      deadline = null;
      if (closed || triggered) return;        // over, or another reason won
      const left = endsAt - process.hrtime.bigint();
      if (left > 0n) {
        armDeadline(Number((left + 999_999n) / 1_000_000n)); // rounded up
        return;
      }
      stop(new RuntimeError('timeout',
        `the child did not finish within ${timeoutMs}ms`));
    }, ms);
    deadline.unref?.();
  };
  if (timeoutMs > 0) {
    armDeadline(timeoutMs);
    // Read after arming, so the end is never before the timer's own start.
    endsAt = process.hrtime.bigint() + BigInt(timeoutMs) * 1_000_000n;
  }

  // The exit listeners go on before the first write: a spawn error or a close
  // can land before — or instead of — the stdin callback, and an 'error' with
  // no listener would be thrown as an uncaught exception.
  const exit = waitForExit(child);
  const settled = exit.then(() => {}, () => {});   // no unhandled rejection
  settled.then(() => { closed = true; });          // nothing is signalled after this
  // 'exit' is the moment the direct child is actually reaped, which can precede
  // stdio settlement by a long way when a pipe was inherited. Signalling has to
  // key off *that*, not off stdio: a TERM or KILL aimed at an already-reaped
  // child is a stale signal, and the PID may since have been reused.
  child.once('exit', () => {
    closed = true;
    // Disarm the deadline on the confirmed reap. The thing a time
    // budget exists to bound — the child's run — is over, so a deadline landing
    // inside the settlement window must not turn a completed run into
    // `timeout`. The output budget is deliberately left armed: an overflow is a
    // verdict about bytes that really were written, not about elapsed time.
    if (deadline) clearTimeout(deadline);
  });

  try {
    // Whichever comes first: stdin drained, or the child already gone.
    await Promise.race([writeStdin(child, input), settled]);
    const [code, sig, stdioDetached] = await exit;
    if (failure) throw failure;                   // reaped first, then reported
    return {
      code,
      signal: sig,
      stdout: Buffer.concat(out),
      stderr: Buffer.concat(err),
      canceled,
      // Whether stdio reached EOF or we stopped waiting for it. A
      // detached read may be short — `destroy()` discards whatever was still
      // buffered — so the raw bytes and the exit status are reported exactly as
      // observed, and this flag is what stops a caller from mistaking a
      // truncated read for a complete one.
      stdioDetached
    };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (escalation) clearTimeout(escalation);     // no timer outlives the call
    if (deadline) clearTimeout(deadline);
  }
}

/** Write the request bytes and close stdin. EPIPE is the child's business. */
function writeStdin(child, input) {
  return new Promise((resolve) => {
    const stdin = child.stdin;
    if (!stdin) return resolve();
    stdin.on('error', () => resolve());
    stdin.end(input, () => resolve());
  });
}

/**
 * Resolve on the real exit — after stdio has closed, or after a bounded
 * settlement grace once the direct child is confirmed reaped — or reject on a
 * spawn error.
 *
 * `'close'` remains the normal resolver, so a healthy child still reports with
 * its output fully drained. `'exit'` only arms a fallback: it means our own
 * child is gone, and anything still holding the pipe is a process we do not
 * own and must not signal. Waiting on it is what let a 2s budget run to a
 * 120s harness cap, so after `STDIO_SETTLE_MS` we detach our ends of the pipes
 * and report the exit status we already have. The direct child is always
 * reaped; it is only the pipes of others we stop waiting for.
 *
 * The end of the grace does not prove that a pipe is still open. If this
 * process was busy for longer than the grace, the timer is due before the event
 * loop has looked at the pipes again, and the whole answer with its EOF can be
 * waiting there unread. So the loop gets three more turns before we detach.
 * Each one polls the pipes once without sleeping: one for the last bytes, one
 * for the EOF, which can show up a turn later, and one because a stream reports
 * its close only at the end of a turn. Nothing is concluded from these turns:
 * `'close'` alone reports a complete read, and without it the read is marked as
 * detached. The turns are counted, not timed, and new data never adds one, so a
 * descendant that keeps the pipe open, or keeps writing, cannot hold the call.
 *
 * Resolves `[code, signal, stdioDetached]`. The third element is the settlement
 * *mode*, and it is the whole point here: `'close'` means every pipe
 * reached EOF and the read is complete, while the detach path means we stopped
 * waiting and the read may be short. The two were previously indistinguishable
 * to the caller, which let a truncated read be reported as a definite result.
 */
function waitForExit(child) {
  return new Promise((resolve, reject) => {
    let settle = null;
    let turn = null;
    const finish = (fn) => (...args) => {
      if (settle) { clearTimeout(settle); settle = null; }
      if (turn) { clearImmediate(turn); turn = null; }
      fn(...args);
    };

    child.once('error', finish((cause) => reject(new RuntimeError(
      'spawn_failed', `could not start the runtime: ${cause.message}`, { cause: cause.code }))));
    // EOF on every pipe: the read is complete.
    child.once('close', finish((code, sig) => resolve([code, sig, false])));

    // Reaped, but stdio may still be held open by someone else's inherited
    // copy. Give it a bounded moment, then stop waiting.
    child.once('exit', (code, sig) => {
      if (settle) return;
      const detachAfter = (turns) => {
        // Not unref'd: with nothing else to run, the loop would sleep on the
        // held pipe and never reach this turn.
        turn = setImmediate(() => {
          turn = null;
          if (turns > 1) { detachAfter(turns - 1); return; }
          detachStdio(child);
          // Detached, not drained: the caller is told so explicitly.
          resolve([code, sig, true]);
        });
      };
      settle = setTimeout(() => {
        settle = null;
        detachAfter(3);
      }, STDIO_SETTLE_MS);
      settle.unref?.();          // never holds the event loop open
    });
  });
}

/**
 * Drop our ends of the child's pipes. Only ever called after `'exit'`: the
 * bytes already delivered are kept, and no signal is sent to anyone — the
 * lingering writer is simply no longer our concern.
 */
function detachStdio(child) {
  for (const stream of [child.stdout, child.stderr]) {
    try { stream?.destroy?.(); } catch { /* already gone */ }
  }
}
