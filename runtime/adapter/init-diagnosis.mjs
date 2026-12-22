// F06 (U45) — the init diagnosis reaches a user, and the path is walked once.
//
// `init_diagnosis.rs` decides from facts about each ancestor; `init_diagnosis_op.rs`
// reads them; the arm is on the route and the name is on `ALLOWED_OPS` already.
// What did not exist is a **walker**: somebody to collect those facts, exactly
// once, and hand them over. This is that walker and nothing else — it
// re-derives no decision the kernel makes and adds no platform behaviour.
//
// Why "once" is the whole point: two walks between the check and the apply is
// the natural implementation and the only real hazard here, because the two
// halves can disagree and the second one wins silently. So the walk is one
// `lstat` per path component, the last of which also answers for the private
// root, and the identities it saw are kept for the apply to be measured
// against (amendment 7's "re-query identity immediately before the write").
//
// What it never does: start a process, open a socket, read a body, or write
// anything without an explicit approval. It imports no `node:child_process`,
// `node:net`, `node:http`, `node:https`, `node:dgram` or `node:tls` and calls
// no `fetch`; spawning the engine stays `client.mjs`'s job, behind the fixed
// package-local path and the digest gate `cli.mjs` already enforces.
//
// Nothing here is a published interface: no CLI, MCP, SDK or HTTP semantics of
// any existing package are changed. A caller opts in by importing this module.
import path from 'node:path';
import { promises as fsp } from 'node:fs';
import { createHash } from 'node:crypto';

/**
 * Every public word of this unit, in one place. **All provisional** — the
 * user decides public names before any release, and nothing below spells one
 * of these strings a second time.
 */
export const NAMES = Object.freeze({
  verb: 'init',
  subverb: 'diagnose',
  op: 'init-diagnosis',
  requestId: 'init-diagnosis-1',
  errorRootNotCanonical: 'init-diagnosis/root-not-canonical',
  errorRootNotStated: 'init-diagnosis/root-not-stated',
  errorApprovalAbsent: 'init-diagnosis/approval-absent',
  errorTargetChanged: 'init-diagnosis/target-changed',
  elision: '…'
});

/** A refusal of this adapter's own, with a stable category and no payload. */
export class InitDiagnosisError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'InitDiagnosisError';
    this.code = code;
  }
}

/**
 * The root must be stated, absolute and already canonical — checked **before
 * any stat**, which is `roots.rs`'s existing discipline and not a new rule.
 * A relative or dot-laden path is refused rather than resolved, because
 * resolving it here would decide which root the user meant.
 *
 * @param {unknown} root
 * @returns {string[]} the path's components, in order
 */
export function rootComponents(root, base) {
  if (typeof root !== 'string' || root.trim() === '') {
    throw new InitDiagnosisError(NAMES.errorRootNotStated, 'the root must be a non-empty path');
  }
  if (!path.isAbsolute(root)) {
    throw new InitDiagnosisError(NAMES.errorRootNotCanonical, 'the root must be absolute');
  }
  const parts = root.split(path.sep).filter((part) => part !== '');
  if (parts.some((part) => part === '.' || part === '..')) {
    throw new InitDiagnosisError(NAMES.errorRootNotCanonical, 'the root must be canonical');
  }
  if (path.normalize(root) !== root && `${path.normalize(root)}${path.sep}` !== root) {
    throw new InitDiagnosisError(NAMES.errorRootNotCanonical, 'the root must be canonical');
  }
  if (base !== undefined) {
    // The chain this unit is about is the one **below the declared
    // workspace base** — the ancestors an init creates and a user can fix.
    // Measured reason, not a preference: from `/` down, an ancestor is always
    // somebody else's (`/private` answers `foreign_owner` on macOS), so a
    // whole-filesystem chain makes `ready` unreachable for every real root,
    // and the facts would be about directories the init never touches.
    if (typeof base !== 'string' || !path.isAbsolute(base)) {
      throw new InitDiagnosisError(NAMES.errorRootNotCanonical, 'the base must be an absolute path');
    }
    const inside = path.relative(base, root);
    if (inside === '' || inside.startsWith('..') || path.isAbsolute(inside)) {
      throw new InitDiagnosisError(NAMES.errorRootNotCanonical, 'the root must be under the base');
    }
    return inside.split(path.sep).filter((part) => part !== '');
  }
  if (parts.length === 0) {
    throw new InitDiagnosisError(NAMES.errorRootNotCanonical, 'the root must name a directory');
  }
  return parts;
}

/**
 * What one `lstat` says, in the kernel's vocabulary.
 *
 * **This function is the producer of ownership and mode.** `roots.rs`'s `Stat`
 * supplies kind and identity only — `is_dir`, `is_file`, `dev`, `ino`
 * (`roots.rs:138-145`), on unix and non-unix alike; it carries no uid, no gid
 * and no mode, and the `#[cfg(not(unix))]` twin differs only by dropping
 * `dev`/`ino`. `init_diagnosis.rs` nonetheless asks for `owner` and
 * `mode_0700`, so unless they are read here they have no producer at all.
 * They are read here, from the stat already taken, and from nothing else.
 *
 * Where the platform has no such notion, the fact is **omitted** rather than
 * defaulted: the op reads an omitted fact as `Bit::NotObserved` / its
 * not-observed owner, and the kernel answers `undetermined` naming the fact.
 * That is the point — never "owned", never "0700", and never the `false` that
 * an observation would have produced.
 */
