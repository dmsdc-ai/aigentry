// A04 — the chosen root, binary and port, with the ground for each.
//
// The engine's `root-resolve` already decides this and is on the allow-list;
// what was missing is somebody to *observe* the facts it decides from. This
// module is that observer, and it is the whole of the verb's behaviour: the
// `lib/` file hands over argv and the package root and reports nothing itself.
//
// Three rules it keeps, because they are the ones the answer would otherwise
// quietly break:
//
//   * **No fact comes from the caller's word.** `--home` states *which* path
//     to look at; whether that path is a usable root is observed here and
//     decided by the engine. A caller cannot assert "this root is valid".
//   * **Three words, never two.** `not_stated` (nobody said), `not_observed`
//     (looked, could not tell) and a read value are distinct everywhere. An
//     unreadable thing never becomes an absent one, and neither becomes a
//     default.
//   * **It reads only.** No directory is created, nothing is written, and an
//     invalid explicit root is never replaced by the real home.
//
// It claims nothing beyond the choice and its grounds: not that the root is
// writable, not that the binary will run, not that the port is free.
import path from 'node:path';
import fs from 'node:fs';

/**
 * Every user-visible word of this unit, in one place. The verb word is
 * **provisional** and every text a user can read says so.
 */
export const NAMES = Object.freeze({
  verb: 'path',
  provisionalNote: 'provisional name; may be renamed',
  usage: 'aigentry path [--json] [--home DIR] [--port N] (provisional name; may be renamed)',
  op: 'root-resolve',
  requestId: 'path-1',
  notStated: 'not_stated',
  notObserved: 'not_observed',
  errorRootNotAbsolute: 'path/root_not_absolute',
  errorExplicitRootInvalid: 'path/explicit_root_invalid',
  errorConflictingRoots: 'path/conflicting_roots',
  errorHomeNotObserved: 'path/home_not_observed',
  errorBinaryNotObserved: 'path/binary_not_observed',
  errorPortNotANumber: 'path/port_not_a_number'
});

/** The exit codes of the product's own table, by meaning. */
export const EXIT = Object.freeze({ OK: 0, USAGE: 2, REFUSED: 4, INCONCLUSIVE: 7 });

/**
 * argv, read as values. A path is **never** interpreted: a leading `-` after
 * `--home`, a newline, a `%s` or `$(…)`-shaped text is the value the user
 * gave, and nothing here passes it to a shell, a format string or a glob.
 *
 * `--home=X` and `--home X` are the same statement. An option whose value is
 * missing is a usage error, not an absent option.
 */
export function parseArgv(argv = []) {
  const out = { home: null, port: null, json: false, usage: null, extra: [] };
  const takeValue = (name, inline, rest) => {
    if (inline !== undefined) return inline;
    if (rest.length === 0) {
      out.usage = `${name} needs a value`;
      return null;
    }
    return rest.shift();
  };
  const rest = [...argv];
  while (rest.length > 0) {
    const word = rest.shift();
    const eq = typeof word === 'string' ? word.indexOf('=') : -1;
    const name = eq === -1 ? word : word.slice(0, eq);
    const inline = eq === -1 ? undefined : word.slice(eq + 1);
    if (name === '--json') out.json = true;
    else if (name === '--home') out.home = takeValue('--home', inline, rest);
    else if (name === '--port') out.port = takeValue('--port', inline, rest);
    else out.extra.push(word);
  }
  if (out.usage === null && out.extra.length > 0) {
    out.usage = `unknown argument: ${out.extra.length} not understood`;
  }
  return out;
}

/**
 * One read-only copy of the environment, taken once per request. Two requests
 * never share or replace a global: each gets its own frozen snapshot, and
 * nothing here writes to `process.env`.
 */
export function readEnvOnce(env = process.env) {
  const copy = Object.freeze({
    HOME: typeof env.HOME === 'string' ? env.HOME : null,
    AIGENTRY_HOME: typeof env.AIGENTRY_HOME === 'string' ? env.AIGENTRY_HOME : null
  });
  return copy;
}

