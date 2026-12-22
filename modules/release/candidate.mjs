// I07 — the facts a release-candidate verdict is made of, read from disk.
//
// This module observes; it does not decide. It reads the declared revision,
// digests the artefact bytes itself, reads the required-check evidence, and
// looks for the recovery document — then hands the engine a payload and
// carries its verdict back with the facts this side observed.
//
// Two rules shape all of it:
//   - a digest match is a digest match, and never a verified publisher. No
//     trust policy exists, so the origin of every build is unconfirmed and
//     that is reported as pending, never resolved by a default.
//   - a fact the caller merely states is not a fact this verb observed. The
//     digest is computed here; one supplied in argv is a refusal.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { requestBatch } from '../../runtime/adapter/client.mjs';
import { engineArtifact } from '../sync/engine-artifact.mjs';

/** The op this verb is a path to. Named once. */
const OP = 'candidate-verdict';

/** The verb word is provisional and every answer says so. Named once. */
export const PROVISIONAL_VERB = 'candidate';

/** A refusal a user can act on, carrying a reason and never a path. */
export class CandidateRefused extends Error {
  constructor(reason, detail = {}) {
    super(reason);
    this.name = 'CandidateRefused';
    this.reason = reason;
    this.detail = Object.freeze(detail);
  }
}

function refuse(reason, detail) {
  throw new CandidateRefused(reason, detail);
}

/**
 * The origin of a build: there is no trust policy, so there is nothing to
 * read and nothing that can make this confirmed today. It is a declared gap,
 * not a check that happens to be failing.
 */
export const ORIGIN = Object.freeze({
  reason: 'origin_unconfirmed',
  observed: false,
  explanation:
    'no trust policy exists yet, so nothing here verifies a publisher or a signature; '
    + 'a digest match is a digest match only'
});

/**
 * The revision, taken from argv and held against the package manifest's own
 * version. A disagreement is refused: two statements about which build this
 * is are not reconciled into one by picking either.
 */
export function revisionOf(stated, packageRoot) {
  if (typeof stated !== 'string' || stated.trim() === '') {
    refuse('candidate/revision_not_stated');
  }
  const revision = stated.trim();
  let declared;
  try {
    declared = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')).version;
  } catch {
    refuse('candidate/manifest_not_observed');
  }
  if (typeof declared !== 'string' || declared.trim() === '') {
    refuse('candidate/manifest_not_observed');
  }
  if (declared.trim() !== revision) {
    refuse('candidate/revision_disagrees_with_manifest',
      { stated: revision, manifest: declared.trim() });
  }
  return revision;
}

/**
 * Every artefact in the directory, digested here from the bytes on disk. An
 * unreadable entry is `not_observed` — never "matched", and never dropped
 * from the list, because a file nobody could read is part of the answer.
 */
