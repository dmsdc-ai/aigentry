// adapter/cli.mjs — the one opt-in CLI route onto the local Rust engine.
//
//     node bin/aigentry.js runtime <op> --sha256 <hex>   < one JSON payload
//
// Deliberately narrow, and deliberately undocumented in the public help: it is
// an opt-in local route, not a product surface. Every existing CLI / MCP / SDK /
// HTTP semantic is untouched — this module is reached only by the new verb.
//
// What the route is:
//   * stdin is ONE JSON *payload* (never an envelope): the caller does not write
//     `version`, `id` or `op`, and an envelope a caller does send is simply the
//     payload the engine then judges;
//   * stdout is the raw `result` bytes of the single terminal plus one newline —
//     the envelope is never printed, and the result is never re-serialised;
//   * exit 0 = a result, 1 = any runtime/engine failure, 2 = usage or malformed
//     input. A usage error is decided from argv alone, before stdin is read, so
//     a mistyped command cannot hang waiting for a payload.
//
// What the route refuses, by construction:
//   * any op outside ALLOWED_OPS — including ops the engine itself serves;
//   * any caller choice of engine: the path is fixed, package-local, and no
//     argv flag, environment variable or PATH lookup can redirect it;
//   * a symlink anywhere on the package subpath down to the engine;
//   * in a published package, an engine that is not the one its manifest declares;
//   * an engine whose bytes do not hash to the digest the caller declared. The
//     digest is an integrity check on a locally built artifact, never authority;
//   * a payload carrying a number JavaScript cannot hold exactly (see below).
//
// Nothing private is reported: no path, no payload, no engine stderr. A failure
// is a stable category word on stderr and an exit code — that is all.

import path from 'node:path';
import fsp from 'node:fs/promises';
import { requestBatch } from './client.mjs';
import { RuntimeError, digestFile } from './runtime.mjs';
import { developmentPath, locateEngineSync } from '../../modules/sync/engines-manifest.mjs';

/** The only ops this route will send. Not the engine's full table. */
export const ALLOWED_OPS = Object.freeze([
  'ready', 'handoff-next', 'diagnose', 'context', 'audit', 'precheck',
  // A read-only query over event files the CALLER supplies in the payload.
  // Nothing is discovered, listed or read from disk by this route or by the
  // engine's handler; `events`, `events_query` and `query` are not this op.
  'events-query',
  // Two read-only *evidence* checks. The caller supplies the
  // frames (or the session facts) it already observed and gets back what they
  // support. Neither route starts, authorises or contacts anything: no provider
  // is run, no session is created, delivered to or stopped, nothing is retried,
  // and no daemon is left behind. Both answer advisory statuses only.
  'provider-result', 'session-check',
  // The decision ops. Every one is a pure classifier over evidence the CALLER
  // supplies in the payload: each reads the facts it is given and reports what
  // they support. None starts, authorises, contacts or stops anything, none
  // reads disk or network from this route or from the engine's handler, and an
  // answer never means the action it describes happened. That is the same
  // ground 'provider-result' and 'session-check' stand on, which is why they
  // belong on this list and the session verbs — which do perform IO — do not.
  //
  // Being a classifier is necessary and not sufficient. An op is here only
  // if its module's check found it correct, or its corrected version
  // is in this tree. Every other op keeps its engine
  // arm and is refused by this route — a refusal, not an absence, because the
  // arm exists. Both sets are pinned by one test
  // (`tests/op_surface.rs::the_two_allowed_ops_sets_are_exactly_as_the_review_decided`).
  //
  // 'project-plan', 'status-checks', 'setup-flow' and 'consent-plan' are on
  // the list because both halves of each are closed and nothing else in the
  // boundary defaults comfortably. A name whose module fails that check
  // comes off this list, and goes back on only when the corrected version is
  // in this tree.
  //
  // 'install-steps' is here with both halves closed as well: an
  // absent *and* an empty `steps` list is an error, and a zero-step run is
  // refused `NoStepsStated` with `local_usable: false`. The version in
  // this tree carries that rule.
  //
  // 'init-diagnosis' stays because its corrected version is in this tree.
  // 'root-resolve' is roots_op, checked and found correct.
  'init-diagnosis', 'candidate-verdict', 'isolation', 'root-resolve',
  'project-plan', 'status-checks', 'setup-flow', 'consent-plan',
  'install-steps',
  // Two more classifiers, and the rule is the same one: each reads only facts
  // the caller states in the payload, touches no file, no environment, no
  // process and no clock, and can therefore make nothing happen by being
  // reachable. 'integrity-check' joins only now that the per-target-kind
  // scope table is in the tree — an unread kind permits nothing. The op that
  // records an observation stays off, and so does 'session-departure': each
  // writes to disk, which is the one rule this list has never bent. (That
  // rule's oldest name is not written here, because this block is read as
  // text by a case that refuses to find it on the list at all.)
  'integrity-check', 'usage-aggregate'
]);