/**
 * One path, observed. Read-only: `lstatSync` and `realpathSync`, never a
 * create, and a failure is told apart from an absence.
 *
 *   * readable        → a row the engine can decide from
 *   * does not exist  → a row saying so (`is_dir`/`is_file` both false)
 *   * unreadable      → **no row**, and `observed: false` here
 *
 * The third is the one that matters: the engine refuses a path nobody stated
 * an observation of, so an unreadable ancestor can never pass as a usable one.
 */
export function observeOne(target, io = fs) {
  let stat = null;
  try {
    stat = io.lstatSync(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { observed: true, exists: false, row: { path: target, is_dir: false, is_file: false, canonical: target } };
    }
    return { observed: false, exists: null, row: null };
  }
  let canonical = target;
  try {
    canonical = io.realpathSync(target);
  } catch {
    return { observed: false, exists: null, row: null };
  }
  return {
    observed: true,
    exists: true,
    row: {
      path: target,
      is_dir: stat.isDirectory(),
      is_file: stat.isFile(),
      ...(typeof stat.dev === 'number' ? { dev: stat.dev } : {}),
      ...(typeof stat.ino === 'number' ? { ino: stat.ino } : {}),
      canonical
    }
  };
}

/**
 * The root and every ancestor of it, each observed once, deepest last. An
 * unreadable one is reported as such and stops the answer being a choice —
 * it never becomes "absent" and never becomes a different root.
 */
export function observeTree(root, io = fs) {
  const rows = [];
  const unreadable = [];
  const parts = root.split(path.sep).filter((part) => part !== '');
  for (let index = 0; index < parts.length; index += 1) {
    const target = path.sep + parts.slice(0, index + 1).join(path.sep);
    const seen = observeOne(target, io);
    if (!seen.observed) unreadable.push(target);
    else rows.push(seen.row);
  }
  return { rows, unreadable };
}

/**
 * The candidate engine binary. Unreadable is `not_observed` — never
 * "missing", which would be a claim about a file we could not look at.
 */
export function observeBinary(binary, io = fs) {
  const seen = observeOne(binary, io);
  if (!seen.observed) return { source: NAMES.notObserved, row: null, value: binary };
  return { source: 'observed', row: seen.row, value: binary, exists: seen.exists };
}

/**
 * The port. From `--port` when stated; otherwise `not_stated`.
 *
 * There is deliberately no fallback: the component manifest declares no port
 * for any component, so "the manifest's port" is a value nobody states, and
 * inventing one here would be exactly the fact-nobody-read this verb exists
 * to avoid. A non-numeric `--port` is a named refusal, never a default.
 */
export function readPort(stated) {
  if (stated === null || stated === undefined) return { source: NAMES.notStated, value: null };
  if (!/^-?\d+$/.test(String(stated).trim())) {
    return { source: 'invalid', value: String(stated), error: NAMES.errorPortNotANumber };
  }
  return { source: 'flag', value: Number.parseInt(String(stated).trim(), 10) };
}

/** Which root was stated, and by whom. Two different statements are a conflict. */
export function chooseRoot({ home, env }) {
  const stated = [];
  if (home !== null && home !== undefined) stated.push({ value: home, provenance: 'flag' });
  if (env.AIGENTRY_HOME !== null) stated.push({ value: env.AIGENTRY_HOME, provenance: 'env' });
  if (stated.length === 0) return { source: NAMES.notStated, value: null, stated };
  if (stated.length === 2 && stated[0].value !== stated[1].value) {
    return { source: 'conflict', value: null, stated, error: NAMES.errorConflictingRoots };
  }
  return { ...stated[0], source: stated[0].provenance, stated };
}

/**
 * The whole answer: observe, ask the op exactly once, render.
 *
 * The engine returns provenances and a verdict and **no path** — paths never
 * cross the wire in its answer — so the values in the answer here are the
 * ones this module observed, beside the grounds the engine decided.
 */
