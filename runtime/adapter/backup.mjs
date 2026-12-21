// adapter/backup.mjs — the operation-state seam in front of G02 backup and
// G03 restore.
//
// This file performs **no filesystem work of its own**: every byte that moves
// moves through the existing `modules/recovery/backup.mjs`, and every fact it
// learns about a directory it learns through the existing
// `modules/tasks/store.mjs`. It copies nothing, publishes nothing, removes
// nothing, overwrites nothing and activates nothing.
//
// What it adds is the answer. The existing functions either return a frozen
// success or throw a string; neither can say "stopped before anything was
// published" or "something is on the disk and nobody recorded whether it
// finished". So this route turns the operation into a typed state —
// `verified`, `refused`, `cancelled`, `completed`, `confirmation-needed` —
// decided by the offline Rust kernel from facts gathered here.
//
// No private path leaves this module. The existing functions put absolute
// paths in both their results and their error messages; those are read here
// and never forwarded. A caller gets a state, a reason category and a digest.
//
// Nothing here resumes, retries, overwrites or activates on its own. A
// `confirmation-needed` answer is a question for a person, not a plan.

import { backup as moduleBackup, restore as moduleRestore }
  from '../../modules/recovery/backup.mjs';
import fs from 'node:fs';
import os from 'node:os';
import { openStore } from '../../modules/tasks/store.mjs';
import { requestBatch } from './client.mjs';

const OPTION_KEYS = ['artifact', 'destination', 'intent', 'limits', 'signal', 'source'];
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
  return options;
}

/**
 * Observe one directory as a store, through the existing store module only.
 *
 * Returns the facts the kernel reasons about, or `undefined` when the
 * directory is not a readable store — which is a fact in itself, never an
 * empty observation.
 */
function observe(directory) {
  try {
    const snapshot = openStore(directory, { openMode: 'existing' }).snapshot();
    return {
      checkpoint: snapshot.checkpoint ?? null,
      slots: snapshot.slots,
      bytes: snapshot.bytes,
      digests: snapshot.records.map((record) => record.digest)
    };
  } catch {
    return undefined;
  }
}

/** Did the existing module refuse because the destination holds something? */
const occupied = (error) => /is not empty, refusing to overwrite/.test(String(error?.message));

/** Ask the kernel. Facts in, one state out; nothing else crosses this line. */
/**
 * The four adverse facts, all four of them, every time.
 *
 * Sweep1 `backup.rs:434`: the kernel used to read a missing one as "it did not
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
 * The stop is read twice: before the module is called, so a cancelled request
 * publishes nothing; and again after it returns, because the copy is
 * synchronous and an abort that lands during it would otherwise be
 * indistinguishable from a normal finish.
 */
async function operate(run, kind, options, label) {
  const { source, destination, artifact, signal, limits, intent } =
    checkArguments(options, label);
  const engine = { artifact, signal, limits };
  // A decision call copies nothing, so an already-aborted signal is not
  // forwarded to it: a caller that stopped is owed an answer, not a thrown
  // abort from the engine transport.
  const quiet = { ...engine, signal: undefined };
  const operation = kind;

  const observed = observe(source) ?? null;

  if (intent === 'recovery-confirmation') {
    // Compare, and nothing else. The module is never called on this path, so
    // no byte can move however this answer turns out.
    const target = observe(destination);
    return ask(
      {
        operation,
        intent,
        source: observed,
        ...adverse({ destinationOccupied: target === undefined && fs.existsSync(destination) }),
        target: target ?? null
      },
      quiet
    );
  }

  if (signal?.aborted) {
    return ask(
      { operation, intent, ...adverse({ stoppedBeforePublish: true }), source: observed },
      quiet
    );
  }
  if (!observed) {
    return ask({ operation, intent, ...adverse(), source: null }, engine);
  }

  // bk1. The judgement comes **first**. This call used to be made after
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
    const result = run(source, destination);
    // Fix 2. The copy is synchronous, so a stop can only be observed after it
    // returns. The stop is therefore re-read here: an abort that landed during
    // the copy must not be answered as a normal finish, and the decision call
    // below never carries the signal (it copies nothing and must not be
    // aborted mid-decision).
    if (signal?.aborted) {
      // Something was published and then the caller stopped, with no answer
      // recorded. Decide by verifying what is now at the destination — never
      // `cancelled`, and never a finish by assumption.
      const target = observe(destination);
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
    // The kernel decided the state from the facts; the digest a caller gets is
    // the one the existing module actually verified over the copied slots.
    return Object.freeze({ ...admitted, digest: result.digest });
  } catch (error) {
    if (occupied(error)) {
      // A fresh request against a destination that holds something: refused
      // on that fact alone, with nothing observed and nothing compared.
      return ask(
        { operation, intent, ...adverse({ destinationOccupied: true }), source: observed },
        engine
      );
    }
    // Fix 1: the module failed for its own reason. The source observed
    // cleanly a moment ago, so this is the destination side — it could not be
    // created or written — and it is not the source's fault. The message
    // carries absolute paths and is read for the decision, never forwarded.
    return ask(
      { operation, intent, ...adverse({ destinationUnusable: true }), source: observed },
      engine
    );
  }
}

/** G02: back one store up, and say what state the operation ended in. */
export const backupStore = (options) =>
  operate(moduleBackup, 'backup', options, 'backupStore');

/** G03: restore one backup, and say what state the operation ended in. */
export const restoreStore = (options) =>
  operate(moduleRestore, 'restore', options, 'restoreStore');