/** Wire version spoken here. One request, one terminal, no retry. */
const VERSION = 1;

/**
 * Bounds on one call. Provisional, internal, and not a public contract: no
 * caller can set them, and no behaviour depends on their exact value.
 *
 *   MAX_INPUT_BYTES  — a payload is a hand-written request, not a data feed;
 *                      a pipe that never ends must not grow this process.
 *   MAX_OUTPUT_BYTES — one terminal for one request; orders of magnitude of
 *                      headroom over any answer the allowlisted ops produce.
 *   TIMEOUT_MS       — every allowlisted op is a pure in-memory judgement with
 *                      no I/O of its own, so a call that is still running after
 *                      this long is stuck, not slow. It bounds the wait; it is
 *                      not a performance promise and callers must not rely on
 *                      the number, which may change with no notice.
 *   STDIN_DEADLINE_MS — how long the payload itself is waited for. Required to
 *                      be finite: with no deadline, a caller that opens the pipe
 *                      and never writes leaves this process waiting for a
 *                      payload that is not coming, with no engine started and no
 *                      signal on the way to end it. Two minutes is far past any
 *                      hand-typed or piped payload and is not a promise either.
 *                      Expiry is an input problem (exit 2), never a failed run,
 *                      and it does not pre-empt an interrupt: Ctrl-C still wins
 *                      and is still reported as an interrupt.
 */
const MAX_INPUT_BYTES = 1 << 20;        // 1 MiB
const MAX_OUTPUT_BYTES = 8 << 20;       // 8 MiB
const TIMEOUT_MS = 30_000;
export const STDIN_DEADLINE_MS = 120_000;

/** Usage. Printed by `runtime --help`, which touches no engine and no disk. */
export function usageText(prefix = 'aigentry') {
  return `
  ${prefix} runtime <op> --sha256 <hex>

  Send ONE JSON payload on stdin to the local offline engine and print the raw
  result JSON on stdout. Opt-in and local-only: nothing is downloaded, no PATH
  is searched, no shell runs and no state is kept.

  Ops:
    ${ALLOWED_OPS.join('  ')}

  Required:
    --sha256 <hex>   the 64-char lowercase sha256 of this package's engine: the one
                     runtime/engines/index.json declares or, in a source checkout,
                     of your build at ${developmentPath(process.platform)}.
                     An integrity check — never authority, and the engine
                     location cannot be overridden.

  stdin is the payload itself, not a wire envelope: no version, id or op.
  stdout is one result object and one newline. The envelope is never printed.

  Exit codes: 0 result · 1 engine or runtime failure · 2 usage or malformed input
`;
}

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * argv → `{help}` | `{usage}` | `{op, sha256}`. Pure, and complete: a result
 * without `usage` is a fully validated call, so the caller can read stdin only
 * once this has said yes.
 *
 * An unrecognised flag is a usage error, never a guess: this route has exactly
 * one option, and `--bin`-style redirection does not exist to be mistyped.
 */
