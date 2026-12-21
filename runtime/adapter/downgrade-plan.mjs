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
import { backup, restore } from '../../modules/recovery/backup.mjs';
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
 * `backup()` returns `verified: true` only after it has re-read the published
 * copy and compared every slot digest against the source; this function does
 * not add a verdict of its own, and does not claim one when the module throws.
 * A throw becomes `absent()` — a copy that is not there — and never a verified
 * one.
 */
export function preserveCurrentState(source, destination) {
  try {
    const result = backup(source, destination);
    return {
      preserved: present({
        verdict: result.verified ? 'verified' : 'refused',
        matches: true,
        slots: result.slots,
      }),
      digest: result.digest,
      dest: result.dest,
    };
  } catch {
    // What failed is deliberately not relayed: the store's own sentences carry
    // paths. The caller learns only that there is no preserved copy.
    return { preserved: absent(), digest: null, dest: null };
  }
}

/**
 * Check an existing preserved copy again, by having the backup module re-derive
 * its manifest and compare — which is exactly what `restore()` does before it
 * writes anything. The restored directory is a *third* place; neither the
 * current store nor the copy is touched.
 */
export function verifyPreservedCopy(copy, into, expectedSlots) {
  try {
    const result = restore(copy, into);
    return present({
      verdict: 'verified',
      matches: expectedSlots === undefined || result.slots === expectedSlots,
      slots: result.slots,
    });
  } catch {
    return present({ verdict: 'refused', matches: false, slots: 0 });
  }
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
