// U25 — writing the screen-observation record (amendment 13, re-cut under
// KernelReview2 U25-1/U25-2).
//
// **There is no op and no route arm for this.** The write lives here, in the
// adapter process, and is reachable from nowhere else: not from the engine's
// `route()`, not from the generic CLI route, and not over the JSON Lines wire.
// `runtime/tests/u25_unreachable.rs` and `tests/observation-record.test.mjs`
// pin that, because the reviewer's blocker was exactly this — an op that
// writes lets any caller naming (task, attempt, kind, slot, binding_digest)
// manufacture a "shown" observation for a binding it never read, after which a
// restart settles the row "delivered, do not resend" and suppresses a real
// resend.
//
// **13.6 is an assumption this unit cannot verify, stated here as the ruling
// requires.** The engine cannot establish that a write came from the adapter
// process that performed the read. Nothing here proves it either. Who may
// write is bounded by **who can load this module and write the store
// directory, and nothing more** — that is the whole of the guarantee, and it
// is a boundary, not a check. The engine never trusts a caller's word for an
// observation (13.5): it reads the record from the store itself.
//
// What this module may write is one thing only: *the marker fixed in phase 1
// was shown* (13.1). There is no negative call, no outcome argument and no
// parameter for screen text (13.3) — the format has no field for one.
//
// The format is not this module's: `runtime/fixtures/observation-record-vectors.json`
// owns it, and both this side and the Rust reader read that file in their
// cases, so the two cannot drift apart without a case failing.

import { constants, open, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** The one format, from the one file that owns it. */
const VECTORS = JSON.parse(
  await readFile(new URL('../fixtures/observation-record-vectors.json', import.meta.url), 'utf8')
);

export const HEADER = VECTORS.header;
export const OBSERVED_SUFFIX = VECTORS.observed_suffix;
export const CONFLICT_SUFFIX = VECTORS.conflict_suffix;
const SEPARATOR = VECTORS.separator;
const DIGEST_HEX_LEN = VECTORS.digest_hex_len;

/** A refusal, named rather than thrown as a message. */
export class ObservationRefusal extends Error {
  constructor(code) {
    super(code);
    this.name = 'ObservationRefusal';
    this.code = code;
  }
}

/** The record's body: the header, the digest in hex, one newline. Nothing else. */
export function body(bindingDigest) {
  return `${HEADER}${bindingDigest}\n`;
}

/** The row's own stem, so the record lands beside the row it belongs to. */
function stem(task, attempt, kind, slot) {
  return [task, attempt, kind, slot].join(SEPARATOR);
}

export function observedPath(root, task, attempt, kind, slot) {
  return join(root, `${stem(task, attempt, kind, slot)}${OBSERVED_SUFFIX}`);
}

export function conflictPath(root, task, attempt, kind, slot) {
  return join(root, `${stem(task, attempt, kind, slot)}${CONFLICT_SUFFIX}`);
}

/** 64 lowercase hex characters, or it is not a binding digest. Nothing is padded. */
function checkDigest(bindingDigest) {
  if (typeof bindingDigest !== 'string'
    || bindingDigest.length !== DIGEST_HEX_LEN
    || !/^[0-9a-f]+$/.test(bindingDigest)) {
    throw new ObservationRefusal('observation/invalid_binding_digest');
  }
}

/**
 * Create one file exclusively and put it on the disk: `wx` so the kernel
 * decides who wins the name once, then `fsync` the file and its parent — the
 * store's own technique. Resolves `true` if we created it, `false` if the name
 * was already taken.
 */
async function createExclusive(path, text) {
  let handle;
  try {
    handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
  // Without the parent's fsync the file's own proves nothing: the directory
  // entry pointing at it may still be only in memory.
  const dir = await open(dirname(path), constants.O_RDONLY);
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
  return true;
}

/**
 * Record the one recordable fact: **the marker fixed in phase 1 was shown**
 * for this row, under `bindingDigest`.
 *
 * Call this from the adapter process that performed the read, before the
 * phase-2 settle (13.6 — an assumption, see the module note). If the marker
 * was *not* shown, or could not be observed, call nothing: there is no
 * negative form of this function, so no record can cause a resend (13.1).
 *
 * Write-once per (task, attempt, kind, slot), enforced by `O_EXCL` rather than
 * by a check (13.2). **Ordinary use does not reach the conflict branches
 * below**: the engine refuses, at read time, any record whose digest is not
 * the row's own binding, and a binding is itself write-once (nothing in
 * `attempt_store.rs` removes one), so two different facts for one live row do
 * not arise through this API. A conflict is reachable only from a record this
 * API did not write — a stale or partially restored store under a reused row
 * name, which is what the cases construct by placing the file directly. It
 * would become reachable if a binding could be removed or rebound.
 *
 * - the name was free → `{ recorded: 'created' }`;
 * - the same digest is already there → `{ recorded: 'already' }`, idempotent,
 *   still one file;
 * - a *different* digest is there → the incumbent is left untouched, this
 *   fact is preserved beside it, and the call throws
 *   `observation/observation_conflict`. **A conflict settles nothing**: the
 *   row stays exactly as the journal has it, and the engine's read answers
 *   `conflict` rather than a digest (U25-3).
 * - a *third*, different digest, with both names already taken → there is
 *   nowhere left to preserve it, so it is **refused by its own name**,
 *   `observation/conflict_not_preserved`, and never dropped behind the
 *   refusal the second one gets (KernelReview4 U25-4). Exactly two facts per
 *   row can be preserved; that is the stated limit, not an accident, and a
 *   caller that sees this name knows its fact is not on the disk.
 *
 * It settles nothing itself, opens no gate and grants no authority (13.4).
 * `root` must be the journal root the engine will read; this creates no
 * directory and modifies nothing else in it.
 */
export async function recordShown({ root, task, attempt, kind, slot, bindingDigest }) {
  checkDigest(bindingDigest);
  const path = observedPath(root, task, attempt, kind, slot);
  const text = body(bindingDigest);

  if (await createExclusive(path, text)) return { recorded: 'created', path };

  const existing = await readFile(path, 'utf8');
  if (existing === text) return { recorded: 'already', path };

  // Two different facts for one row. Preserve the loser beside the winner and
  // refuse; nothing here ever opens the incumbent to write.
  const conflict = conflictPath(root, task, attempt, kind, slot);
  if (await createExclusive(conflict, text)) {
    throw new ObservationRefusal('observation/observation_conflict');
  }

  // The conflict name was taken too. Whose fact is in it? If it is this one,
  // the fact is already preserved and this is the same refusal as before. If
  // it is a *third*, different fact, there is nowhere to preserve it: say so
  // by name rather than returning the conflict refusal over a fact that was
  // silently dropped (KernelReview4 U25-4).
  if ((await readFile(conflict, 'utf8')) === text) {
    throw new ObservationRefusal('observation/observation_conflict');
  }
  throw new ObservationRefusal('observation/conflict_not_preserved');
}

/**
 * The digest of a record, for a caller that wants to check its own write.
 * Reading is the engine's job (13.5) and this is not that reader: it exists so
 * the adapter's own cases can look without duplicating the format.
 */
export async function readDigest(root, task, attempt, kind, slot) {
  let text;
  try {
    text = await readFile(observedPath(root, task, attempt, kind, slot), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (text.length !== VECTORS.body_len || !text.startsWith(HEADER) || !text.endsWith('\n')) {
    throw new ObservationRefusal('observation/record_corrupt');
  }
  return text.slice(HEADER.length, -1);
}