function factsFromStat(stat, { platform, uid }) {
  const out = {};
  if (stat === null) {
    out.kind = 'missing';
    return out;
  }
  if (stat.isSymbolicLink()) out.kind = 'symlink';
  else if (stat.isDirectory()) out.kind = 'directory';
  else out.kind = 'not_a_directory';
  // Not a Rust `cfg`: the question is whether *this* platform has the notion
  // at all. Win32 has no POSIX uid or permission bits, so `stat.uid` and
  // `stat.mode` there are not observations of ownership or of other-
  // writability, and reporting them would be stating a fact nobody read.
  if (platform === 'win32') return out;
  out.owner = stat.uid === uid ? 'own' : 'foreign';
  out.other_writable = (stat.mode & 0o002) !== 0;
  return out;
}

/** The identity of a component, for the apply to be measured against. */
function identityOf(stat) {
  return stat === null ? null : `${stat.dev}:${stat.ino}`;
}

/**
 * **The single walk.** One `lstat` per component of the stated root, in order,
 * and no second pass: the last component's own stat is what answers for the
 * private root as well, so the call count is exactly the component count and a
 * reader can check that claim with an instrumented fs.
 *
 * Returns the payload `init_diagnosis_op.rs` reads (`read_facts`) plus the
 * identities seen, which are this walk's receipt and the only thing the apply
 * compares against.
 *
 * @param {{root: string, fs?: object, platform?: string, uid?: number}} options
 */
export async function walkOnce({ root, base, fs = fsp, platform = process.platform, uid } = {}) {
  const components = rootComponents(root, base);
  const prefix = base === undefined ? path.sep : base;
  const owner = uid === undefined ? (process.getuid ? process.getuid() : -1) : uid;
  const ancestors = [];
  const identities = [];
  let last = null;
  for (let index = 0; index < components.length; index += 1) {
    const target = path.join(prefix, ...components.slice(0, index + 1));
    let stat = null;
    try {
      stat = await fs.lstat(target);
    } catch (error) {
      if (error && error.code !== 'ENOENT') throw error;
    }
    ancestors.push({ label: components[index], component: index, ...factsFromStat(stat, { platform, uid: owner }) });
    identities.push(identityOf(stat));
    last = stat;
  }
  // The last component **is** the private root: its facts come from the stat
  // already taken, never from a second one.
  const privateRoot = {
    label: components[components.length - 1],
    ...factsFromStat(last, { platform, uid: owner }),
    root_components_observed: components.length
  };
  if (platform !== 'win32' && last !== null) {
    privateRoot.mode_0700 = (last.mode & 0o777) === 0o700;
  }
  return { components, ancestors, privateRoot, identities };
}

/**
 * One walk, one batch, one answer.
 *
 * `same_target_as_checked` is stated **only** from an observation: with no
 * earlier walk to compare against, the walk itself is the check and the facts
 * describe the target as it was at that moment; with `checked` supplied (an
 * earlier walk's `identities`), the bit is the comparison's result and a
 * mismatch is reported as the `false` the kernel turns into
 * `target_changed` / `recheck_from_the_start`. It is never assumed.
 *
 * @param {{root: string, artifact: object, cwd?: string, fs?: object,
 *   base?: string, platform?: string, uid?: number, checked?: (string|null)[],
 *   request?: Function}} options
 */
export async function diagnosePath({
  root,
  base,
  artifact,
  cwd = process.cwd(),
  fs = fsp,
  platform = process.platform,
  uid,
  checked,
  request
} = {}) {
  const walk = await walkOnce({ root, base, fs, platform, uid });
  const facts = {
    ancestors: walk.ancestors,
    root_components: walk.components,
    private_root: walk.privateRoot
  };
  if (checked !== undefined) {
    facts.same_target_as_checked = sameIdentities(checked, walk.identities);
  } else {
    facts.same_target_as_checked = true;
  }
  const send = request ?? (await import('./client.mjs')).requestBatch;
  const batch = await send({
    artifact,
    cwd,
    requests: [{ version: 1, id: NAMES.requestId, op: NAMES.op, payload: facts }]
  });
  const settlement = batch.settlements[0];
  if (settlement.status !== 'ok') {
    throw new InitDiagnosisError(settlement.error, 'the engine refused the diagnosis');
  }
  return { answer: JSON.parse(settlement.resultText), facts, identities: walk.identities, batch };
}

/** Two walks saw the same path when every component's identity matches. */
export function sameIdentities(before, after) {
  if (!Array.isArray(before) || !Array.isArray(after) || before.length !== after.length) return false;
  return before.every((identity, index) => identity !== null && identity === after[index]);
}

