/**
 * modules/knowledge/staging.mjs — the local private staging area, and the atomic
 * refresh path used to replace a file in it.
 *
 * Everything this importer derives lives under one owner-only 0700 directory
 * supplied with --data: the task store (<data>/store, owned by
 * modules/tasks/store.mjs) and the work-context memory file. Nothing is written
 * anywhere else - no vault, no project tree, no cache directory, no network
 * destination - and nothing in here is ever world or group readable.
 *
 * Refresh is atomic by rename: the replacement is written to a fresh 0600
 * `.refresh-<uuid>` file, fsynced, renamed over the target and the directory is
 * fsynced. A reader therefore sees either the previous complete file or the new
 * complete file, and a crash leaves at most an unpublished temporary file, never
 * a half-written context.
 */
import * as fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve, sep } from 'node:path';

export const MAX_STAGED_BYTES = 4 * 1024 * 1024;

function fail(message) {
  throw new Error('knowledge staging: ' + message);
}

/** An owner-only 0700 directory that is its own realpath, created if absent. */
export function ensurePrivateDir(directory) {
  if (typeof directory !== 'string' || directory.length === 0) fail('a data directory is required');
  const root = resolve(directory);
  if (root === '/' || root.split(sep).includes('..')) fail('refusing an unsafe data directory');
  // The parent chain is checked before mkdir: mkdirSync follows a symlinked
  // parent, so a rejected root must be rejected before anything is created.
  const parent = dirname(root);
  if (fs.realpathSync.native(parent) !== parent) fail('the data directory must not be reached through a symlink');
  try {
    fs.mkdirSync(root, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!stat) fail('the data directory does not exist');
  if (!stat.isDirectory()) fail('the data path is not a directory');
  if (stat.uid !== process.getuid()) fail('the data directory has a foreign owner');
  if ((stat.mode & 0o7777) !== 0o700) fail('the data directory must be mode 0700');
  if (fs.realpathSync.native(root) !== root) fail('the data directory must not be reached through a symlink');
  return root;
}

/** True when `inner` is `outer` or sits underneath it. */
export function contains(outer, inner) {
  const a = resolve(outer);
  const b = resolve(inner);
  return a === b || b.startsWith(a + sep);
}

function privateFile(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) fail('the staged path is not a regular file');
  if (stat.nlink !== 1) fail('the staged file is hard linked');
  if (stat.uid !== process.getuid()) fail('the staged file has a foreign owner');
  if ((stat.mode & 0o7777) !== 0o600) fail('the staged file must be mode 0600');
  if (stat.size > MAX_STAGED_BYTES) fail('the staged file exceeds the byte limit');
  return stat;
}

function syncDirectory(path) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Replace `<root>/<name>` with `value` as one atomic step. `root` must already
 * have passed ensurePrivateDir; `name` is a single path segment.
 */
export function refreshJson(root, name, value) {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,63}$/.test(name) || name.includes('..')) {
    fail('refusing an unsafe staged file name');
  }
  const target = join(root, name);
  privateFile(target);
  const bytes = JSON.stringify(value, null, 2) + '\n';
  if (Buffer.byteLength(bytes) > MAX_STAGED_BYTES) fail('the staged document exceeds the byte limit');
  const temporary = join(root, '.refresh-' + randomUUID());
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, bytes);
      fs.fchmodSync(fd, 0o600);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, target);
    syncDirectory(root);
    return { file: target, bytes: Buffer.byteLength(bytes) };
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** Read a staged JSON document, or undefined when it has never been written. */
export function readJson(root, name) {
  const target = join(root, name);
  if (!privateFile(target)) return undefined;
  const bytes = fs.readFileSync(target);
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return fail('the staged file is not valid UTF-8');
  }
  try {
    return JSON.parse(text);
  } catch {
    return fail('the staged file is not valid JSON');
  }
}