export function digestArtifacts(directory) {
  if (directory === undefined) return [];
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    refuse('candidate/artifacts_not_observed');
  }
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => {
      try {
        const bytes = fs.readFileSync(path.join(directory, entry.name));
        return { name: entry.name, sha256: createHash('sha256').update(bytes).digest('hex'),
          state: 'digested' };
      } catch {
        // Observed to be unreadable, which is itself a fact — and not a match.
        return { name: entry.name, sha256: null, state: 'not_observed' };
      }
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * The required-check evidence. The caller points at a file; the file states
 * which checks it requires and what each one reported.
 *
 * An empty required list is **refused**: a verdict over no requirements is a
 * pass with no denominator, and it would read as "nothing is blocking" when
 * the truth is that nobody said what must hold. A signature claim inside the
 * evidence is refused too — a file asserting `"signature": "ok"` is a caller
 * stating a fact this verb is supposed to observe, and nothing observes it.
 */
export function readChecks(file) {
  if (typeof file !== 'string' || file.trim() === '') refuse('candidate/checks_not_observed');
  let body;
  try {
    body = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    refuse('candidate/checks_not_observed');
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    refuse('candidate/checks_not_observed');
  }
  if ('signature' in body || 'publisher' in body) {
    refuse('candidate/signature_claimed_not_observed');
  }
  const required = body.required;
  if (!Array.isArray(required) || required.length === 0) {
    refuse('candidate/checks_not_observed');
  }
  if ('digest' in body || 'sha256' in body) refuse('candidate/digest_stated_in_argv');
  return { required, rows: Array.isArray(body.rows) ? body.rows : [] };
}

/**
 * The recovery document: its existence at the declared path, and nothing
 * more. Nobody read it, so nobody may say it is adequate — absent or
 * unreadable is pending, never satisfied.
 */
export function recoveryState(declared) {
  if (declared === undefined) return { reason: 'recovery_doc_not_declared', observed: false };
  try {
    return fs.statSync(declared).isFile()
      ? { reason: 'recovery_doc_present', observed: true }
      : { reason: 'recovery_doc_not_observed', observed: false };
  } catch {
    return { reason: 'recovery_doc_not_observed', observed: false };
  }
}

/** One settlement, read the way every adapter reads one. */
function settle(batch) {
  const settlement = batch?.settlements?.[0];
  if (settlement?.status === 'error') {
    refuse('candidate/engine_refused', { category: settlement.error });
  }
  if (settlement?.status !== 'ok') refuse('candidate/engine_unsettled');
  const { truncated, exit } = batch;
  if (exit.code !== 0 || exit.signal !== null || truncated) {
    refuse('candidate/engine_unsettled');
  }
  try {
    return JSON.parse(settlement.resultText);
  } catch {
    refuse('candidate/engine_unsettled');
  }
}

/** Ask the engine for the verdict over the evidence this side observed. */
export async function askEngine(payload, { artifact } = {}) {
  const engine = artifact ?? (await engineArtifact());
  let batch;
  try {
    batch = await requestBatch({
      artifact: engine,
      // Never the artefact directory: the child has no business standing in
      // the directory it is being asked about.
      cwd: os.tmpdir(),
      requests: [{ version: 1, id: OP, op: OP, payload }]
    });
  } catch (error) {
    if (error instanceof CandidateRefused) throw error;
    refuse('candidate/engine_unavailable');
  }
  return settle(batch);
}

/** Everything the verb observed, and the verdict the engine returned over it. */
export async function collect(options, { packageRoot, artifact } = {}) {
  const root = packageRoot ?? new URL('../..', import.meta.url).pathname;
  const revision = revisionOf(options.revision, root);
  const evidence = readChecks(options.checks);
  const artefacts = digestArtifacts(options.artifacts);
  const recovery = recoveryState(options.recovery);

  const kernel = await askEngine({
    candidate: revision,
    required: evidence.required,
    rows: evidence.rows
  }, { artifact });

  // The kernel decides over the checks. Two facts it was never given — the
  // origin, which nothing can confirm today, and the recovery document —
  // are added here as pending, and they can only ever *hold* a verdict, never
  // turn a blocked one into a pass.
  const pending = [...(kernel.pending ?? [])];
  pending.push({ check: null, reason: ORIGIN.reason, observed: ORIGIN.observed });
  if (!recovery.observed) {
    pending.push({ check: null, reason: recovery.reason, observed: false });
  }
  const blocking = kernel.blocking ?? [];
  const verdict = blocking.length > 0 ? 'not_candidate' : 'undetermined';

  return Object.freeze({
    schema: 'aigentry.candidate/v1',
    section: kernel.section,
    provisional_verb: true,
    provisional_note:
      `the verb word "${PROVISIONAL_VERB}" is provisional and may be renamed`,
    readOnly: true,
    revision,
    // A plain statement, because the kernel's own words are what must be
    // printed: "candidate" means a release may be *considered* by somebody
    // with an authority this build has no way to grant itself.
    authority:
      'this answer publishes nothing and installs nothing, and is not permission to do either',
    artefacts,
    required: evidence.required,
    candidate: false,
    verdict,
    blocking,
    pending,
    origin: ORIGIN,
    recovery
  });
}
