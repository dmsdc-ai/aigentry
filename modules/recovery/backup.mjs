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

/**
 * The manifest file as it was written. A fault in it is the backup's own, so it
 * is named as such; the original sentence and code stay on the error.
 */
function readManifest(root) {
  try {
    return JSON.parse(readPrivateFile(join(root, MANIFEST), MAX_CHANGE_BYTES));
  } catch (cause) {
    const error = new Error('Backup manifest cannot be read: ' + cause.message, { cause });
    if (cause.code !== undefined) error.code = cause.code;
    throw error;
  }
}

/** Refuse a backup whose manifest does not describe the slots beside it. */
function checkedManifest(root, expected) {
  const { slots, bytes, digests } = expected;
  const manifest = readManifest(root);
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
  return manifest;
}

const factsOf = ({ checkpoint = null, slots, bytes, digests, digest }) =>
  Object.freeze({ checkpoint, slots, bytes, digests: Object.freeze([...digests]), digest });

/**
 * What a store holds now, in the terms a backup of it would put in its
 * manifest, derived from every entry that backup would copy. Reads only, and
 * throws like `backup()` when the directory is not a sound store.
 */
export function inspectStore(source) {
  return factsOf(manifestFor(readPrefix(rootOf(source, 'backup source'))));
}

/**
 * The same facts for a published backup, once its manifest has been checked
 * against its slots. Reads only, and throws like `restore()` when they differ.
 */
export function inspectBackup(source) {
  const root = rootOf(source, 'restore source');
  const expected = manifestFor(readPrefix(root));
  checkedManifest(root, expected);
  return factsOf(expected);
}

/**
 * The source state a caller pinned, copied, or null when it is not one: whole
 * slot and byte counts, optionally the canonical digest `inspectStore()` gave
 * when the window opened, and nothing else. A digest that is stated but
 * malformed voids the whole statement. It never falls back to the counts, which
 * would leave the caller believing that the content had been compared.
 */
export function readPin(state) {
  if (state === null || typeof state !== 'object') return null;
  if (!Object.keys(state).every(key => ['slots', 'bytes', 'digest'].includes(key))) return null;
  const { slots, bytes, digest: content } = state;
  if (!natural(slots) || !natural(bytes)) return null;
  if (!('digest' in state)) return Object.freeze({ slots, bytes });
  return typeof content === 'string' && SHA256.test(content)
    ? Object.freeze({ slots, bytes, digest: content }) : null;
}

/** Do these facts, read from a store or from a copy of it, hold what was pinned? */
export function holdsPin(facts, pin) {
  return facts.slots === pin.slots && facts.bytes === pin.bytes &&
    (pin.digest === undefined || facts.digest === pin.digest);
}

/**
 * What a pinned state says about the original store. The files of a copy cannot
 * say it: a copy of a store that had already lost a change is sound in itself.
 * Counts alone do not show a change of equal size. The names are provisional,
 * like the ones below.
 */
