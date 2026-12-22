/**
 * modules/installer/offline.mjs — installing from a local bundle with the
 * network REFUSED (I03).
 *
 * The mechanism already exists: `plan.mjs` plans, `artifacts.mjs` verifies a
 * local index, and `transaction.mjs` places through an append-only fsynced
 * journal that is "the only authority a revert trusts" (`transaction.mjs:204`).
 * What was missing is the **offline contract**: which steps need the network,
 * which do not, and what happens when it is REFUSED rather than merely absent.
 * Without it, "it installed offline" and "it installed because the machine
 * happened to be online" are the same record.
 *
 * THIS FILE ADDS NO DURABLE STORE. The journal is reused exactly as it is.
 *
 * THE ANNOTATION IS NEVER INFERRED HERE. `step.network` is written by the
 * planner, never here; a step that carries none is `unknown`, and `unknown`
 * is NOT `not_required`: under refusal the plan stops **before** that step
 * and names it. An unclassified step reading as a safe one is the exact
 * defect this tranche keeps finding.
 *
 * WHAT REFUSAL MEANS HERE, AND WHAT IT DOES NOT. `refuseNetwork()` replaces the
 * connection entry points of `node:net`, `node:dns`, `node:http`, `node:https`,
 * `node:tls` and `node:http2` for the duration of one plan, records every
 * attempt, and throws `offline_install/network_refused` at the caller. It
 * restores them in a `finally`, always. That makes a `not_required` annotation
 * checkable **through those entry points**: a step that reaches for the network
 * by one of them is DETECTED, not merely unlucky.
 *
 * It is NOT a proof that a step stayed offline. The global `fetch` client, a
 * reference to an entry point captured before the guard rose, a child process,
 * a native addon — each reaches a socket without passing anything here, and
 * each is named in `DETECTION.cannotObserve`. "No attempt observed" is a fact
 * about this process, never a statement that no network was used; for that the
 * receipt says `stated`, not `observed`. No socket is ever created here, so
 * nothing needs a listening port.
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, resolve, sep } from 'node:path';

import { applyPlan, loadTransaction, listTransactions, revertTransaction, targetPath }
  from './transaction.mjs';
import { isWritingStep } from './plan.mjs';

/** The three values of a step's network need (**provisional**, one place). */
export const NETWORK = Object.freeze({
  REQUIRED: 'required',
  NOT_REQUIRED: 'not_required',
  UNKNOWN: 'unknown',
});

/** The refusals of this unit (**provisional**), in the order they are made. */
export const REFUSALS = Object.freeze({
  NETWORK_REQUIRED: 'offline_install/network_required',
  NETWORK_UNKNOWN: 'offline_install/network_unknown',
  NETWORK_REFUSED: 'offline_install/network_refused',
  MISSING_ARTIFACT: 'offline_install/required_artifact_missing',
  TARGET_BUSY: 'offline_install/target_already_running',
  TARGET_CHANGED: 'offline_install/target_changed_since_plan',
  PLAN_BLOCKED: 'offline_install/plan_blocked',
});

/** An attempt a refused step made, as a name and nothing else. */
const attemptOf = (api, detail) => ({ api, detail });

/**
 * What the refusal watches, and what it cannot watch. This is the honest
 * scope of the word "observed" in a receipt, and it is stated in one place.
 */
export const DETECTION = Object.freeze({
  scope: 'in_process',
  // Every name here has a guard installed on it, and `refuseNetwork().installed`
  // reports the ones that were actually patched on a given run: a name the
  // receipt advertises without a guard behind it is cover that does not exist.
  // `tls` and `http2` are guarded under their own names rather than left to land
  // in `net` internals — where they happen to end up today is not a contract.
  watches: Object.freeze([
    'net.Socket.connect', 'net.connect', 'net.createConnection',
    'dns.lookup', 'dns.promises.lookup',
    'http.request', 'http.get', 'https.request', 'https.get',
    'tls.connect', 'http2.connect',
  ]),
  // Named so that nobody reads the absence of an attempt as proof of offline.
  // `global-fetch` has its own client stack, and a reference captured before the
  // guard rose keeps pointing at the original function: both reach a socket
  // without passing anything above.
  cannotObserve: Object.freeze([
    'child-process', 'native-addon', 'out-of-process',
    'global-fetch', 'reference-captured-before-the-guard',
  ]),
  // NOT how this works: proxy variables bind only clients that honour them.
  notBy: Object.freeze(['HTTP_PROXY', 'HTTPS_PROXY', 'proxy environment']),
});

