// adapter/backup.mjs — the operation-state seam in front of backup and
// restore.
//
// This file performs **no filesystem work of its own**: every byte that moves
// moves through the existing `modules/recovery/backup.mjs`, and every fact it
// learns about a directory it learns through that module's two read-only
// functions, `inspectStore` and `inspectBackup`. It copies nothing, publishes nothing, removes
// nothing, overwrites nothing and activates nothing.
//
// What it adds is the answer. The existing functions either return a frozen
// success or throw a string; neither can say "stopped before anything was
// published" or "something is on the disk and nobody recorded whether it
// finished". So this route turns the operation into a typed state —
// `verified`, `refused`, `cancelled`, `completed`, `confirmation-needed` —
// decided by the offline Rust kernel from facts gathered here. Two answers are
// the module's own, because the kernel has no fact for them: no offline window
// was stated, and a published copy could not be verified.
//
// No private path leaves this module. The existing functions put absolute
// paths in both their results and their error messages; those are read here
// and never forwarded. A caller gets a state, a reason category or a digest,
// and with a digest also `completeness`: what is known about the original store.
//
// Nothing here resumes, retries, overwrites or activates on its own. A
// `confirmation-needed` answer is a question for a person, not a plan.

import {
  backup as moduleBackup, restore as moduleRestore,
  completenessOf, holdsPin, inspectBackup, inspectStore, readPin
} from '../../modules/recovery/backup.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { requestBatch } from './client.mjs';

const OPTION_KEYS = [
  'artifact', 'destination', 'intent', 'limits', 'signal', 'source', 'sourceState', 'window'
];
const REQUEST_ID = 'backup-state-1';

/** The two requests a caller may make. No default, and nothing else. */
const INTENTS = ['fresh', 'recovery-confirmation'];

/** A refusal that carries a category and never a path. */
export class BackupStateError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'BackupStateError';
    this.code = code;
    if (details) this.details = Object.freeze({ ...details });
  }
}

const refuse = (code, message, details) => {
  throw new BackupStateError(code, message, details);
};

/**
 * The state the window pinned, copied once so that a later change to the
 * caller's object cannot reach the check. Both backup requests check all of it,
 * the optional digest included, and a key that would not be checked is refused.
 * A restore is checked against the backup's own manifest instead, so there it
 * is refused rather than accepted and ignored.
 */
function pinnedState({ sourceState }, kind, label) {
  if (sourceState === undefined) return undefined;
  if (kind !== 'backup') {
    refuse('invalid_argument', 'sourceState belongs to a backupStore request only');
  }
  const pin = readPin(sourceState);
  if (pin === null) {
    refuse('invalid_argument',
      `${label} takes sourceState as { slots, bytes } with an optional digest`);
  }
  return pin;
}

function checkArguments(options, label) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    refuse('invalid_argument', `${label} takes one options object`);
  }
  for (const key of Object.keys(options)) {
    if (!OPTION_KEYS.includes(key)) refuse('invalid_argument', `${label} does not take ${key}`);
  }
  for (const key of ['source', 'destination']) {
    if (typeof options[key] !== 'string' || options[key] === '') {
      refuse('invalid_argument', `${label} needs a ${key} directory`);
    }
  }
  if (options.artifact === undefined) refuse('invalid_argument', `${label} needs a pinned engine`);
  // The intent is a closed argument with no default. Absent or unknown is an
  // `invalid_argument`: defaulting it would be exactly the guess that lets a
  // request which copied nothing answer `completed`.
  if (!INTENTS.includes(options.intent)) {
    refuse('invalid_argument',
      `${label} needs intent: one of ${INTENTS.join(' or ')}`);
  }
  // Only the caller knows that writes have stopped, so the offline window is
  // carried from the caller and never defaulted here.
  if (options.window !== undefined
    && (typeof options.window !== 'string' || options.window === '')) {
    refuse('invalid_argument', `${label} takes window as a non-empty string`);
  }
  return options;
}

/**
 * How each side of a finished operation is read. A backup carries a manifest,
 * so it has to match it; a live or restored store carries none.
 */
const SIDES = {
  backup: { source: inspectStore, target: inspectBackup },
  restore: { source: inspectBackup, target: inspectStore }
};

/** A copy may be there, but nothing proves that its source was whole. */
const UNVERIFIED_COPY = Object.freeze({
  state: 'confirmation-needed', verified: false, reason: 'copy_unverified'
});

/**
 * An answer that stands, with what it says about the original store. The state
 * is about the bytes of the two sides. A restore takes no pinned state, so it
 * never says that the store its backup came from was whole.
 */
const standing = (answer, pin) =>
  Object.freeze({ ...answer, completeness: completenessOf(pin) });

/**
 * Observe one directory through the existing recovery module only.
 *
 * Returns the facts the kernel reasons about, with one digest per copied slot,
 * or `undefined` when the directory cannot be read as what it should be, or
 * does not hold what was pinned — which is a fact in itself, never an empty
 * observation.
 */