export function parseRuntimeArgs(args) {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) return { help: true };
  if (args.length === 0) return { usage: 'an op is required' };

  const [op, ...rest] = args;
  if (op.startsWith('-')) return { usage: 'an op is required' };
  if (!ALLOWED_OPS.includes(op)) return { usage: 'that op is not available on this route' };

  let sha256;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    let value;
    if (a === '--sha256') {
      value = rest[++i];
      if (value === undefined) return { usage: '--sha256 requires a value' };
    } else if (a.startsWith('--sha256=')) {
      value = a.slice('--sha256='.length);
    } else {
      return { usage: a.startsWith('-') ? 'unknown option' : 'unexpected argument' };
    }
    if (sha256 !== undefined) return { usage: '--sha256 is given more than once' };
    if (!HEX64.test(value)) {
      return { usage: '--sha256 must be a 64-char lowercase hex digest' };
    }
    sha256 = value;
  }
  if (sha256 === undefined) return { usage: '--sha256 <hex> is required' };
  return { op, sha256 };
}

/**
 * The engine of a package root, with the `sha256` and `bytes` a published
 * package declares for it (`null` in a source checkout). Throws `unsupported`
 * for a host the package has no engine for, and the reader's own reason for a
 * package that cannot be believed. A checkout's build never stands in for either.
 */
export function engineLocation(metaRoot, platform = process.platform) {
  const located = locateEngineSync(metaRoot, { platform, arch: process.arch });
  if (located.layout === 'unsupported') {
    throw new RuntimeError('unsupported', 'this package has no engine for this host',
      { reason: located.reason, supported: located.supported });
  }
  if (located.layout === 'refused') {
    throw new RuntimeError(located.reason, 'the engine of this package cannot be used');
  }
  return located;
}

/** The fixed engine path for a package root. No override exists anywhere. */
export function enginePath(metaRoot, platform = process.platform) {
  return engineLocation(metaRoot, platform).file;
}

/**
 * Every component from the package root down to the engine must be a real
 * directory, and the engine a real file — no symlink on the subpath.
 *
 * A link here would mean the bytes about to run are not the ones that live in
 * this package, which is exactly the claim the fixed path is supposed to make.
 * This is not hostile-mount hardening (a TOCTOU race on the directory is still
 * out of scope, as runtime.mjs states); it refuses the ordinary, visible case.
 *
 * In a published package the file must also have the byte count and the digest the
 * manifest declares. Callers may hash the file themselves and pass that on, which
 * says nothing about whether it is the packaged engine.
 */
export async function assertUnlinkedPath(metaRoot, platform = process.platform) {
  const { file, sha256, bytes } = engineLocation(metaRoot, platform);
  let at = metaRoot;
  for (const part of path.relative(metaRoot, file).split(path.sep)) {
    at = path.join(at, part);
    let st;
    try {
      st = await fsp.lstat(at);
    } catch {
      throw new RuntimeError('engine_unavailable', 'the local engine is not available');
    }
    if (st.isSymbolicLink()) {
      throw new RuntimeError('engine_unavailable', 'the local engine is not available');
    }
    const ok = at === file ? st.isFile() : st.isDirectory();
    if (!ok) throw new RuntimeError('engine_unavailable', 'the local engine is not available');
    if (at === file && bytes !== null && st.size !== bytes) {
      throw new RuntimeError('engine_size_mismatch', 'the engine is not the one this package declares');
    }
  }
  if (sha256 !== null && await digestFile(file) !== sha256) {
    throw new RuntimeError('digest_mismatch', 'the engine is not the one this package declares');
  }
  return file;
}

/** Thrown for anything the caller got wrong in the payload: exit 2, no echo. */
export class PayloadError extends Error {
  constructor(code) {
    super(code);
    this.name = 'PayloadError';
    this.code = code;
  }
}

const PLAIN_INT = /^-?\d+$/;
const NUMBER_AT = /-?\d(?:[\d.]|[eE][+-]?|\d)*/y;

/**
 * Refuse a payload holding a number this process cannot hand on unchanged.
 *
 * The request frame is built by the unchanged `encodeFrame`, i.e. by
 * JSON.stringify: an integer literal wider than a double would reach the engine
 * silently rounded, and `1e400` would reach it as `null`. Both are refused here
 * instead. Nothing is rewritten and nothing is rounded on the way through.
 *
 * Scope, stated plainly: an integer literal must survive exactly (checked in
 * BigInt, so an exactly-representable wide integer is still allowed), and every
 * literal must be finite. A fractional or exponent literal is accepted as the
 * double it denotes — that decimal-to-binary mapping is inherent to JSON itself,
 * not something this route introduces.
 */
