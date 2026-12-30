/**
 * The one place this product decides whether an engine is *there*.
 *
 * The rule for this product: a user-facing command that works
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

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { engineLocation, assertUnlinkedPath } from '../../runtime/adapter/cli.mjs';
import { digestFile } from '../../runtime/adapter/runtime.mjs';
import { digestFileSync, requestBatch } from '../../runtime/adapter/client.mjs';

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
 * reading it as one turns it into a bypass. A symlink parent, dangling
 * or not, is `unusable` too, because `lstat` does not follow it.
 *
 * Anything that exists is `present` and must then survive the bundle's own
 * subpath and digest checks; if it does not, the answer is `unusable` — a
 * symlink, a directory, a file that cannot be read — and the caller must refuse
 * rather than quietly go back to writing by itself.
 *
 * `absent` is an answer for a source checkout only. A published package declares
 * its engine, so there a missing engine, a refused manifest and a host without an
 * engine are all `unusable`.
 */
export async function resolveEngine(packageRoot = PACKAGE_ROOT) {
  const place = lookForEngine(packageRoot);
  if (place.state !== PRESENT) return place;
  let artifact;
  try {
    artifact = await engineArtifact(packageRoot);
  } catch (error) {
    return answer(UNUSABLE, (error && error.code) || 'engine_unavailable');
  }
  const answered = await answersAProbe(artifact);
  return answered === true ? answer(PRESENT, null, artifact) : answer(UNUSABLE, answered);
}

/**
 * The same three answers for a caller that cannot wait for a promise. It starts
 * nothing, not even the probe: such a caller asks its real question next, and an
 * engine that does not answer that one is refused there. `deadline` is on the
 * `performance.now()` clock and ends the digest of a large or slow file.
 */
export function resolveEngineSync(packageRoot = PACKAGE_ROOT, deadline = Infinity) {
  const place = lookForEngine(packageRoot);
  if (place.state !== PRESENT) return place;
  const { file, sha256 } = place.engine;
  try {
    return answer(PRESENT, null, describe(file, sha256 ?? digestFileSync(file, deadline)));
  } catch (error) {
    return answer(UNUSABLE, (error && error.code) || 'engine_unavailable');
  }
}

const answer = (state, reason, artifact = null) => Object.freeze({ state, artifact, reason });

/**
 * What lies at the engine's place, by looking only: `absent`, `unusable` with the
 * reason, or `present` with the located `engine`, whose digest is still unchecked.
 *
 * Walked from the package root down, one component at a time, with `lstat` so
 * nothing is followed. In a checkout, a component that is **absent** below intact
 * parents means that nothing is installed: an unbuilt product has no
 * `runtime/target` at all. A component that exists and is not what belongs there
 * — a file, a symlink, resolving or not — is a broken installation. A component
 * that cannot be read at all is the same answer, because an unknown is not an
 * absence, and reading one as an absence turns it into a bypass.
 */
function lookForEngine(packageRoot) {
  let engine;
  try {
    engine = engineLocation(packageRoot);
  } catch (error) {
    return answer(UNUSABLE, (error && error.code) || 'engine_unavailable');
  }
  const parts = path.relative(packageRoot, engine.file).split(path.sep);
  let at = packageRoot;
  let st;
  for (const [i, part] of parts.entries()) {
    at = path.join(at, part);
    try {
      st = fs.lstatSync(at);
    } catch (error) {
      const code = error && error.code;
      if (code !== 'ENOENT') return answer(UNUSABLE, code || 'lstat failed');
      return engine.layout === 'packaged'
        ? answer(UNUSABLE, 'engine_file_missing')
        : answer(ABSENT, null);
    }
    if (st.isSymbolicLink()) return answer(UNUSABLE, 'engine_subpath_is_a_symlink');
    if (i < parts.length - 1 && !st.isDirectory()) {
      return answer(UNUSABLE, 'engine_subpath_is_not_a_directory');
    }
  }
  if (!st.isFile()) return answer(UNUSABLE, 'engine_is_not_a_regular_file');
  if (engine.bytes !== null && st.size !== engine.bytes) {
    return answer(UNUSABLE, 'engine_size_mismatch');
  }
  return Object.freeze({ state: PRESENT, engine });
}

/**
 * How long the probe may take, and how much it may write. An `echo` is answered
 * at once, so an engine still silent after this is stuck, not slow. The runner
 * then ends it, and no caller is left waiting beside a process that hangs.
 */
const PROBE_LIMITS = Object.freeze({ timeoutMs: 10_000, maxOutputBytes: 1 << 20 });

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
      limits: PROBE_LIMITS,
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
 * overridden) and its digest, which is an integrity check and never an
 * authority: the one a published package declares or, in a source checkout, the
 * one of the bytes about to run. Throws for an absent or unusable engine, which
 * is why callers go through `resolveEngine` instead.
 */
export async function engineArtifact(packageRoot = PACKAGE_ROOT) {
  const file = await assertUnlinkedPath(packageRoot);
  return describe(file, engineLocation(packageRoot).sha256 ?? await digestFile(file));
}

const describe = (file, sha256) => Object.freeze({
  path: file, platform: process.platform, arch: process.arch, sha256,
});

export { PACKAGE_ROOT };