export function completenessOf(pin) {
  if (!pin) return 'not_examined';
  return pin.digest === undefined ? 'counts_pinned' : 'digest_pinned';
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
function publish(root, dest, prefix, manifest, label, hooks) {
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
      // Test-only seam: one call per slot copied into the stage, so a case can
      // ask whether the destination name has appeared yet. It has not.
      if (hooks && typeof hooks.onCopy === 'function') hooks.onCopy(name);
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

/**
 * Read a published copy back and say whether its slots still digest to
 * `expected`. This is what `verified` means: a statement about the bytes in
 * the destination now, not about the checks the copy passed on its way there.
 * A copy that cannot be read at all is not verified either — the answer is
 * `false`, never a thrown error dressed up as a pass.
 */
export function verifyCopy(target, expected) {
  return rereadPublished(target, expected) === null;
}

/**
 * The names of what a copy can have examined. A closed set, and provisional:
 * the user decides the public spelling before release.
 *
 * A side nobody read is named, not scored. `not_examined` is never spelled
 * `false`, which would assert a check that ran and failed, and never folded
 * into a `true`, which would assert a check nobody ran. The two sides are
 * named here; whether what was examined came out right is `verified`, and
 * `reason` says why when it did not. One word cannot do both jobs.
 */
const EXAMINATION = Object.freeze({
  notExamined: 'not_examined',
  sourceSelf: 'source_against_its_own_manifest',
  sourcePinned: 'source_against_the_state_the_window_pinned',
  destinationManifest: 'destination_against_the_manifest_written_with_it',
});

/** What was examined, side by side, frozen with the receipt that carries it. */
const examinationOf = (source, destination) => Object.freeze({ source, destination });

/**
 * The same re-read, answering *why* instead of yes/no. A copy that does not
 * match is not an error to throw: the caller has to be able to see which of
 * its backups is unusable, so the answer is `verified: false` with a reason.
 * The reason is a fixed phrase - no path, no host detail.
 */
function rereadPublished(target, expectedDigest) {
  try {
    if (manifestFor(readPrefix(target)).digest !== expectedDigest) {
      return 'published bytes differ from the manifest on re-read';
    }
    return null;
  } catch {
    return 'published bytes failed their re-read';
  }
}

/** The offline window this copy was taken inside: writes, compaction and
 * reclamation are stopped for its duration, and only the caller holding it
 * can say so. A copy taken without one is not a backup, so it is refused. */
function offlineWindow(options) {
  const window = plain(options) ? options.window : undefined;
  check(typeof window === 'string' && window.length > 0,
    'backup/offline_window_absent: a backup needs the offline window that stops '
    + 'writes, compaction and reclamation; none was supplied');
  return window;
}

/**
 * Three answers, never collapsed into each other: a verified source (null), a
 * source that disagrees with the state the window pinned (refused before any
 * capture), and a source nothing was pinned for (published, but answered
 * `verified: false` with this reason - absence is not success, and is not the
 * same as observed and false). The source's own files cannot establish
 * completeness: a store whose trailing slots are gone is still dense and still
 * copies faithfully, so only a state pinned from outside can say it is whole.
 */
function declaredSourceState(options) {
  const state = plain(options) ? options.sourceState : undefined;
  return plain(state) ? readPin(state) : null;
}

function verifySource(facts, declared) {
  if (declared === null) {
    return 'backup/source_unverified: no source state was pinned by the offline window, '
      + 'so the source could not be verified before the capture';
  }
  check(holdsPin(facts, declared),
    'backup/source_incomplete: the source does not hold the state the offline window '
    + 'pinned, so it cannot be verified and is not captured');
  return null;
}

export function backup(source, dest, options) {
  const window = offlineWindow(options);
  const declared = declaredSourceState(options);
  const root = rootOf(source, 'backup source');
  const prefix = readPrefix(root);
  const manifest = manifestFor(prefix);
  const sourceReason = verifySource(manifest, declared);
  const { slots, bytes } = prefix;
  const target = publish(root, dest, prefix, JSON.stringify(manifest), 'backup destination', options);
  // Test-only seam: the one point at which a post-publication corruption is
  // observable from outside a synchronous call.
  if (plain(options) && typeof options.afterPublish === 'function') options.afterPublish(target);
  const published = rereadPublished(target, manifest.digest);
  // The source reason wins: a destination that re-reads perfectly does not
  // make an unverified source verified.
  const reason = sourceReason ?? published;
  // The external answer names the two operands in their declared form - the
  // labels this function already passes to its own checks - and not the
  // resolved paths. The caller supplied the paths; handing them back puts a
  // private path in an external display for no gain.
  // What was looked at, named rather than summed up. The source side is the
  // state the window pinned, when one was pinned: the manifest alone could
  // not serve, having been computed from the very bytes that were copied.
  const examined = examinationOf(
    declared === null ? EXAMINATION.notExamined : EXAMINATION.sourcePinned,
    EXAMINATION.destinationManifest);
  return Object.freeze({
    source: 'backup source', dest: 'backup destination',
    slots, bytes, digest: manifest.digest,
    verified: reason === null, reason, window, examined,
  });
}

/**
 * The (manifest digest, published target) pair as one opaque value: it binds
 * an answer to what it restored without carrying the private path that
 * identifies the target. A retry recomputes it and compares, which is what
 * re-confirmation means here.
 */
function bindingOf(manifestDigest, target) {
  const stat = fs.lstatSync(target, { bigint: true });
  return digest(JSON.stringify([manifestDigest, String(stat.dev), String(stat.ino)]));
}

export function restore(source, dest, options) {
  const window = offlineWindow(options);
  const root = rootOf(source, 'restore source');
  const prefix = readPrefix(root);
  const { slots, bytes } = prefix;
  const manifest = checkedManifest(root, manifestFor(prefix));
  // No source-verification step of its own: the source here is a published
  // backup, and every element of its manifest is checked above before anything
  // is captured. That shows the copy is the one its manifest describes. It does
  // not show that the original was whole: the manifest was computed from the
  // bytes that were copied.
  const target = publish(root, dest, prefix, null, 'restore destination', options);
  if (plain(options) && typeof options.afterPublish === 'function') options.afterPublish(target);
  // The same measured `verified` as `backup()` - one rule, both functions -
  // over the restored directory this time.
  const reason = rereadPublished(target, manifest.digest);
  return Object.freeze({
    source: 'restore source', dest: 'restore destination',
    slots, bytes, digest: manifest.digest,
    verified: reason === null, reason, window,
    // The source side here is the five checks above: they compare the source
    // with the manifest the source itself implies, which is a true and
    // complete description of it, and a narrower claim than the one word.
    examined: examinationOf(EXAMINATION.sourceSelf, EXAMINATION.destinationManifest),
    // The answer is bound to what it restored: the manifest digest it was
    // checked against and the identity of the directory it published. A retry
    // re-confirms this pair before writing anything.
    binding: bindingOf(manifest.digest, target),
    // Where an answer that cannot be delivered is confirmed. This names the
    // hand-off; it does not perform it, and nothing here claims it happened.
    confirmation: 'G06',
  });
}
