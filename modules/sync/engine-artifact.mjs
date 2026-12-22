/**
 * The one place this product decides whether an engine is *there*.
 *
 * The controller's rule for this product: a user-facing command that works
 * today without an engine keeps exactly today's behaviour when **no** engine
 * exists at the fixed package-local path; when an engine **is** there the
 * command asks it, and an engine that is present but unusable, never answers, or
 * answers malformed still fails closed. Absence is therefore its own answer,
 * decided here and nowhere else, and it is distinct from every failure. The
 * internal call sites that have no user command follow the same single rule, so
 * there is one rule and not two. To be revisited when the installer ships the
 * engine.
 *
 * `assertUnlinkedPath` (`runtime/adapter/cli.mjs:166`) answers
 * `engine_unavailable` for *both* "nothing is there" and "something is there
 * that must not run" — a conflation that is correct for the engine seam, whose
 * only answer is a refusal, and wrong for a call site that must distinguish the
 * two. Its semantics are not changed: this module asks the cheaper question
 * first and only then hands over to it.
 */

import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { enginePath, assertUnlinkedPath } from '../../runtime/adapter/cli.mjs';
import { digestFile } from '../../runtime/adapter/runtime.mjs';
import { requestBatch } from '../../runtime/adapter/client.mjs';

const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** Nothing is at the fixed path: the caller keeps its pre-engine behaviour. */
export const ABSENT = 'absent';
/** An engine is there and may be asked. */
export const PRESENT = 'present';
/** Something is there that must not run: the caller fails closed. */
export const UNUSABLE = 'unusable';

/**
 * Three answers, never two. `absent` is decided only by `ENOENT` on the
 * engine's own name **and** a walk that finds every parent above it intact —
 * `ENOENT` is also what a dangling symlink parent gives, so the errno alone
 * does not decide it. Every other errno is `unusable`, `ENOTDIR` included: a
 * parent that is a file means a broken installation, not an absence, and
 * reading it as one turns it into a bypass (w3c). A symlink parent, dangling
 * or not, is `unusable` too, because `lstat` does not follow it.
 *
 * Anything that exists is `present` and must then survive the bundle's own
 * subpath and digest checks; if it does not, the answer is `unusable` — a
 * symlink, a directory, a file that cannot be read — and the caller must refuse
 * rather than quietly go back to writing by itself.
 *
 * (w3e: this header said `absent` covered `ENOTDIR`. That was the behaviour
 * w3c replaced; the code at the `code !== 'ENOENT'` test below has returned
 * `unusable` for it since. The text now says what the code does.)
 */
export async function resolveEngine(packageRoot = PACKAGE_ROOT) {
  const file = enginePath(packageRoot);
  try {
    await fsp.lstat(file);
  } catch (error) {
    const code = error && error.code;
    // w3c (Review). `ENOENT` on the engine's own name is the only
    // failure that *can* mean "nothing is installed", and even then only if
    // the path above it is intact: `ENOENT` is also what a dangling symlink
    // parent gives. Anything else — `ENOTDIR` (a parent is a file), `EACCES`,
    // `ELOOP` — is a broken installation, and reading one as an absence turns
    // it into a bypass. Cannot-determine is unusable and refuses.
    if (code !== 'ENOENT') {
      return Object.freeze({ state: UNUSABLE, artifact: null, reason: code || 'lstat failed' });
    }
    const broken = await brokenSubpath(packageRoot);
    return broken === null
      ? Object.freeze({ state: ABSENT, artifact: null, reason: null })
      : Object.freeze({ state: UNUSABLE, artifact: null, reason: broken });
  }
  let artifact;
  try {
    artifact = await engineArtifact(packageRoot);
  } catch (error) {
    return Object.freeze({
      state: UNUSABLE,
      artifact: null,
      reason: (error && error.code) || 'engine_unavailable',
    });
  }
  const answered = await answersAProbe(artifact);
  return answered === true
    ? Object.freeze({ state: PRESENT, artifact, reason: null })
    : Object.freeze({ state: UNUSABLE, artifact: null, reason: answered });
}

/**
 * Why the path above the engine cannot be believed, or `null` if it can.
 *
 * Walked from the package root down, one component at a time, with `lstat` so
 * nothing is followed. A component that is **absent** ends the walk saying
 * nothing is wrong: an unbuilt product has no `runtime/target` at all, and
 * everything below an absent directory is absent too. A component that exists
 * and is not a real directory — a file, a symlink, resolving or not — is a
 * broken installation. A component that cannot be read at all is the same
 * answer, because an unknown is not an absence.
 */
async function brokenSubpath(packageRoot) {
  // The components are taken from `enginePath` itself rather than restated, so
  // there is still exactly one definition of where the engine lives.
  const parts = path
    .relative(packageRoot, enginePath(packageRoot))
    .split(path.sep)
    .slice(0, -1);
  let at = packageRoot;
  for (const part of parts) {
    at = path.join(at, part);
    let st;
    try {
      st = await fsp.lstat(at);
    } catch (error) {
      const code = error && error.code;
      if (code === 'ENOENT') return null;        // nothing is installed below here
      return code || 'lstat failed';             // ENOTDIR, EACCES, ELOOP, …
    }
    if (st.isSymbolicLink()) return 'engine_subpath_is_a_symlink';
    if (!st.isDirectory()) return 'engine_subpath_is_not_a_directory';
  }
  return null;
}

/**
 * Does this engine answer at all? `true`, or the reason it did not.
 *
 * Several of these call sites publish or write *before* the decision is asked —
 * `backup.mjs`'s `operate` runs the recovery module and then has the kernel
 * judge the published copy (`runtime/adapter/backup.mjs:229`), which is that
 * route's design and is not changed here. "Fails closed and performs nothing"
 * can therefore only hold if an engine that cannot answer is found out *before*
 * the operation starts, which is what this call is for: the engine's own `echo`
 * op, which reads nothing, writes nothing and touches no store, in a neutral
 * working directory. One extra child per command is the price of not having
 * half an operation on disk.
 */
async function answersAProbe(artifact) {
  try {
    const batch = await requestBatch({
      artifact,
      cwd: os.tmpdir(),
      requests: [{ version: 1, id: 'engine-probe', op: 'echo', payload: { probe: true } }],
    });
    const settlement = batch.settlements?.[0];
    if (!settlement || settlement.status !== 'ok') return 'engine_unsettled';
    JSON.parse(settlement.resultText);
    return true;
  } catch (error) {
    return (error && error.code) || 'engine_unsettled';
  }
}

/**
 * The engine descriptor: the fixed package-local path (the location cannot be
 * overridden) and a digest of the bytes about to run, which is an integrity
 * check and never an authority. Throws for an absent or unusable engine, which
 * is why callers go through `resolveEngine` instead.
 */
export async function engineArtifact(packageRoot = PACKAGE_ROOT) {
  const file = await assertUnlinkedPath(packageRoot);
  return Object.freeze({
    path: file,
    platform: process.platform,
    arch: process.arch,
    sha256: await digestFile(enginePath(packageRoot)),
  });
}

export { PACKAGE_ROOT };