function observe(directory, inspect, pin) {
  try {
    const facts = inspect(directory);
    if (pin && !holdsPin(facts, pin)) return undefined;
    const { checkpoint, slots, bytes, digests } = facts;
    return { checkpoint, slots, bytes, digests };
  } catch {
    return undefined;
  }
}

/** Did the existing module refuse because the destination holds something? */
const occupied = (error) => /is not empty, refusing to overwrite/.test(String(error?.message));

/** Did it refuse because the caller stated no offline window? */
const windowAbsent = (error) => /^backup\/offline_window_absent:/.test(String(error?.message));

/**
 * Did it refuse the source itself: short of the state the window pinned, or
 * without a readable manifest that describes it? A staged manifest that "differs from
 * source" is a failed write at the destination, and is not matched here.
 */
const sourceRefused = (error) =>
  /^(?:backup\/source_incomplete:|Backup manifest (?:cannot|has|slot|byte|digests|failed) )/
    .test(String(error?.message));

/** Ask the kernel. Facts in, one state out; nothing else crosses this line. */
/**
 * The four adverse facts, all four of them, every time.
 *
 * The kernel used to read a missing one as "it did not
 * happen", and this adapter sent only the one that was true — so the agreement
 * between the two was a convention, and any call site that forgot one would
 * have been answered as though that fact had been checked and found benign.
 * The kernel now refuses an unobserved fact by name, and this function is the
 * other half: a caller states what it knows and the rest are stated **false**
 * explicitly, so nothing crosses unstated.
 */
const adverse = (stated = {}) => ({
  stoppedBeforePublish: stated.stoppedBeforePublish === true,
  stoppedAfterPublish: stated.stoppedAfterPublish === true,
  destinationUnusable: stated.destinationUnusable === true,
  destinationOccupied: stated.destinationOccupied === true
});

/** Every key the kernel treats as an adverse fact. */
const ADVERSE_KEYS = [
  'stoppedBeforePublish', 'stoppedAfterPublish', 'destinationUnusable', 'destinationOccupied'
];

async function ask(payload, { artifact, signal, limits }) {
  // Structure, not convention: a payload that fails to state one of the four
  // never leaves this adapter. This is a programming error in a call site, not
  // a condition a caller can provoke, so it is asserted rather than refused.
  for (const key of ADVERSE_KEYS) {
    if (typeof payload[key] !== 'boolean') {
      throw new Error(`backup adapter: ${key} must be stated as a boolean`);
    }
  }
  const batch = await requestBatch({
    artifact,
    // The child is given a neutral working directory and never the store's:
    // it decides from the facts in this payload and reads nothing.
    cwd: os.tmpdir(),
    requests: [{ version: 1, id: REQUEST_ID, op: 'backup-state', payload }],
    signal,
    limits
  });
  const settlement = batch.settlements?.[0];
  if (settlement?.status === 'error') {
    refuse('verification_failed', 'the engine refused the facts',
      { category: settlement.error });
  }
  if (settlement?.status !== 'ok') {
    refuse('verification_unknown', 'the engine did not settle the decision',
      { reason: 'no_terminal' });
  }
  let answer;
  try {
    answer = JSON.parse(settlement.resultText);
  } catch {
    refuse('engine_mismatch', 'the engine result is not a JSON value');
  }
  if (answer === null || typeof answer !== 'object' || typeof answer.state !== 'string') {
    refuse('engine_mismatch', 'the engine did not answer with a state');
  }
  return Object.freeze({
    state: answer.state,
    verified: answer.verified === true,
    ...(answer.reason ? { reason: answer.reason } : {}),
    ...(answer.digest ? { digest: answer.digest } : {})
  });
}

/**
 * Run one request through the existing module and turn whatever happened into
 * a state.
 *
 * **Two requests, and the caller says which.** `intent: 'fresh'` means "copy
 * this now": the destination must be fresh, anything there at all is refused,
 * and nothing is compared or read for comparison to establish that — a request
 * that copied nothing never comes back `completed`. `intent:
 * 'recovery-confirmation'` means "an earlier operation was interrupted and
 * never recorded its answer": it calls the existing module **not at all**,
 * compares the source with the target, and answers `completed` only because
 * the two are equal *now*. Neither copies twice, overwrites, resumes or
 * activates.
 *
 * A fresh request also needs the offline `window` its caller holds. A backup,
 * fresh or confirmed, is `verified` or `completed` only against the
 * `sourceState` that window pinned. Both are used as stated and never made up
 * here: a pinned state read from the source at this point would prove nothing.
 *
 * The stop is read twice: before the module is called, so a cancelled request
 * publishes nothing; and again after it returns, because the copy is
 * synchronous and an abort that lands during it would otherwise be
 * indistinguishable from a normal finish.
 */