export async function resolvePath({ argv = [], engine, binary, env, io = fs, request, cwd = process.cwd(), afterObserve } = {}) {
  const parsed = parseArgv(argv);
  if (parsed.usage !== null) {
    return answer({ exit: EXIT.USAGE, error: 'path/usage', detail: parsed.usage, json: parsed.json });
  }
  const snapshot = readEnvOnce(env);
  const root = chooseRoot({ home: parsed.home, env: snapshot });
  if (root.source === 'conflict') {
    return answer({
      exit: EXIT.REFUSED,
      error: root.error,
      json: parsed.json,
      fields: { root: { value: null, source: 'conflict', stated: root.stated.map((s) => ({ source: s.provenance })) } }
    });
  }
  const port = readPort(parsed.port);
  if (port.source === 'invalid') {
    return answer({ exit: EXIT.REFUSED, error: port.error, json: parsed.json });
  }
  return await askEngine({ parsed, snapshot, root, port, engine, binary, io, request, cwd, afterObserve });
}

/** The engine's artifact descriptor: the fixed local path plus its digest. */
async function artifactOf(enginePath) {
  const { digestFile } = await import('../../runtime/adapter/runtime.mjs');
  return { path: enginePath, platform: process.platform, arch: process.arch, sha256: await digestFile(enginePath) };
}

async function askEngine({ parsed, snapshot, root, port, engine, binary, io, request, cwd, afterObserve }) {
  // A root nobody stated is not a root we go looking for: the real home is
  // never substituted for a bad explicit path, and one is never invented
  // when none was given.
  if (root.source === NAMES.notStated) {
    const home = snapshot.HOME === null ? NAMES.notObserved : NAMES.notStated;
    return answer({
      exit: EXIT.INCONCLUSIVE,
      error: home === NAMES.notObserved ? NAMES.errorHomeNotObserved : 'path/root_not_stated',
      json: parsed.json,
      fields: { root: { value: null, source: home } }
    });
  }
  if (!path.isAbsolute(root.value)) {
    return answer({ exit: EXIT.REFUSED, error: NAMES.errorRootNotAbsolute, json: parsed.json,
      fields: { root: { value: root.value, source: root.source } } });
  }

  const tree = observeTree(root.value, io);
  const seenBinary = observeBinary(binary, io);
  if (seenBinary.source === NAMES.notObserved) {
    return answer({ exit: EXIT.INCONCLUSIVE, error: NAMES.errorBinaryNotObserved, json: parsed.json,
      fields: { root: { value: root.value, source: root.source },
                binary: { value: binary, source: NAMES.notObserved } } });
  }
  if (tree.unreadable.length > 0) {
    // Looked, could not tell: inconclusive, and never a chosen root.
    return answer({ exit: EXIT.INCONCLUSIVE, error: 'path/ancestor_not_observed', json: parsed.json,
      fields: { root: { value: root.value, source: NAMES.notObserved },
                ancestors_not_observed: tree.unreadable.length } });
  }
  if (port.source === NAMES.notStated) {
    return answer({ exit: EXIT.INCONCLUSIVE, error: 'path/port_not_stated', json: parsed.json,
      fields: { root: { value: root.value, source: root.source },
                binary: { value: binary, source: 'observed' },
                port: { value: null, source: NAMES.notStated } } });
  }
  return await settle({ parsed, root, port, binary, tree, seenBinary, engine, request, cwd, io, afterObserve });
}

