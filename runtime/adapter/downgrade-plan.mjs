// adapter/downgrade-plan.mjs — gather the facts a downgrade decision needs
// from the unchanged store and backup modules, and have the locally built
// offline engine decide, before anything is written, whether a downgrade that
// keeps the later records is possible at all.
//
// Task 1384, G07, first half. A private upper consumer like
// `adapter/records.mjs` and `adapter/sync-state.mjs`: not exported from any
// package manifest, not a CLI, and it changes nothing about the existing
// CLI / MCP / SDK / HTTP surfaces.
//
// Division of labour, strictly:
//   * every fact about the current store is read through
//     `modules/tasks/store.mjs` (`openStore(...).snapshot()`), and every fact
//     about a preserved copy, or the digest the store implies, through
//     `modules/recovery/backup.mjs` (`inspectBackup` / `inspectStore`). This
//     file opens nothing itself;
//   * every decision goes to the engine's `downgrade-decide` op, which is pure;
//   * **nothing here converts, switches, deletes, renumbers or merges
//     anything.** There is no code path that writes to the current store. The
//     spec leaves the active-switch device undecided and forbids running it
//     without an atomic switch and a resume contract, so it is not built.
//
// What is deliberately not claimed: the capability data of real older readers
// does not exist in the inputs, so a capability list is something a caller
// states and this file passes through unchanged — it is never derived from a
// version number, and never defaulted.

import os from 'node:os';
import path from 'node:path';
import { openStore } from '../../modules/tasks/store.mjs';
import {
  completenessOf, holdsPin, inspectBackup, inspectStore, readPin
} from '../../modules/recovery/backup.mjs';
// Wave20 g7d (b): the backup kernel's own answers, rather than a label this
// adapter composes from the module's boolean.
import { backupStore, restoreStore } from './backup.mjs';
import { requestBatch } from './client.mjs';

/** Thrown for every refusal this adapter raises itself. Carries no path. */
export class DowngradeError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'DowngradeError';
    this.code = code;
  }
}

function refuse(code, detail) {
  throw new DowngradeError(code, detail);
}

const plain = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The three states, as the kernel reads them off the wire. */
export const present = (value) => ({ observed: true, value });
export const absent = () => ({ observed: true, value: null });
export const unobserved = () => ({ observed: false });

/**
 * The offline window, as the caller holding it states it. Writes, compaction
 * and reclamation are stopped by an agreement this file is not party to, so a
 * missing window is refused by name before anything is copied, and is never
 * filled in here.
 */
function requireWindow(window, label) {
  if (typeof window !== 'string' || window.length === 0) {
    refuse('offline_window_absent', `${label} needs the offline window its caller holds`);
  }
}

/**
 * The state the window pinned, with its digest. A way back rests on the copy
 * being the whole original. Neither the copy nor its manifest can show that,
 * and counts alone do not tell two stores of one size apart, so a statement
 * without the digest is refused like a missing one.
 */
function requirePin(sourceState, label) {
  if (sourceState === undefined) {
    refuse('source_state_absent', `${label} needs the state its window pinned`);
  }
  const pin = readPin(sourceState);
  if (pin === null) {
    refuse('invalid_argument', `${label} takes sourceState as { slots, bytes, digest }`);
  }
  if (pin.digest === undefined) {
    refuse('source_state_absent', `${label} needs the digest its window pinned, not only counts`);
  }
  return pin;
}

function settle(batch) {
  const { settlements, truncated, exit } = batch;
  const settlement = settlements?.[0];
  if (settlement?.status === 'error') refuse('engine_refused', settlement.error);
  if (settlement?.status !== 'ok') refuse('engine_unsettled', 'no terminal');
  const unfinished = exit.code === null && exit.signal === null
    ? 'stdio_unsettled'
    : truncated ? 'truncated_output'
      : (exit.code !== 0 || exit.signal !== null) ? 'dirty_exit' : null;
  if (unfinished !== null) refuse('engine_unsettled', unfinished);
  let value;
  try {
    value = JSON.parse(settlement.resultText);
  } catch {
    refuse('engine_refused', 'unreadable result');
  }
  if (!plain(value)) refuse('engine_refused', 'result is not an object');
  return value;
}