async function operate(run, kind, options, label) {
  const { source, destination, artifact, signal, limits, intent, window } =
    checkArguments(options, label);
  const sourceState = pinnedState(options, kind, label);
  const engine = { artifact, signal, limits };
  // A decision call copies nothing, so an already-aborted signal is not
  // forwarded to it: a caller that stopped is owed an answer, not a thrown
  // abort from the engine transport.
  const quiet = { ...engine, signal: undefined };
  const operation = kind;

  if (intent === 'recovery-confirmation') {
    // Compare, and nothing else. Only the module's read-only functions are
    // called on this path, so no byte can move however this answer turns out.
    // A source that is not the pinned one cannot confirm a copy of it. It
    // crosses as no source at all, as it does for a fresh backup.
    const held = observe(source, SIDES[kind].source, sourceState);
    // A directory always equals itself, so it is no target of its own.
    const target = path.resolve(source) === path.resolve(destination)
      ? undefined : observe(destination, SIDES[kind].target);
    const answer = await ask(
      {
        operation,
        intent,
        source: held ?? null,
        ...adverse({ destinationOccupied: target === undefined && fs.existsSync(destination) }),
        target: target ?? null
      },
      quiet
    );
    // Two equal sides do not show that the source was whole: a store that lost
    // its last change and a copy taken afterwards agree as well.
    if (!answer.verified) return answer;
    return kind === 'backup' && !sourceState ? UNVERIFIED_COPY : standing(answer, sourceState);
  }

  const observed = observe(source, inspectStore) ?? null;

  if (signal?.aborted) {
    return ask(
      { operation, intent, ...adverse({ stoppedBeforePublish: true }), source: observed },
      quiet
    );
  }
  if (!observed) {
    return ask({ operation, intent, ...adverse(), source: null }, engine);
  }

  // The judgement comes **first**. This call used to be made after
  // `run` had already copied the store, so a judgement that could not be
  // reached at all — an engine that fails its own digest check, a transport
  // that never settles — left a full copy and a visible directory name at the
  // destination with no answer attached to it, and the caller saw only a
  // thrown refusal. On the fresh path the decision reads nothing the copy
  // produces (the kernel's fresh branch asks only whether the destination is
  // clear and whether the caller stopped), so asking before publishing costs
  // the answer nothing and costs a failed judgement everything it published.
  const admitted = await ask({ operation, intent, ...adverse(), source: observed }, quiet);
  if (!admitted.verified) return admitted;

  try {
    const result = run(source, destination, { window, sourceState });
    // The copy is synchronous, so a stop can only be observed after it
    // returns. The stop is therefore re-read here: an abort that landed during
    // the copy must not be answered as a normal finish, and the decision call
    // below never carries the signal (it copies nothing and must not be
    // aborted mid-decision).
    if (signal?.aborted) {
      // Something was published and then the caller stopped, with no answer
      // recorded. Decide by verifying what is now at the destination — never
      // `cancelled`, and never a finish by assumption.
      const target = observe(destination, SIDES[kind].target);
      return ask(
        {
          operation,
          intent: 'recovery-confirmation',
          ...adverse({ stoppedAfterPublish: true }),
          source: observed,
          target: target ?? null
        },
        quiet
      );
    }
    // The module can publish a copy and say it could not verify it. The
    // admission above only found the destination clear, so it must not stand in
    // for that answer. The kernel has no fact for this case: asked to compare,
    // it would find two equal sides and answer `completed`.
    if (result.verified !== true) return UNVERIFIED_COPY;
    // The kernel decided the state from the facts; the digest a caller gets is
    // the one the existing module actually verified over the copied slots.
    return standing({ ...admitted, digest: result.digest }, sourceState);
  } catch (error) {
    // Nobody stated a window, so the module copied nothing. The window is the
    // caller's to supply, and neither directory is at fault.
    if (windowAbsent(error)) {
      return Object.freeze({
        state: 'refused', verified: false, reason: 'offline_window_absent'
      });
    }
    if (sourceRefused(error)) {
      // A source that could not be verified crosses as no source at all, which
      // the kernel refuses by name.
      return ask({ operation, intent, ...adverse(), source: null }, quiet);
    }
    if (occupied(error)) {
      // A fresh request against a destination that holds something: refused
      // on that fact alone, with nothing observed and nothing compared.
      return ask(
        { operation, intent, ...adverse({ destinationOccupied: true }), source: observed },
        engine
      );
    }
    // The module failed for its own reason. The source observed
    // cleanly a moment ago, so this is the destination side — it could not be
    // created or written — and it is not the source's fault. The message
    // carries absolute paths and is read for the decision, never forwarded.
    return ask(
      { operation, intent, ...adverse({ destinationUnusable: true }), source: observed },
      engine
    );
  }
}

/** Back one store up, and say what state the operation ended in. */
export const backupStore = (options) =>
  operate(moduleBackup, 'backup', options, 'backupStore');

/** Restore one backup, and say what state the operation ended in. */
export const restoreStore = (options) =>
  operate(moduleRestore, 'restore', options, 'restoreStore');
