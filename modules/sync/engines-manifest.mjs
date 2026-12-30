/**
 * Which engine this package root holds, and what is declared about it.
 *
 * A published package carries its engines at
 * `runtime/engines/<platform>-<arch>/`, described by `runtime/engines/index.json`.
 * A source checkout has the one its developer built under `runtime/target/release/`.
 * The marker `runtime/PACKAGED` decides between the two, and neither one is ever
 * used in place of the other: a package that is broken is refused.
 *
 * This module reads and starts nothing. Links below `runtime/engines/`, the byte
 * count and the digest are checked by `assertUnlinkedPath` in
 * `runtime/adapter/cli.mjs`, on the file that is about to run.
 */

import fs from 'node:fs';
import path from 'node:path';

export const MANIFEST_SCHEMA = 'aigentry.engines/v1';
export const MANIFEST_FILE = 'index.json';
export const PACKAGED_MARKER = 'runtime/PACKAGED';

/** The hosts a package serves. It carries an engine for each, or it is refused. */
export const SUPPORTED_TARGETS = Object.freeze([
  'darwin-arm64', 'linux-x64', 'linux-arm64', 'win32-x64',
]);

const MAX_MANIFEST_BYTES = 64 * 1024;
const SHA256_RE = /^[a-f0-9]{64}$/;
const VERSION_RE = /^(\d+)\.(\d+)/;

const engineFileName = (platform) =>
  platform === 'win32' ? 'aigentry-runtime.exe' : 'aigentry-runtime';

/** Where a source checkout keeps its own build, relative to the root. */
export const developmentPath = (platform) =>
  `runtime/target/release/${engineFileName(platform)}`;

const refused = (reason) => Object.freeze({ status: 'refused', reason });

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Judge the text of a manifest: `{status:'ok', reason:null, entries}` or
 * `{status:'refused', reason}`. One bad entry refuses the whole manifest, also
 * for a host whose own entry is fine.
 */
export function parseEnginesManifest(text) {
  if (Buffer.byteLength(text, 'utf8') > MAX_MANIFEST_BYTES) return refused('manifest_too_large');
  let index;
  try {
    index = JSON.parse(text);
  } catch {
    return refused('manifest_not_json');
  }
  if (!isPlainObject(index)) return refused('manifest_not_an_object');
  if (index.schema !== MANIFEST_SCHEMA) return refused('manifest_schema_unknown');
  if (typeof index.pkg !== 'string' || index.pkg === '') return refused('manifest_no_pkg');
  if (typeof index.version !== 'string' || index.version === '') return refused('manifest_no_version');
  if (!Array.isArray(index.engines) || index.engines.length === 0) {
    return refused('manifest_declares_no_engines');
  }
  if (index.engines.length > SUPPORTED_TARGETS.length) {
    return refused('manifest_declares_too_many_engines');
  }

  const entries = new Map();
  for (const entry of index.engines) {
    if (!isPlainObject(entry)) return refused('manifest_entry_not_an_object');
    const { platform, arch } = entry;
    const key = `${platform}-${arch}`;
    if (typeof platform !== 'string' || typeof arch !== 'string'
        || !SUPPORTED_TARGETS.includes(key)) {
      return refused('manifest_invalid_host');
    }
    if (entries.has(key)) return refused('manifest_duplicate_host');
    // The path follows from the host, so nothing else is accepted: no other
    // directory, no `..`, no absolute path, no backslash.
    if (entry.path !== `${key}/${engineFileName(platform)}`) return refused('manifest_unsafe_path');
    if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) {
      return refused('manifest_invalid_digest');
    }
    if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 1) {
      return refused('manifest_invalid_bytes');
    }
    if (platform === 'linux'
        && (typeof entry.libc !== 'string' || !/^\d+\.\d+$/.test(entry.libc))) {
      return refused('manifest_missing_libc_floor');
    }
    entries.set(key, Object.freeze({
      path: entry.path,
      sha256: entry.sha256,
      bytes: entry.bytes,
      libc: platform === 'linux' ? entry.libc : null,
    }));
  }
  if (entries.size !== SUPPORTED_TARGETS.length) return refused('manifest_missing_host');
  return Object.freeze({ status: 'ok', reason: null, entries });
}

/** `lstat`, with "it is not there" kept apart from "it cannot be determined". */
function look(file) {
  try {
    return { stat: fs.lstatSync(file), error: null };
  } catch (error) {
    return { stat: null, error: error?.code === 'ENOENT' ? null : (error?.code ?? 'unknown') };
  }
}