/** The real builtins, as shared mutable objects. */
function realModules() {
  const require = createRequire(import.meta.url);
  return {
    net: require('node:net'),
    dns: require('node:dns'),
    http: require('node:http'),
    https: require('node:https'),
    tls: require('node:tls'),
    http2: require('node:http2'),
  };
}

/**
 * Refuse the network for the duration of one plan.
 *
 * WHAT IS ACTUALLY OBSERVED, and how. By default this patches the **real**
 * builtins — not an injected copy, and **not** proxy environment variables.
 * An unroutable proxy binds only clients that honour `HTTP(S)_PROXY`, so a
 * step that opens a socket directly would sail past it and its false
 * `not_required` annotation would still read as proven. The entry points below
 * are shared mutable objects, so patching them catches a step that did its own
 * `import('node:net')`: `net.Socket.prototype.connect` is the one that matters,
 * because `net.connect`, `net.createConnection`, `http` and `https` all end up
 * there. Verified by case 4b, which connects through its own import.
 *
 * WHAT IS NOT OBSERVED, and therefore never claimed: anything out of this
 * process — a child process, a native addon, a syscall reached another way.
 * For those the annotation is a CLAIM, and the receipt says `stated`, not
 * `observed` (see `DETECTION`).
 *
 * The originals are captured first and put back by `restore()`, which callers
 * run in a `finally`. Nothing here opens, binds or listens on anything.
 */
export function refuseNetwork({ modules } = {}) {
  const real = modules ?? realModules();
  const net = real.net ?? null;
  const dns = real.dns ?? null;
  const http = real.http ?? null;
  const https = real.https ?? null;
  const tls = real.tls ?? null;
  const http2 = real.http2 ?? null;
  const attempts = [];
  const saved = [];
  // What a guard was actually installed on, this run. A caller that handed in a
  // partial module bag gets a shorter list, and the receipt says so rather than
  // repeating the full name list it could not patch.
  const installed = [];

  const guard = (holder, name, api) => {
    if (!holder || typeof holder[name] !== 'function') return;
    installed.push(api);
    saved.push([holder, name, holder[name]]);
    holder[name] = (...args) => {
      attempts.push(attemptOf(api, describeTarget(args)));
      throw Object.assign(new Error(REFUSALS.NETWORK_REFUSED), {
        code: 'OFFLINE_INSTALL_NETWORK_REFUSED', api,
      });
    };
  };

  guard(net, 'connect', 'net.connect');
  guard(net, 'createConnection', 'net.createConnection');
  guard(net?.Socket?.prototype, 'connect', 'net.Socket.connect');
  guard(dns, 'lookup', 'dns.lookup');
  guard(dns?.promises, 'lookup', 'dns.promises.lookup');
  guard(http, 'request', 'http.request');
  guard(http, 'get', 'http.get');
  guard(https, 'request', 'https.request');
  guard(https, 'get', 'https.get');
  // Named transports of their own: refused here, before they reach net.
  guard(tls, 'connect', 'tls.connect');
  guard(http2, 'connect', 'http2.connect');

  return {
    attempts,
    installed,
    restore() {
      for (const [holder, name, original] of saved.reverse()) holder[name] = original;
      saved.length = 0;
    },
  };
}

/**
 * What a refused call was aiming at, as a bare host or port — never a URL with
 * credentials, and never a path from the caller's arguments.
 */