export function assertRepresentableNumbers(text) {
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {                                  // skip the whole string token
      for (i += 1; i < text.length; i++) {
        if (text[i] === '\\') i += 1;
        else if (text[i] === '"') break;
      }
      continue;
    }
    if (c !== '-' && (c < '0' || c > '9')) continue;
    NUMBER_AT.lastIndex = i;
    const m = NUMBER_AT.exec(text);
    if (!m) continue;
    const lit = m[0];
    i = NUMBER_AT.lastIndex - 1;
    const n = Number(lit);
    if (!Number.isFinite(n)) throw new PayloadError('unrepresentable_number');
    if (PLAIN_INT.test(lit) && BigInt(lit) !== BigInt(n)) {
      throw new PayloadError('unrepresentable_number');
    }
  }
}

/**
 * Read stdin as ONE UTF-8 JSON payload, bounded.
 *
 * Strict UTF-8: a byte sequence that is not valid UTF-8 is refused rather than
 * silently repaired into a replacement character and sent as data. JSON.parse
 * settles "exactly one value" for us — trailing content after the first value,
 * or a second line, is a parse error, so a JSON-lines stream is not a payload.
 */
export async function readPayload(stream, maxBytes = MAX_INPUT_BYTES) {
  const chunks = [];
  let seen = 0;
  for await (const chunk of stream) {
    seen += chunk.length;
    if (seen > maxBytes) throw new PayloadError('payload_too_large');
    chunks.push(chunk);
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new PayloadError('payload_not_utf8');
  }
  if (text.trim() === '') throw new PayloadError('payload_required');
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new PayloadError('payload_not_one_json_value');
  }
  assertRepresentableNumbers(text);
  return value;
}

/** 128 + SIGINT, the conventional shell code for an interrupted foreground run. */
const EXIT_INTERRUPTED = 130;

/** A stable word per failure. Nothing from a path, a payload or child stderr. */
const report = (stderr, code) => stderr.write(`  aigentry runtime: ${code}\n`);

/**
 * A deadline as `{promise, cancel}`. The timer never holds the event loop open
 * and is cancelled by the caller the moment the race is over, so a deadline that
 * lost does not reject into nowhere.
 */
function expires(ms, code = 'payload_deadline') {
  let timer;
  const promise = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new PayloadError(code)), ms);
    timer.unref?.();
  });
  promise.catch(() => {});                 // never an unhandled rejection
  return { promise, cancel: () => clearTimeout(timer) };
}

