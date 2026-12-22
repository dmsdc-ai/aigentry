/**
 * Aigentry offline store backup/restore. Node >=18, ESM, core modules only.
 *
 *   import { backup, restore } from './modules/recovery/backup.mjs';
 *   const receipt = backup(store, '/new/backup/dir');     // store or its path
 *   const restored = restore('/new/backup/dir', '/new/store/dir');
 *
 * Copy the active checkpoint, if present, and every subsequent change.
 * Never reclaim interrupted compaction debris or rewrite editor intents.
 * Dense stores retain the v1 manifest. Version 2 binds the checkpoint
 * boundary and digest followed by the ordered tail digests.
 *
 * A backup directory is a store directory plus one extra `manifest` file; the
 * store ignores unknown names, so a backup can be opened directly by openStore
 * after restore. The manifest binds the slot count and the per-slot digests,
 * which is what lets restore detect a truncated copy - a missing trailing slot
 * is otherwise a valid shorter history.
 *
 * Fail closed, in this order: validate, then write. Every path is lstat'ed and
 * opened O_NOFOLLOW, every directory must be owner-owned 0700 and every entry
 * file owner-owned 0600 with nlink === 1. The destination must be a new or
 * empty real directory that is not a symlink and does not overlap the source;
 * existing data is never overwritten and no destination byte is written until
 * the whole source prefix has passed digest, sequence and replay verification.
 * Any violation throws instead of degrading.
 */
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';

import { openStore } from '../tasks/store.mjs';

const MANIFEST = 'manifest';
const MAX_CHECKPOINT_BYTES = 8 * 1024 * 1024;
const SHA256 = /^[a-f0-9]{64}$/;
const MAX_CHANGE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_SLOTS = 1_000_000;

const digest = value => createHash('sha256').update(value).digest('hex');
const natural = value => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);

function check(condition, message) {
  if (!condition) throw new Error(message ?? 'Invalid store backup state');
}