function describeTarget(args) {
  const first = args[0];
  if (typeof first === 'number') return `port:${first}`;
  if (typeof first === 'string') return 'host-or-url-withheld';
  if (first && typeof first === 'object') {
    const port = Number.isInteger(first.port) ? `port:${first.port}` : null;
    return port ?? 'options-withheld';
  }
  return 'unspecified';
}

/**
 * Classify every writing step BEFORE anything is placed.
 *
 * Three answers, kept three: a step the planner marked `required`, a step it
 * marked (or left) `unknown`, and a step it marked `not_required`. The first
 * two stop the plan; neither reads as the third, and neither reads as success.
 */
export function admit(plan) {
  const writing = plan.steps.filter(isWritingStep);
  const required = [];
  const unknown = [];
  for (const step of writing) {
    if (step.network === NETWORK.NOT_REQUIRED) continue;
    if (step.network === NETWORK.REQUIRED) required.push(step.name);
    else unknown.push(step.name);   // absent, misspelled or literally `unknown`
  }
  return { writing, required, unknown };
}

/** The required artifacts the bundle does not supply, named before placement. */
export function missingRequired(plan) {
  return plan.steps
    .filter(step => step.required && step.artifact === null)
    .map(step => step.name);
}

/**
 * The evidence half of a receipt: what was OBSERVED, and what is only STATED.
 *
 * `observed` is a fact about this process and nothing more — either an attempt
 * was detected at one of `watches`, or no attempt was made through any of them.
 * `stated` names the steps whose `not_required` annotation is a CLAIM by the
 * planner: it is what a green run does NOT prove, because `cannotObserve`
 * lists the ways a step could still have reached the network unseen. A caller
 * must not read "no attempt observed" as "this step used no network".
 *
 * `watches` is what a guard was installed on for THIS run, not the name list:
 * an advertised entry point nothing patched would be cover that does not exist.
 * Anything named but not installed is reported separately, never silently.
 */
function evidenceOf(attempts, writing, installed = []) {
  const watches = [...installed];
  return {
    observed: attempts.length > 0 ? 'attempt_detected' : 'no_in_process_attempt',
    stated: writing
      .filter(step => step.network === NETWORK.NOT_REQUIRED)
      .map(step => step.name),
    scope: DETECTION.scope,
    watches,
    watchesNotInstalled: DETECTION.watches.filter(api => !watches.includes(api)),
    cannotObserve: [...DETECTION.cannotObserve],
    notBy: [...DETECTION.notBy],
  };
}

/** A refusal: a name, the steps it names, and nothing of the caller's values. */
const refused = (refusal, steps, extra = {}) => ({
  state: 'refused', refusal, steps, network: 'refused',
  attempts: [], placed: [], transaction: null, ...extra,
});

/** Every regular file under a placed target, as prefix-relative paths. */
function filesUnder(prefix, target) {
  const base = resolve(prefix);
  const out = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort(byName)) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) out.push(relative(base, path).split(sep).join('/'));
    }
  };
  if (fs.existsSync(target)) walk(target);
  return out;
}

const byName = (a, b) => a.name.localeCompare(b.name);

/**
 * Install one plan from a local bundle with the network refused.
 *
 * Order, and it matters (계획 → 전체 사전 검증 → 동의된 배치 → 검증):
 * the plan's verdict, the required artifacts it lacks, the one-execution rule,
 * the changed-target re-check and the network classification are ALL decided
 * before a single byte is placed. Only then is the refusal guard raised and
 * `applyPlan` called.
 */