/** Reject as soon as `signal` aborts, so a read in flight is not waited on. */
function aborted(signal) {
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

/**
 * The whole verb. Returns the process exit code; throws nothing.
 *
 * @param {object} o
 * @param {string[]} o.args       argv after the `runtime` verb
 * @param {string} o.metaRoot     package root (the engine path is derived, not given)
 * @param {NodeJS.ReadableStream} [o.stdin]
 * @param {NodeJS.WritableStream} [o.stdout]
 * @param {NodeJS.WritableStream} [o.stderr]
 * @param {string} [o.prefix]     program name, for the help text only
 * @param {{stdinMs?:number}} [o.bounds]
 *        Test-only seam: shortens the stdin deadline so a case about it is
 *        deterministic instead of a two-minute wait. It is an in-process
 *        parameter and nothing more — `bin/aigentry.js` never passes it, no argv
 *        flag sets it and no environment variable is read for it, so there is no
 *        public timeout override on this route.
 */
export async function runRuntimeVerb({
  args, metaRoot, stdin = process.stdin, stdout = process.stdout,
  stderr = process.stderr, prefix = 'aigentry', bounds = {}
}) {
  const stdinMs = Number.isInteger(bounds.stdinMs) && bounds.stdinMs > 0
    ? bounds.stdinMs
    : STDIN_DEADLINE_MS;
  // argv first, and argv alone: a usage error is settled with stdin untouched,
  // so a mistyped command exits instead of waiting for a payload that is not
  // coming. `--help` likewise reaches no disk and starts no engine.
  const parsed = parseRuntimeArgs(args);
  if (parsed.help) {
    stdout.write(usageText(prefix));
    return 0;
  }
  if (parsed.usage) {
    stderr.write(`  ${prefix} runtime: ${parsed.usage}\n`
      + `  Run: ${prefix} runtime --help\n`);
    return 2;
  }

  // One cancellation for the whole call: Ctrl-C (or a TERM) aborts the payload
  // read and the child alike. The adapter already terminates and *reaps* its
  // child on abort, so nothing of ours outlives this process.
  const controller = new AbortController();
  const interrupt = () => controller.abort(new RuntimeError('interrupted', 'interrupted'));
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);

  try {
    // The read is raced, so on an interrupt it is abandoned while still in
    // flight: its own later rejection is absorbed here rather than surfacing as
    // an unhandled rejection, and the stream itself is closed in `finally`.
    const read = readPayload(stdin);
    read.catch(() => {});
    // …and raced against a finite deadline as well, so an open pipe that never
    // delivers cannot park this process forever. If an interrupt and the expiry
    // land together the interrupt still owns the outcome — the handler below
    // checks `aborted` before it looks at anything else.
    const deadline = expires(stdinMs);
    let payload;
    try {
      payload = await Promise.race([read, aborted(controller.signal), deadline.promise]);
    } finally {
      deadline.cancel();
    }
    const file = await assertUnlinkedPath(metaRoot);

    // One request, version 1, through the unchanged batch client: no retry, and
    // an unknown outcome stays unknown rather than being sent a second time.
    const { settlements } = await requestBatch({
      artifact: {
        path: file,
        platform: process.platform,
        arch: process.arch,
        sha256: parsed.sha256
      },
      cwd: metaRoot,
      requests: [{ version: VERSION, id: '1', op: parsed.op, payload }],
      signal: controller.signal,
      limits: { maxOutputBytes: MAX_OUTPUT_BYTES, timeoutMs: TIMEOUT_MS }
    });

    // The unchanged runner does not throw on cancellation: it kills and
    // reaps the child, sets its own `canceled` flag and returns normally, and
    // `requestBatch` does not pass that flag on. So a SIGINT that lands after
    // the spawn arrives here as an ordinary settlement — `unknown` if no
    // terminal was written, or a complete result if one had just been written.
    // Reporting either of those would be wrong: the first turns a cancellation
    // into a failure, the second into a clean success for a run the operator
    // stopped. The interrupt is therefore decided here, before the settlement is
    // looked at at all. The child is already reaped by the runner.
    if (controller.signal.aborted) return EXIT_INTERRUPTED;

    const [settled] = settlements;
    if (settled.status === 'ok') {
      if (typeof settled.resultText !== 'string') {   // unreadable frame bytes
        report(stderr, 'invalid_terminal');
        return 1;
      }
      // The engine's own bytes, verbatim: never re-parsed, never re-serialised,
      // so a number it wrote exactly is printed exactly. The envelope is dropped.
      stdout.write(settled.resultText + '\n');
      return 0;
    }
    report(stderr, settled.status === 'error' ? settled.error : 'no_result');
    return 1;
  } catch (error) {
    if (controller.signal.aborted) return EXIT_INTERRUPTED;
    if (error instanceof PayloadError) {
      report(stderr, error.code);
      return 2;
    }
    // A RuntimeError code is already a stable category; anything else is kept
    // nameless on purpose, so no internal message can leak through this route.
    report(stderr, error instanceof RuntimeError ? error.code : 'runtime_failed');
    return 1;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    // An interrupt can land while stdin is still open — a caller that never
    // finished writing. Nothing more will be read, and an open pipe would hold
    // the event loop (and therefore this process) open forever, so it is closed
    // here: the exit code is already decided and no payload can change it.
    if (controller.signal.aborted) stdin.destroy?.();
  }
}