async function settle({ parsed, root, port, binary, tree, seenBinary, engine, request, cwd, io, afterObserve }) {
  const payload = {
    observations: [...tree.rows, seenBinary.row],
    root: { path: root.value, provenance: root.provenance ?? root.source },
    binary: { path: binary, provenance: 'flag' },
    port: { value: port.value, provenance: 'flag' }
  };
  // `afterObserve` is a test seam, and only that: it lets a case force the
  // swap that this re-check exists for, deterministically, instead of racing.
  if (typeof afterObserve === 'function') await afterObserve();

  const send = request ?? (await import('../../runtime/adapter/client.mjs')).requestBatch;
  const batch = await send({
    artifact: await artifactOf(engine),
    cwd,
    requests: [{ version: 1, id: NAMES.requestId, op: NAMES.op, payload }]
  });
  const settlement = batch.settlements[0];
  if (settlement.status !== 'ok') {
    return answer({ exit: EXIT.REFUSED, error: `path/${settlement.error}`, json: parsed.json });
  }
  const verdict = JSON.parse(settlement.resultText);

  // The plan rests on one observation of the root. If the path now resolves
  // to a different object than the one it was built from, the plan is about
  // something else and is discarded — not answered stale, and not re-planned
  // silently against the new target. This is a comparison of two
  // observations and nothing stronger: it locks nothing and makes no later
  // operation atomic.
  const again = observeOne(root.value, io);
  const before = tree.rows[tree.rows.length - 1];
  if (!again.observed || !sameObject(before, again.row)) {
    return answer({
      exit: EXIT.REFUSED,
      error: 'path/root_changed',
      json: parsed.json,
      fields: { root: { value: root.value, source: root.source } }
    });
  }

  if (verdict.resolved !== true) {
    // An explicit root the engine will not use is refused **as that**: the
    // real home is not tried instead, and does not appear in the answer.
    return answer({
      exit: EXIT.REFUSED,
      error: NAMES.errorExplicitRootInvalid,
      json: parsed.json,
      fields: {
        root: { value: root.value, source: root.source },
        engine_verdict: verdict.error,
        ...(verdict.reason === undefined ? {} : { engine_reason: verdict.reason })
      }
    });
  }
  return answer({
    exit: EXIT.OK,
    json: parsed.json,
    resolved: true,
    fields: {
      root: { value: root.value, source: verdict.root_provenance },
      binary: { value: binary, source: 'observed', ground: verdict.binary_provenance },
      port: { value: verdict.port, source: verdict.port_provenance },
      root_identity_strong: verdict.root_identity_strong
    }
  });
}

/**
 * The one answer shape. `--json` and the human form are built from the same
 * object, field for field, and both carry the provisional-verb flag: the two
 * cannot drift because there is only one of them.
 */
function answer({ exit, error = null, detail = null, json = false, resolved = false, fields = {} }) {
  const body = {
    section: 'A04',
    provisional_verb: true,
    verb: NAMES.verb,
    resolved,
    exit,
    ...(error === null ? {} : { error }),
    ...(detail === null ? {} : { detail }),
    ...fields
  };
  return { exit, json: body, human: renderHuman(body), wantsJson: json };
}

/**
 * The human form. Every line is built from the same fields as the JSON, the
 * first line says the word is provisional, and nothing from the environment
 * is printed: only the root the user stated and this unit's own words.
 */
export function renderHuman(body) {
  const lines = [`aigentry ${NAMES.verb} (${NAMES.provisionalNote})`];
  const say = (label, field) => {
    if (field === undefined) return;
    if (typeof field !== 'object' || field === null) {
      lines.push(`  ${label}: ${field}`);
      return;
    }
    lines.push(`  ${label}: ${field.value === null || field.value === undefined ? field.source : `${field.value} (${field.source})`}`);
  };
  say('root', body.root);
  say('binary', body.binary);
  say('port', body.port);
  if (body.error !== undefined) lines.push(`  refused: ${body.error}`);
  if (body.engine_verdict !== undefined) lines.push(`  engine: ${body.engine_verdict}`);
  lines.push(`  resolved: ${body.resolved}`);
  return lines.join('\n');
}

/**
 * Whether two observations of one path are of the same object. Identity
 * first where the platform reports it; otherwise the resolved target and the
 * kind, which is weaker and is reported as such by the engine's
 * `root_identity_strong`.
 */
function sameObject(before, after) {
  if (before === null || before === undefined || after === null || after === undefined) return false;
  if (before.canonical !== after.canonical) return false;
  if (before.dev !== undefined && after.dev !== undefined) {
    return before.dev === after.dev && before.ino === after.ino;
  }
  return before.is_dir === after.is_dir && before.is_file === after.is_file;
}