export function installOffline(input) {
  const prefix = resolve(input.prefix);
  const { plan, artifactRoot } = input;

  // The 필수 누락 list first: a plan is `blocked` precisely because
  // a required artifact is absent, and "blocked" alone does not NAME it. The
  // specific answer must not be swallowed by the generic one.
  const missing = missingRequired(plan);
  if (missing.length > 0) return refused(REFUSALS.MISSING_ARTIFACT, missing);

  if (plan.verdict === 'blocked') return refused(REFUSALS.PLAN_BLOCKED, []);

  const { writing, required, unknown } = admit(plan);
  // `required` first, then `unknown`: both stop the plan, and a caller can tell
  // "this step needs the network" from "nobody classified this step".
  if (required.length > 0) return refused(REFUSALS.NETWORK_REQUIRED, required);
  if (unknown.length > 0) return refused(REFUSALS.NETWORK_UNKNOWN, unknown);

  const busy = runningTargets(prefix, writing);
  if (busy.length > 0) return refused(REFUSALS.TARGET_BUSY, busy);

  const changed = changedTargets(prefix, writing);
  if (changed.length > 0) return refused(REFUSALS.TARGET_CHANGED, changed);

  return place({ prefix, plan, artifactRoot, verify: input.verify, modules: input.modules });
}

/** Raise the guard, place, and lower it whatever happens. */
function place({ prefix, plan, artifactRoot, verify, modules }) {
  const guard = refuseNetwork({ modules });
  try {
    const receipt = applyPlan({
      prefix, plan, artifactRoot,
      ...(verify === undefined ? {} : { verify }),
    });
    const placed = receipt.placed.map(row => ({
      pkg: row.pkg,
      version: row.version,
      files: filesUnder(prefix, targetPath(prefix, row.pkg)),
    }));
    return {
      state: 'installed', network: 'refused', refusal: null,
      steps: plan.steps.filter(isWritingStep).map(step => step.name),
      attempts: [...guard.attempts], placed,
      evidence: evidenceOf(guard.attempts, plan.steps.filter(isWritingStep), guard.installed),
      transaction: transactionIdOf(prefix),
    };
  } catch (error) {
    // A step that reached for the network under refusal: the attempt is the
    // evidence, and the step FAILS. The annotation was wrong, not the machine.
    const attempts = [...guard.attempts];
    return {
      state: attempts.length > 0 ? 'attempted_network' : 'failed',
      network: 'refused',
      refusal: attempts.length > 0 ? REFUSALS.NETWORK_REFUSED : null,
      reason: attempts.length > 0 ? undefined : String(error.message ?? 'install failed'),
      steps: [], attempts, placed: [],
      evidence: evidenceOf(attempts, plan.steps.filter(isWritingStep), guard.installed),
      transaction: transactionIdOf(prefix),
    };
  } finally {
    guard.restore();
  }
}

/** The newest transaction id this prefix holds, or null. Ids, not objects. */
function transactionIdOf(prefix) {
  const ids = listTransactions(prefix);
  return ids.length > 0 ? ids[ids.length - 1] : null;
}

/** Every transaction under this prefix, read through the journal only. */
function transactionsOf(prefix) {
  return listTransactions(prefix).map(id => {
    try {
      return loadTransaction(prefix, id);
    } catch {
      return null;   // an unreadable transaction is not an absent one; see below
    }
  });
}

const hasStep = (tx, step) => tx.records.some(record => record.step === step);

/**
 * Targets another execution is already placing (대상별 단일 실행만).
 *
 * The journal is the only authority: a transaction that began and has neither
 * committed nor reverted is still running, and its packages are claimed. An
 * UNREADABLE transaction claims every target of this plan rather than none —
 * a transaction nobody could read is not a transaction that is not there.
 */
function runningTargets(prefix, writing) {
  const claimed = new Set();
  let unreadable = false;
  for (const tx of transactionsOf(prefix)) {
    if (tx === null) {
      unreadable = true;
      continue;
    }
    if (hasStep(tx, 'committed') || hasStep(tx, 'reverted')) continue;
    // The packages are declared once, in the `begin` record (`transaction.mjs`
    // writes `components` there); later records carry a slot number, not a
    // package name. Reading the declaration is what makes an interrupted run
    // claim its targets at all.
    for (const component of tx.records[0].components ?? []) {
      if (typeof component?.pkg === 'string') claimed.add(component.pkg);
    }
  }
  return writing
    .filter(step => unreadable || claimed.has(step.pkg))
    .map(step => step.name);
}