/** One `downgrade-decide` request, one child, no retry. */
async function ask({ artifact, payload, signal, limits }) {
  signal?.throwIfAborted();
  let batch;
  try {
    batch = await requestBatch({
      artifact,
      // Never the store directory: the child has no business having the state
      // it decides about as its working directory.
      cwd: os.tmpdir(),
      requests: [{ version: 1, id: 'downgrade-decide', op: 'downgrade-decide', payload }],
      signal,
      limits,
    });
  } catch (error) {
    if (error instanceof DowngradeError) throw error;
    if (error?.name === 'AbortError') throw error;
    refuse('engine_unavailable', typeof error?.code === 'string' ? error.code : 'unknown');
  }
  signal?.throwIfAborted();
  return settle(batch);
}

/**
 * Read the current store's format facts through the existing module, and
 * nothing more. Opens the store read-only — `openMode: 'existing'` — so a
 * directory that is not a store is reported rather than created.
 *
 * `checkpointThrough` is the slot the checkpoint covers through, and it is
 * `absent` only because the snapshot *said* there is no checkpoint. A caller
 * that never reads the format at all sends `unobserved()` instead, and the
 * kernel refuses to decide — which is the whole of G07-B's protection.
 */
export function readFormat(directory) {
  const handle = openStore(directory, { openMode: 'existing' });
  const state = handle.snapshot();
  const records = [...state.records, ...state.conflicts];
  return {
    layout: present(state.schemaVersion),
    checkpointThrough: state.checkpoint === null ? absent() : present(state.checkpoint),
    slots: present(state.slots),
    // Neither shape is produced by this store version. They are read, not
    // assumed away: a body carrying either is reported as present, so the
    // kernel can ask the target about it.
    deltaPresent: present(records.some((record) => plain(record.body) && 'delta' in record.body)),
    unknownFieldsPresent: present(
      records.some((record) => plain(record.body) && Object.keys(record.body).some(
        (key) => key.startsWith('x-') || key === 'unknown',
      )),
    ),
  };
}

/**
 * Take a preserved copy of the whole current state through the existing backup
 * module, and report what that module says about it — never more.
 *
 * Wave16 Fix 1. This used to send `matches: true` unconditionally, so the
 * kernel's "verified **and** still matching" rule had only one half to check
 * and the other half was a constant. The copy's digest and the digest the
 * source currently implies are now both reported, each read from its own
 * directory by the module's own manifest derivation, and the *kernel* compares
 * them. The fourth argument used to name a second copy taken for that digest;
 * it keeps its place for existing calls, and nothing is written there.
 *
 * The module states `verified: true` whenever it does not throw, so that flag
 * alone is not evidence; it is passed through as the verdict it is, and a
 * throw becomes `absent()` — a copy that is not there — never a verdict this
 * adapter made up.
 *
 * The caller states the offline `window` it holds, and as `sourceState` the
 * `{ slots, bytes, digest }` that `inspectStore()` read from the store when that
 * window stopped the writers. A state read later, or from the copy, proves
 * nothing, and this file cannot tell.
 */
export async function preserveCurrentState(source, destination, artifact,
  _recheck, { window, sourceState } = {}) {
  requireWindow(window, 'preserveCurrentState');
  // Without a pinned state the module publishes a copy it cannot verify. This
  // function could only report that as no copy at all, so none is made.
  const pin = requirePin(sourceState, 'preserveCurrentState');
  // Wave20 g7d (b). This used to call the recovery module directly and write
  // `verdict: 'verified'` whenever the module's own `verified` flag was true —
  // a flag that is true whenever it does not throw. A label this adapter
  // composes is not a verdict: the backup **kernel** has a closed set of
  // states, and its answer is what must be carried. So the copy is made
  // through the backup engine route, which runs that same module and then has
  // the kernel judge what was published, and its `state` crosses verbatim.
  const { state, verified, digest } = await backupStore(
    { source, destination, intent: 'fresh', artifact, window, sourceState: pin });
  const facts = verified === true ? bothHalves(destination, source, state, digest, pin) : NO_COPY();
  return facts.preserved.value === null
    ? { ...facts, digest: null, dest: null }
    : { ...facts, digest, dest: destination };
}

const NO_COPY = () => ({ preserved: absent(), storeDigest: unobserved() });

/**
 * The facts of one directory, or `undefined`. What failed is deliberately not
 * relayed: the module's own sentences carry paths. The caller learns only that
 * this half was not obtained.
 */
function read(inspect, directory) {
  try {
    return inspect(directory);
  } catch {
    return undefined;
  }
}

/** The copy, if it matches its manifest and holds what was pinned. */
function pinnedCopy(copy, pin) {
  const held = read(inspectBackup, copy);
  return held !== undefined && holdsPin(held, pin) ? held : undefined;
}