/** The manifest of a package, `{status:'none'}` for a checkout, or a refusal. */
function readManifest(packageRoot) {
  const packaged = look(path.join(packageRoot, ...PACKAGED_MARKER.split('/'))).stat !== null;
  const runtime = path.join(packageRoot, 'runtime');
  if (packaged && look(runtime).stat?.isSymbolicLink()) return refused('runtime_dir_is_a_symlink');

  // A marker that could not be read is caught here: this is in the same directory.
  const dir = look(path.join(runtime, 'engines'));
  if (dir.error) return refused('engines_dir_unreadable');
  if (dir.stat === null) return packaged ? refused('packaged_without_manifest') : { status: 'none' };
  if (dir.stat.isSymbolicLink()) return refused('engines_dir_is_a_symlink');
  if (!dir.stat.isDirectory()) return refused('engines_dir_is_not_a_directory');

  const file = path.join(runtime, 'engines', MANIFEST_FILE);
  const manifest = look(file);
  if (manifest.error) return refused('manifest_unreadable');
  // A checkout has this directory too, with a README in it and no manifest.
  if (manifest.stat === null) {
    return packaged ? refused('packaged_without_manifest') : { status: 'none' };
  }
  // The marker is written last, so a manifest without it was never finished.
  if (!packaged) return refused('manifest_without_marker');
  if (manifest.stat.isSymbolicLink()) return refused('manifest_is_a_symlink');
  if (!manifest.stat.isFile()) return refused('manifest_is_not_a_regular_file');
  if (manifest.stat.size > MAX_MANIFEST_BYTES) return refused('manifest_too_large');
  try {
    return parseEnginesManifest(fs.readFileSync(file, 'utf8'));
  } catch {
    return refused('manifest_unreadable');
  }
}

let glibcOfThisHost;

/**
 * The glibc this process runs on, or `null` where there is none (musl) or it
 * cannot be read. It does not change while the process lives, so it is read once.
 */
function hostGlibc() {
  if (glibcOfThisHost !== undefined) return glibcOfThisHost;
  glibcOfThisHost = null;
  const { report } = process;
  // The report's network section can do name lookups. Newer Node can leave it out.
  const canExclude = report !== undefined && 'excludeNetwork' in report;
  const before = canExclude ? report.excludeNetwork : undefined;
  try {
    if (canExclude) report.excludeNetwork = true;
    glibcOfThisHost = report.getReport().header.glibcVersionRuntime ?? null;
  } catch {
    // Unknown stays unknown, and unknown is not served.
  } finally {
    if (canExclude) report.excludeNetwork = before;
  }
  return glibcOfThisHost;
}

/** Why a Linux host cannot run an engine built for `floor`, or `null` if it can. */
function glibcProblem(floor, glibc) {
  const has = VERSION_RE.exec(glibc ?? '');
  if (has === null) return 'glibc_not_found';
  const needs = VERSION_RE.exec(floor);
  const major = Number(has[1]) - Number(needs[1]);
  const newEnough = major > 0 || (major === 0 && Number(has[2]) >= Number(needs[2]));
  return newEnough ? null : 'glibc_too_old';
}

/**
 * The engine for this host in this package root.
 *
 *   layout 'development'  `file` is where a checkout builds; nothing is declared
 *   layout 'packaged'     `file`, with the `sha256` and `bytes` the package declares
 *   layout 'unsupported'  a sound package without an engine this host can run
 *   layout 'refused'      the package cannot be believed; `reason` says why
 *
 * @param {{platform:string, arch:string, glibc?:string|null}} host `glibc` is
 *        read from this process when it is not given
 */
export function locateEngineSync(packageRoot, host = process) {
  const answer = (fields) => Object.freeze({
    file: null, sha256: null, bytes: null, reason: null, supported: null, ...fields,
  });
  const manifest = readManifest(packageRoot);
  if (manifest.status === 'refused') return answer({ layout: 'refused', reason: manifest.reason });
  if (manifest.status === 'none') {
    return answer({
      layout: 'development',
      file: path.join(packageRoot, ...developmentPath(host.platform).split('/')),
    });
  }

  const entry = manifest.entries.get(`${host.platform}-${host.arch}`);
  let reason = entry === undefined ? 'no_engine_for_host' : null;
  if (entry !== undefined && host.platform === 'linux') {
    reason = glibcProblem(entry.libc, host.glibc === undefined ? hostGlibc() : host.glibc);
  }
  if (reason !== null) {
    return answer({ layout: 'unsupported', reason, supported: SUPPORTED_TARGETS });
  }
  return answer({
    layout: 'packaged',
    file: path.join(packageRoot, 'runtime', 'engines', ...entry.path.split('/')),
    sha256: entry.sha256,
    bytes: entry.bytes,
  });
}