function plain(value) {
  return Boolean(value) && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

/** lstat-based gate: owner-owned, exact mode, right kind, never a symlink. */
function privateEntry(path, directory) {
  const stat = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  check(stat.uid === process.getuid(), 'Backup path has a foreign owner: ' + path);
  check((stat.mode & 0o7777) === (directory ? 0o700 : 0o600), 'Backup path has unsafe permissions: ' + path);
  check(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1,
    'Backup path is not a private regular entry: ' + path);
  return true;
}

function syncDirectory(path, mode) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    if (mode !== undefined) fs.fchmodSync(fd, mode);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Read one 0600 regular file without following symlinks, under a byte cap. */
function readPrivateFile(path, limit) {
  privateEntry(path, false);
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    check(stat.uid === process.getuid(), 'Backup file has a foreign owner: ' + path);
    check((stat.mode & 0o7777) === 0o600, 'Backup file has unsafe permissions: ' + path);
    check(stat.isFile() && stat.nlink === 1, 'Backup file is not a private regular file: ' + path);
    check(stat.size <= limit, 'Backup file exceeds its byte limit: ' + path);
    const raw = fs.readFileSync(fd);
    const text = raw.toString('utf8');
    check(raw.length === stat.size && raw.equals(Buffer.from(text)), 'Invalid backup file bytes: ' + path);
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

/** Resolve a store handle or path to its real, owner-only 0700 root. */
function rootOf(store, label) {
  const directory = typeof store === 'string' ? store
    : plain(store) || typeof store === 'object' ? store?.dir : undefined;
  check(typeof directory === 'string' && directory.length > 0,
    label + ' must be an existing store or a store directory path');
  const root = resolve(directory);
  check(!fs.lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink(),
    label + ' must not be a symlink: ' + root);
  check(privateEntry(root, true), label + ' is not an owner-only 0700 directory: ' + root);
  check(fs.realpathSync.native(root) === root, label + ' must not be reached through a symlink: ' + root);
  return root;
}

// Bound every physical read before invoking the store's full semantic replay.
function readPrefix(root) {
  let checkpoint = 0;
  let slots = 0;
  for (const name of fs.readdirSync(root)) {
    const match = /^(checkpoint|change)-([0-9]+)$/.exec(name);
    if (!match) continue;
    const number = Number(match[2]);
    check(number > 0 && number <= MAX_SLOTS && String(number) === match[2],
      'Backup source has an invalid slot number or exceeds the slot limit');
    if (match[1] === 'checkpoint') checkpoint = Math.max(checkpoint, number);
    else slots = Math.max(slots, number);
  }
  // compact() always leaves the newest change outside the checkpoint.
  check(!checkpoint || slots > checkpoint, 'Backup source is missing its checkpoint tail');
  const entries = [];
  let bytes = 0;
  function collect(name, limit) {
    const directory = join(root, name);
    check(privateEntry(directory, true), 'Backup source has a missing or non-dense change slot: ' + name);
    const raw = readPrivateFile(join(directory, 'entry'), limit);
    bytes += Buffer.byteLength(raw);
    check(bytes <= MAX_TOTAL_BYTES, 'Backup source exceeds its total byte limit');
    check(raw.length > 64 && SHA256.test(raw.slice(0, 64)), 'Backup slot is truncated: ' + name);
    check(raw.slice(0, 64) === digest(raw.slice(64)), 'Backup slot failed its digest check: ' + name);
    entries.push({ name, raw });
  }
  if (checkpoint) collect('checkpoint-' + checkpoint, MAX_CHECKPOINT_BYTES);
  for (let n = checkpoint + 1; n <= slots; n++) collect('change-' + n, MAX_CHANGE_BYTES);

  const state = openStore(root, { openMode: 'existing' }).snapshot();
  check(state.slots === slots && state.checkpoint === (checkpoint || null) && state.bytes === bytes,
    'Store changed during backup verification');
  return { entries, slots, checkpoint, bytes };
}

function manifestFor({ entries, slots, checkpoint, bytes }) {
  const digests = entries.map(({ raw }) => raw.slice(0, 64));
  if (!checkpoint) {
    return { schemaVersion: 1, slots, bytes, digests, digest: digest(JSON.stringify([1, slots, digests])) };
  }
  return { schemaVersion: 2, slots, bytes, checkpoint, digests,
    digest: digest(JSON.stringify([2, slots, bytes, checkpoint, digests])) };
}

// Offline operation trusts root and the caller. Walk from the root so each
// name is protected before looking up its child. A sticky system temp root
// protects existing trusted children, but cannot reserve an absent target.
function sameEntry(a, b) {
  return a === b || Boolean(a && b && a.dev === b.dev && a.ino === b.ino &&
    a.uid === b.uid && a.mode === b.mode);
}

function protectedParents(parent, expected) {
  const paths = [];
  for (let path = parent; ; path = dirname(path)) {
    paths.push(path);
    if (path === dirname(path)) break;
  }
  return paths.reverse().map((path, i) => {
    const stat = fs.lstatSync(path, { bigint: true });
    const systemTemp = path !== parent && stat.uid === 0n &&
      (path === '/tmp' || path === '/private/tmp' || path === '/var/tmp' || path === '/private/var/tmp') &&
      (stat.mode & 0o1000n) !== 0n;
    check(stat.isDirectory() && (stat.uid === 0n || stat.uid === BigInt(process.getuid())) &&
      ((stat.mode & 0o022n) === 0n || systemTemp), 'Unsafe backup destination parent or symlink: ' + path);
    check(!expected || sameEntry(stat, expected[i]), 'Backup destination ancestor changed: ' + path);
    return stat;
  });
}

/**
 * Validate a destination before staging and again before publication. Accepts an absent path or an existing
 * empty owner-only real directory; refuses a symlink, a nonempty directory, a
 * non-directory, and any path overlapping the source.
 */
function freshDirectory(destination, source, label, expected) {
  check(typeof destination === 'string' && destination.length > 0,
    label + ' must be a destination directory path');
  const target = resolve(destination);
  check(target !== source && !target.startsWith(source + '/') && !source.startsWith(target + '/'),
    label + ' must not overlap the source directory: ' + target);
  const parent = dirname(target);
  const parents = protectedParents(parent, expected?.parents);
  check(fs.realpathSync.native(parent) === parent, label + ' parent must not be a symlink: ' + parent);
  const stat = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
  check(!expected || sameEntry(stat, expected.stat), 'Backup destination changed: ' + target);
  if (stat) {
    check(!stat.isSymbolicLink(), label + ' must not be a symlink: ' + target);
    check(stat.isDirectory(), label + ' exists and is not a directory: ' + target);
    check(privateEntry(target, true), label + ' is not an owner-only 0700 directory: ' + target);
    check(fs.realpathSync.native(target) === target, label + ' must not be reached through a symlink: ' + target);
    check(fs.readdirSync(target).length === 0, label + ' is not empty, refusing to overwrite: ' + target);
  }
  return { target, parents, stat };
}

function writePrivateFile(path, bytes, created) {
  const fd = fs.openSync(path, 'wx', 0o600);
  try {
    created.push([path, fs.fstatSync(fd, { bigint: true })]);
    fs.writeFileSync(fd, bytes);
    fs.fchmodSync(fd, 0o600);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Publish only after replaying the exact captured bytes in a private sibling.
function publish(root, dest, prefix, manifest, label) {
  const destination = freshDirectory(dest, root, label);
  const { target, parents } = destination;
  const parent = dirname(target);
  const stage = fs.mkdtempSync(join(parent, '.stage-backup-'));
  const created = [];
  const stageFd = fs.openSync(stage, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  let published = false;
  function verifyStage() {
    protectedParents(parent, parents);
    check(created.length > 0, 'Unknown backup staging directory');
    // Check directories before their children. The open descriptor keeps
    // the original stage inode live until publication or cleanup finishes.
    for (const [path, stat] of created) {
      check(sameEntry(fs.lstatSync(path, { bigint: true }), stat) &&
        privateEntry(path, stat.isDirectory()), 'Backup staging entry changed');
    }
  }
  try {
    fs.fchmodSync(stageFd, 0o700);
    created.push([stage, fs.fstatSync(stageFd, { bigint: true })]);
    verifyStage();
    fs.fsyncSync(stageFd);
    for (const { name, raw } of prefix.entries) {
      const directory = join(stage, name);
      fs.mkdirSync(directory, { mode: 0o700 });
      created.push([directory, fs.lstatSync(directory, { bigint: true })]);
      writePrivateFile(join(directory, 'entry'), raw, created);
      syncDirectory(directory, 0o700);
    }
    if (manifest) {
      const path = join(stage, MANIFEST);
      writePrivateFile(path, manifest, created);
      check(readPrivateFile(path, MAX_CHANGE_BYTES) === manifest, 'Backup manifest differs from source');
    }
    syncDirectory(stage);
    const copy = readPrefix(stage);
    check(copy.entries.length === prefix.entries.length &&
      copy.entries.every(({ name, raw }, i) =>
        name === prefix.entries[i].name && raw === prefix.entries[i].raw),
      'Backup copy differs from its source');
    freshDirectory(target, root, label, destination);
    verifyStage();
    fs.renameSync(stage, target);
    published = true;
    protectedParents(parent, parents);
    check(sameEntry(fs.lstatSync(target, { bigint: true }), created[0][1]), 'Published directory changed');
    syncDirectory(parent);
    return target;
  } finally {
    try {
      if (!published) {
        // Unexpected entries survive and prevent removal of their directory.
        verifyStage();
        for (const [path, stat] of created.reverse()) {
          if (stat.isDirectory()) fs.rmdirSync(path);
          else fs.unlinkSync(path);
        }
      }
    } finally {
      fs.closeSync(stageFd);
    }
  }
}

export function backup(source, dest) {
  const root = rootOf(source, 'backup source');
  const prefix = readPrefix(root);
  const { slots, bytes } = prefix;
  const manifest = manifestFor(prefix);
  const target = publish(root, dest, prefix, JSON.stringify(manifest), 'backup destination');
  return Object.freeze({
    source: root, dest: target, slots, bytes, digest: manifest.digest, verified: true,
  });
}

export function restore(source, dest) {
  const root = rootOf(source, 'restore source');
  const prefix = readPrefix(root);
  const { slots, bytes } = prefix;
  const expected = manifestFor(prefix);
  const { digests } = expected;
  const manifest = JSON.parse(readPrivateFile(join(root, MANIFEST), MAX_CHANGE_BYTES));
  check(plain(manifest) && manifest.schemaVersion === expected.schemaVersion &&
    manifest.checkpoint === expected.checkpoint,
    'Backup manifest has an unsupported schema version');
  check(natural(manifest.slots) && manifest.slots === slots,
    'Backup manifest slot count does not match the copied slots');
  check(natural(manifest.bytes) && manifest.bytes === bytes,
    'Backup manifest byte count does not match the copied slots');
  check(Array.isArray(manifest.digests) && manifest.digests.length === digests.length &&
    manifest.digests.every((value, index) => value === digests[index]),
    'Backup manifest digests do not match the copied slots');
  check(manifest.digest === expected.digest, 'Backup manifest failed its own checksum');
  const target = publish(root, dest, prefix, null, 'restore destination');
  return Object.freeze({
    source: root, dest: target, slots, bytes, digest: manifest.digest, verified: true,
  });
}