/**
 * The two halves the kernel compares, each from its own side. The digest and
 * the slot count of the copy are read from the copy, after its manifest and the
 * pinned state have been checked; the store's digest is read from the *current
 * store* and is not written into the preserved fact. A copy that is not the one
 * the engine answered for is reported as not there. `completeness` is for the
 * caller: it stays outside the facts, which have a fixed form.
 */
function bothHalves(copy, source, verdict, digest, pin) {
  const held = pinnedCopy(copy, pin);
  if (held === undefined || held.digest !== digest) return NO_COPY();
  const store = read(inspectStore, source);
  return {
    preserved: present({ verdict, digest, slots: held.slots }),
    storeDigest: store === undefined ? unobserved() : present(store.digest),
    completeness: completenessOf(pin),
  };
}

/**
 * Check an existing preserved copy again, by having the backup module re-derive
 * its manifest and compare — which is exactly what `restore()` does before it
 * writes anything. The restored directory is a *third* place; neither the
 * current store nor the copy is touched.
 *
 * Wave16 Fix 1. `verdict: 'verified'` used to be written here whenever
 * `restore()` did not throw, and `matches` was a slot count. Restoring a copy
 * proves the copy is internally whole; it says nothing about whether it still
 * matches the store. `source` is that store, and the digest it currently
 * implies is reported beside the copy's for the kernel to compare. A throw
 * reports the copy as absent rather than as a verdict of refusal: this adapter
 * has no verdicts of its own to give. The store itself is never a copy of
 * itself, whatever it is called.
 *
 * The caller states the offline `window` it holds, and the `sourceState` that
 * was pinned when the copy was made. That state is compared with the *copy*: a
 * copy of a store that had already lost a change is whole in itself and agrees
 * with that store, so nothing else would show the loss. A copy that does not
 * hold it is reported as not there, and nothing is restored. The store is not
 * held to it: one that has moved on must still give its digest, so that the
 * kernel sees the two disagree.
 */
export async function verifyPreservedCopy(copy, into, source, artifact,
  _recheck, { window, sourceState } = {}) {
  requireWindow(window, 'verifyPreservedCopy');
  const pin = requirePin(sourceState, 'verifyPreservedCopy');
  if (path.resolve(copy) === path.resolve(source)) return NO_COPY();
  if (pinnedCopy(copy, pin) === undefined) return NO_COPY();
  // Wave20 g7d (b), as above: the restore goes through the engine route and
  // the kernel's own state is carried, never a label composed here.
  const { state, verified, digest } =
    await restoreStore({ source: copy, destination: into, intent: 'fresh', artifact, window });
  return verified === true ? bothHalves(copy, source, state, digest, pin) : NO_COPY();
}

/**
 * Ask the engine what may happen next.
 *
 * Every fact is passed through as the caller observed it. A fact the caller
 * did not look up must be sent as `unobserved()`, and this function will not
 * invent one: `observe` holds only what was actually read, and anything absent
 * from it crosses as "nobody looked" rather than as a convenient default.
 */
export async function planDowngrade({
  artifact,
  format,
  target,
  referencePoint,
  preserved,
  storeDigest,
  writersStopped,
  explicitChoice,
  cancelled,
  signal,
  limits,
}) {
  const facts = {
    format: {
      layout: format?.layout ?? unobserved(),
      checkpointThrough: format?.checkpointThrough ?? unobserved(),
      slots: format?.slots ?? unobserved(),
      deltaPresent: format?.deltaPresent ?? unobserved(),
      unknownFieldsPresent: format?.unknownFieldsPresent ?? unobserved(),
    },
    target: target ?? unobserved(),
    referencePoint: referencePoint ?? unobserved(),
    preserved: preserved ?? unobserved(),
    // Wave20 g7d: the other half of the preserved-copy comparison, and a fact
    // of its own. Not supplied is "nobody looked", never a match.
    storeDigest: storeDigest ?? unobserved(),
    writersStopped: writersStopped ?? unobserved(),
    explicitChoice: explicitChoice ?? unobserved(),
    cancelled: cancelled ?? unobserved(),
  };
  const answer = await ask({ artifact, payload: { facts }, signal, limits });
  // A plan is permission to take the steps it lists, and nothing in this file
  // takes them. In particular `switchesActiveStore` is always false and there
  // is no code here that could make it otherwise.
  return Object.freeze({ ...answer, applied: false });
}
