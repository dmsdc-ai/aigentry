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
//     about a preserved copy through `modules/recovery/backup.mjs`
//     (`backup` / `restore`). This file opens nothing itself;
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
import { openStore } from '../../modules/tasks/store.mjs';
import { backup } from '../../modules/recovery/backup.mjs';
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
 * source currently implies are now both reported, produced by two separate
 * runs of the module's own manifest derivation, and the *kernel* compares
 * them. `recheck` is a throwaway second copy, taken only to obtain that second
 * digest; it is never offered to anyone as a backup.
 *
 * The module states `verified: true` whenever it does not throw, so that flag
 * alone is not evidence; it is passed through as the verdict it is, and a
 * throw becomes `absent()` — a copy that is not there — never a verdict this
 * adapter made up.
 */
export async function preserveCurrentState(source, destination, artifact,
  recheck = `${destination}-recheck`) {
  // Wave20 g7d (b). This used to call the recovery module directly and write
  // `verdict: 'verified'` whenever the module's own `verified` flag was true —
  // a flag that is true whenever it does not throw. A label this adapter
  // composes is not a verdict: the backup **kernel** has a closed set of
  // states, and its answer is what must be carried. So the copy is made
  // through the backup engine route, which runs that same module and then has
  // the kernel judge what was published, and its `state` crosses verbatim.
  const { state, verified, digest } =
    await backupStore({ source, destination, intent: 'fresh', artifact });
  if (verified !== true || typeof digest !== 'string' || digest.length === 0) {
    return { preserved: absent(), storeDigest: unobserved(), digest: null, dest: null };
  }
  let implied;
  try {
    // The other half, from the other side: a second, independent derivation of
    // the manifest the *current store* implies. It is deliberately not read
    // out of the copy, and it is not written into the preserved fact.
    implied = backup(source, recheck).digest;
  } catch {
    // What failed is deliberately not relayed: the store's own sentences carry
    // paths. The caller learns only that this half was not obtained.
    return { preserved: present({ verdict: state, digest, slots: slotsOf(source) }),
      storeDigest: unobserved(), digest, dest: destination };
  }
  return {
    preserved: present({ verdict: state, digest, slots: slotsOf(source) }),
    storeDigest: present(implied),
    digest,
    dest: destination,
  };
}

/** How many slots the current store holds, read through the unchanged store. */
function slotsOf(source) {
  return openStore(source, { openMode: 'existing' }).snapshot().slots;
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
 * has no verdicts of its own to give.
 */
export async function verifyPreservedCopy(copy, into, source, artifact,
  recheck = `${into}-recheck`) {
  // Wave20 g7d (b), as above: the restore goes through the engine route and
  // the kernel's own state is carried, never a label composed here.
  const { state, verified, digest } =
    await restoreStore({ source: copy, destination: into, intent: 'fresh', artifact });
  if (verified !== true || typeof digest !== 'string' || digest.length === 0) {
    return { preserved: absent(), storeDigest: unobserved() };
  }
  let implied;
  try {
    implied = backup(source, recheck).digest;
  } catch {
    return { preserved: present({ verdict: state, digest, slots: slotsOf(source) }),
      storeDigest: unobserved() };
  }
  return {
    preserved: present({ verdict: state, digest, slots: slotsOf(source) }),
    storeDigest: present(implied),
  };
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