/**
 * Targets that changed since the plan was made (변경된 대상은 옛
 * 계획으로 덮지 않고 다시 점검한다).
 *
 * The plan recorded what it observed: `from` (the installed version) and,
 * when the target was occupied, `preimage` (its identity). If the target now
 * says something else, the plan is stale for that target and is NOT applied —
 * the caller must re-plan. A target that cannot be inspected counts as changed,
 * never as unchanged.
 */
function changedTargets(prefix, writing) {
  const changed = [];
  for (const step of writing) {
    const observed = inspectNow(prefix, step.pkg);
    if (observed.unreadable) {
      changed.push(step.name);
      continue;
    }
    const nowVersion = observed.version;
    if ((step.from ?? null) !== (nowVersion ?? null)) changed.push(step.name);
  }
  return changed;
}

/** What the target says right now, without trusting the plan's copy of it. */
function inspectNow(prefix, pkg) {
  const target = targetPath(prefix, pkg);
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return { version: null, unreadable: false };
  if (!stat.isDirectory()) return { version: null, unreadable: true };
  try {
    const manifest = JSON.parse(fs.readFileSync(join(target, 'package.json'), 'utf8'));
    const version = typeof manifest.version === 'string' ? manifest.version : null;
    return { version, unreadable: version === null };
  } catch {
    return { version: null, unreadable: true };
  }
}

/**
 * What the journals say is already placed, as `pkg@version`.
 *
 * `applyPlan` is all-or-nothing, so an interrupted run leaves a transaction
 * that never committed; only a committed one placed anything. The journal is
 * the authority for which is which — nothing here looks at the tree to decide
 * it (`transaction.mjs:204`).
 */
export function placedByJournal(prefix) {
  const done = new Set();
  for (const tx of transactionsOf(prefix)) {
    if (tx === null || !hasStep(tx, 'committed') || hasStep(tx, 'reverted')) continue;
    for (const component of tx.records[0].components ?? []) {
      if (component?.pkg && component?.to) done.add(`${component.pkg}@${component.to}`);
    }
  }
  return done;
}

/**
 * Resume an interrupted install: place only what the journal does not already
 * record as placed, and report what was skipped rather than repeating it.
 */
export function resumeOffline(input) {
  const prefix = resolve(input.prefix);
  const done = placedByJournal(prefix);
  const { plan } = input;
  const skipped = [];
  const steps = plan.steps.filter(step => {
    if (!isWritingStep(step)) return true;
    const key = `${step.pkg}@${step.to ?? step.artifact?.version}`;
    if (!done.has(key)) return true;
    skipped.push(step.name);
    return false;
  });

  if (steps.filter(isWritingStep).length === 0) {
    return {
      state: 'already_installed', network: 'refused', refusal: null,
      steps: [], skipped, attempts: [], placed: [], transaction: transactionIdOf(prefix),
    };
  }
  const receipt = installOffline({ ...input, plan: { ...plan, steps } });
  return { ...receipt, skipped };
}

/**
 * Revert a committed transaction. The journal is the only authority: the id is
 * all this takes, and `revertTransaction` validates every record before it
 * opens a path. The guard stays up, so a revert cannot reach the network
 * either.
 */
export function revertOffline(input) {
  const prefix = resolve(input.prefix);
  const guard = refuseNetwork({ modules: input.modules });
  try {
    const receipt = revertTransaction({ prefix, id: input.id, ...(input.force ? { force: true } : {}) });
    return {
      state: 'reverted', network: 'refused', refusal: null,
      attempts: [...guard.attempts],
      restored: (receipt.restored ?? receipt.displaced ?? []).map(row => row.pkg),
      removed: (receipt.removed ?? receipt.placed ?? []).map(row => row.pkg),
      transaction: input.id,
    };
  } finally {
    guard.restore();
  }
}