/**
 * The apply gate. It initialises nothing by itself — it decides whether an
 * initialisation may proceed, and it is the only place the check-then-apply
 * race is closed:
 *
 *   1. approval must be the literal `true`. Absent, `'yes'`, `1` or a truthy
 *      object is **not** an approval and nothing is written for it;
 *   2. the path is re-walked and compared to the identities the diagnosis
 *      recorded, immediately before anything could be written (amendment 7's
 *      rule, a different subject);
 *   3. a mismatch is handed to the kernel as the observation it is —
 *      `same_target_as_checked: false` — and the kernel's own
 *      `target_changed` / `recheck_from_the_start` is the answer, not a word
 *      invented here;
 *   4. only a `ready` answer from the kernel lets `applied` be anything but
 *      false, and even then this function performs no initialisation: it
 *      returns the steps its caller is cleared to take.
 *
 * @param {{root: string, base?: string, artifact: object, approval?: unknown,
 *   checked?: (string|null)[], fs?: object, cwd?: string, platform?: string,
 *   uid?: number, request?: Function}} options
 */
export async function applyApproved({ approval, checked, ...rest } = {}) {
  if (approval !== true) {
    return { applied: false, reason: NAMES.errorApprovalAbsent, answer: null, cleared: [] };
  }
  const diagnosed = await diagnosePath({ ...rest, checked });
  if (checked !== undefined && !sameIdentities(checked, diagnosed.identities)) {
    return {
      applied: false,
      reason: NAMES.errorTargetChanged,
      answer: diagnosed.answer,
      cleared: []
    };
  }
  if (diagnosed.answer.diagnosis !== 'ready') {
    return { applied: false, reason: diagnosed.answer.problem ?? diagnosed.answer.missing_fact, answer: diagnosed.answer, cleared: [] };
  }
  // Cleared, and nothing done: this unit performs no initialisation of a real
  // Orchestrator (`F.md:99` keeps each platform's own path), so the caller is
  // told what it may now do and does it itself.
  return { applied: false, cleared: [NAMES.subverb], reason: null, answer: diagnosed.answer };
}

/**
 * What a user is shown. `F.md:101`: **출력 경로는 필요한 부분만 표시한다** — so
 * the path is elided to its last two components and no absolute prefix, no
 * home directory and no intermediate label is printed. The engine's answer
 * already names positions rather than labels; this adds the one label the
 * user needs to act on and nothing else.
 *
 * Returns plain data, so a caller renders it as it likes; nothing here writes
 * to a stream.
 *
 * @param {{answer: object, facts: object}} diagnosed
 * @param {{base?: string, show?: number}} view
 */
export function renderForUser(diagnosed, { show = 2 } = {}) {
  const components = diagnosed.facts.root_components;
  const tail = components.slice(-show);
  const elided = components.length > tail.length;
  const shownPath = (elided ? `${NAMES.elision}${path.sep}` : '') + tail.join(path.sep);
  const out = {
    section: diagnosed.answer.section,
    diagnosis: diagnosed.answer.diagnosis,
    ready: diagnosed.answer.ready,
    path_shown: shownPath,
    ancestors_checked: components.length
  };
  if (diagnosed.answer.problem !== undefined) out.problem = diagnosed.answer.problem;
  if (diagnosed.answer.remedy !== undefined) out.remedy = diagnosed.answer.remedy;
  if (diagnosed.answer.missing_fact !== undefined) out.missing_fact = diagnosed.answer.missing_fact;
  if (diagnosed.answer.index !== undefined) out.at_position = diagnosed.answer.index;
  return out;
}

/**
 * Recovery after an interrupted run, by comparison and never by repetition
 * (`F.md:103`: 불완전 실행은 파일 지문을 대조해 복구한다). Each expected file is
 * read and hashed once, and compared with what the interrupted run recorded.
 *
 * Four answers, and the fourth is the point: a file whose fingerprint was
 * never recorded is **`fingerprint_not_recorded`** — not "matches", which
 * would make an unrecorded file look finished, and not "differs", which would
 * make it look damaged. An unobserved thing gets its own answer.
 *
 * Reads only. Nothing is written, re-run or repaired here.
 *
 * @param {{root: string, recorded: Record<string, string|null>, fs?: object}} options
 */
export async function compareFingerprints({ root, recorded, fs = fsp } = {}) {
  rootComponents(root);
  const out = {};
  for (const [name, fingerprint] of Object.entries(recorded ?? {})) {
    if (typeof fingerprint !== 'string' || fingerprint === '') {
      out[name] = 'fingerprint_not_recorded';
      continue;
    }
    let bytes = null;
    try {
      bytes = await fs.readFile(path.join(root, name));
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        out[name] = 'absent';
        continue;
      }
      throw error;
    }
    out[name] = createHash('sha256').update(bytes).digest('hex') === fingerprint ? 'matches' : 'differs';
  }
  return out;
}
