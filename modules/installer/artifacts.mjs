/**
 * Local trusted artifact store for the aigentry installer. Node >=18, ESM, core modules only.
 *
 *   import { loadIndex, entriesFor, verifyArtifact, copyTree } from './artifacts.mjs';
 *
 * Model: an artifact root is a *local* directory that was placed there by a trusted,
 * out-of-band process (a vendored release drop, an operator copy). This module never
 * downloads anything: there is no network client here, `node:https` is not imported and
 * no URL is ever opened. An artifact is a plain directory tree holding an unpacked
 * package, named in `index.json`, and it is trusted only once its recomputed content
 * digest equals the digest the index declares.
 *
 *   <root>/index.json              { schema, artifacts: [ { pkg, version, path, digest } ] }
 *   <root>/<path>/package.json     the unpacked package tree
 *
 * The digest is taken over the tree itself - every relative path, its kind, its size and
 * the sha256 of its bytes - so a copy can be proven byte-for-byte equal to its source by
 * recomputing one hash. Symlinks, device nodes, hard-linked files and anything outside the
 * declared size/count/depth caps are refused rather than copied: an artifact is data, and
 * nothing in it is ever executed, required or imported by this module.
 *
 * Nothing here spawns a process, builds a command string or interpolates a path into a
 * shell: every filesystem operation goes through `node:fs` with an explicit path argument.
 */
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve, sep } from 'node:path';

export const INDEX_SCHEMA = 'aigentry.artifacts/v1';
export const INDEX_FILE = 'index.json';

/**
 * The roots an assembled aigentry package must carry. `apps` is included when it exists
 * (it holds the optional local UI runtime, apps/server/main.mjs); the other four are
 * required, because the CLI cannot load without bin/, lib/, modules/ and shared/.
 *
 * the shipped-set rule: `lib/` joined this list when the product entry was re-homed onto main's layout
 * (`bin/aigentry.js` + `lib/*.js`). Without it, an installed, relocated or sealed copy
 * assembled from these roots has no `lib/` and the entry cannot load at all.
 * `package.json`'s own `files` already lists it. This is the single source for the list:
 * read it from here rather than restating it.
 */
export const PACKAGE_ROOTS = Object.freeze(['bin', 'lib', 'modules', 'shared', 'apps']);
export const REQUIRED_PACKAGE_ROOTS = Object.freeze(['bin', 'lib', 'modules', 'shared']);

const MAX_INDEX_BYTES = 1024 * 1024;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_ENTRIES = 20_000;
const MAX_DEPTH = 32;
const PKG_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
export const isPackageName = (value) => typeof value === 'string' && PKG_RE.test(value);
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
/** Index-declared path segments are operator-authored and held to the stricter shape. */
const PATH_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]*$/;
/**
 * Entry names inside an artifact tree. A package legitimately ships dotfiles (.npmignore,
 * .eslintrc), so a leading dot is allowed - but `.` and `..` never are, and neither is a
 * separator, a NUL or anything else outside this set.
 */
const ENTRY_NAME_RE = /^(?!\.{1,2}$)[A-Za-z0-9._@~+-]{1,255}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

/** A refusal from the artifact store. Carries a reason that is safe to print. */
export class ArtifactError extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'ArtifactError';
    this.reason = reason;
  }
}

function check(condition, reason) {
  if (!condition) throw new ArtifactError(reason);
}

const isPlainObject = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** A relative artifact path: no absolute root, no `..`, no empty or exotic segment. */
export function validRelativePath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return false;
  const segments = value.split('/');
  if (segments.length > MAX_DEPTH) return false;
  return segments.every((segment) => PATH_SEGMENT_RE.test(segment));
}

// ── index ───────────────────────────────────────────────────────────────────

/**
 * Load and validate `<root>/index.json`. Fails fast on a malformed index: an installer
 * that cannot read its contract must not guess what the operator meant.
 * @returns {{root:string, file:string, artifacts:Array<{pkg:string,version:string,path:string,digest:string}>}}
 */
export function loadIndex(artifactRoot) {
  check(typeof artifactRoot === 'string' && artifactRoot.length > 0,
    'no artifact root was given');
  const root = resolve(artifactRoot);
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  check(Boolean(stat), 'the artifact root does not exist');
  check(!stat.isSymbolicLink(), 'the artifact root is a symlink');
  check(stat.isDirectory(), 'the artifact root is not a directory');

  const file = join(root, INDEX_FILE);
  const indexStat = fs.lstatSync(file, { throwIfNoEntry: false });
  check(Boolean(indexStat) && indexStat.isFile(), `the artifact root has no ${INDEX_FILE}`);
  check(indexStat.size <= MAX_INDEX_BYTES, `${INDEX_FILE} is larger than the ${MAX_INDEX_BYTES}-byte cap`);

  let index;
  try {
    index = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new ArtifactError(`${INDEX_FILE} is not valid JSON`);
  }
  check(isPlainObject(index), `${INDEX_FILE} is not a JSON object`);
  check(index.schema === INDEX_SCHEMA,
    `${INDEX_FILE} has schema '${index.schema}', expected '${INDEX_SCHEMA}'`);
  check(Array.isArray(index.artifacts) && index.artifacts.length > 0,
    `${INDEX_FILE} declares no artifacts`);
  check(index.artifacts.length <= MAX_ENTRIES, `${INDEX_FILE} declares too many artifacts`);

  const seen = new Set();
  const artifacts = index.artifacts.map((entry) => {
    check(isPlainObject(entry), `${INDEX_FILE} holds an artifact that is not an object`);
    check(isPackageName(entry.pkg),
      `${INDEX_FILE} holds an artifact with an invalid package name`);
    check(typeof entry.version === 'string' && VERSION_RE.test(entry.version),
      `${INDEX_FILE} holds an artifact with an invalid version for ${entry.pkg}`);
    check(validRelativePath(entry.path),
      `${INDEX_FILE} holds an artifact with an unsafe path for ${entry.pkg}`);
    check(typeof entry.digest === 'string' && SHA256_RE.test(entry.digest),
      `${INDEX_FILE} holds an artifact with an invalid digest for ${entry.pkg}`);
    const key = `${entry.pkg}@${entry.version}`;
    check(!seen.has(key), `${INDEX_FILE} declares ${key} twice`);
    seen.add(key);
    return Object.freeze({
      pkg: entry.pkg,
      version: entry.version,
      path: entry.path,
      digest: entry.digest,
      root: join(root, ...entry.path.split('/'))
    });
  });

  return Object.freeze({ root, file, artifacts: Object.freeze(artifacts) });
}

/** Every declared artifact for one package, in index order. */
export function entriesFor(index, pkg) {
  return index.artifacts.filter((entry) => entry.pkg === pkg);
}

// ── tree digest (pure read) ─────────────────────────────────────────────────

/**
 * Deterministic content digest of a directory tree.
 *
 * The hash covers, for every entry in sorted relative-path order, the path, its kind
 * (`d` directory · `f` file · `x` executable file), its byte size and the sha256 of its
 * bytes. Only the executable bit of a file is significant, so a tree copied with this
 * module's own permission policy digests identically to its source while a changed byte,
 * a renamed file, a lost executable bit or an extra entry all change the digest.
 *
 * Refuses anything that is not a directory or a private regular file: a symlink, a socket,
 * a device node or a hard-linked file is a refusal, never a silently skipped entry.
 * @returns {{digest:string, files:number, directories:number, bytes:number}}
 */
export function digestTree(treeRoot) {
  return measureTree(treeRoot, false);
}

// History and diagnostics can still hash archived bytes. Only managed moves and
// copies enforce the retirement policy, within the same bounded, link-free walk.
export function digestManagedTree(treeRoot) {
  return measureTree(treeRoot, true);
}

export function insideArchivedTerminal(path) {
  const normalized = path.split(sep).map(part => part.replace(/[. ]+$/, '')).join('/');
  return /(?:^|\/)node_modules\/@dmsdc-ai\/aterm(?:\/|$)/i.test(normalized);
}

function measureTree(treeRoot, managed) {
  const root = resolve(treeRoot);
  if (managed) {
    check(!insideArchivedTerminal(root), 'cannot manage an archived aterm tree');
    check(fs.realpathSync.native(root) === root, 'managed tree reached through a link');
  }
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  check(Boolean(stat), 'the artifact tree does not exist');
  check(!stat.isSymbolicLink(), 'the artifact tree is a symlink');
  check(stat.isDirectory(), 'the artifact tree is not a directory');

  const hash = createHash('sha256');
  const counters = { files: 0, directories: 0, bytes: 0 };

  const walk = (current, relative, depth) => {
    check(depth <= MAX_DEPTH, 'the artifact tree is nested deeper than the depth cap');
    for (const name of fs.readdirSync(current).sort()) {
      check(ENTRY_NAME_RE.test(name), `the artifact tree holds an unsafe entry name: ${name}`);
      const full = join(current, name);
      const rel = relative ? `${relative}/${name}` : name;
      const entry = fs.lstatSync(full);
      check(!entry.isSymbolicLink(), `the artifact tree holds a symlink: ${rel}`);
      if (entry.isDirectory()) {
        check(!managed || !insideArchivedTerminal(full), 'nested archived aterm directory');
        counters.directories += 1;
        check(counters.directories + counters.files <= MAX_ENTRIES,
          'the artifact tree holds more entries than the entry cap');
        hash.update(`${rel}\u0000d\u0000\u0000\n`);
        walk(full, rel, depth + 1);
        continue;
      }
      check(entry.isFile(), `the artifact tree holds a special file: ${rel}`);
      check(entry.nlink === 1, `the artifact tree holds a hard-linked file: ${rel}`);
      check(entry.size <= MAX_FILE_BYTES, `the artifact tree holds a file above the size cap: ${rel}`);
      counters.files += 1;
      counters.bytes += entry.size;
      check(counters.bytes <= MAX_TOTAL_BYTES, 'the artifact tree exceeds its total byte cap');
      check(counters.directories + counters.files <= MAX_ENTRIES,
        'the artifact tree holds more entries than the entry cap');
      const kind = (entry.mode & 0o100) ? 'x' : 'f';
      hash.update(`${rel}\u0000${kind}\u0000${entry.size}\u0000`);
      const bytes = fs.readFileSync(full);
      if (managed && name.toLowerCase().replace(/\.+$/, '') === 'package.json') {
        // Non-package fixture data can have this filename too.
        let metadata;
        try { metadata = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); }
        catch (error) { if (!(error instanceof SyntaxError)) throw error; }
        check(metadata?.name !== '@dmsdc-ai/aterm', 'nested archived aterm package');
      }
      hash.update(createHash('sha256').update(bytes).digest('hex'));
      hash.update('\n');
    }
  };

  walk(root, '', 1);
  return Object.freeze({ digest: hash.digest('hex'), ...counters });
}

/**
 * Trust one declared artifact: its tree must exist, carry a package.json whose name and
 * version are exactly what the index declares, and digest to the declared digest.
 * @returns {{entry:object, digest:string, files:number, directories:number, bytes:number}}
 */
export function verifyArtifact(entry) {
  const measured = digestManagedTree(entry.root);
  check(measured.digest === entry.digest,
    `${entry.pkg}@${entry.version} failed its content digest check`);

  const manifestFile = join(entry.root, 'package.json');
  check(Boolean(fs.lstatSync(manifestFile, { throwIfNoEntry: false })?.isFile()),
    `${entry.pkg}@${entry.version} has no package.json`);
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  } catch {
    throw new ArtifactError(`${entry.pkg}@${entry.version} has a package.json that is not valid JSON`);
  }
  check(isPlainObject(manifest), `${entry.pkg}@${entry.version} has a package.json that is not an object`);
  check(manifest.name === entry.pkg,
    `${entry.pkg}@${entry.version} declares package name '${manifest.name}'`);
  check(manifest.version === entry.version,
    `${entry.pkg}@${entry.version} declares version '${manifest.version}'`);

  return Object.freeze({ entry, ...measured });
}

// ── copying (never a shell, never an archive tool) ──────────────────────────

/**
 * Copy a verified tree into a destination that must not exist yet.
 *
 * Written with explicit modes and no inherited permission: directories 0700, files 0600,
 * and 0700 only for a file that was executable in the source. Private by default is the
 * least privilege an installed tree needs under an operator-owned prefix. Every file is
 * fsynced and so is every directory, so a crash cannot leave a half-visible tree behind.
 * @returns {{digest:string, files:number, directories:number, bytes:number}} of the copy
 */
export function copyTree(source, destination) {
  const from = resolve(source);
  const to = resolve(destination);
  check(to !== from && !to.startsWith(from + sep) && !from.startsWith(to + sep),
    'the copy destination overlaps its source');
  check(!fs.lstatSync(to, { throwIfNoEntry: false }), 'the copy destination already exists');

  const copyInto = (currentFrom, currentTo) => {
    fs.mkdirSync(currentTo, { mode: 0o700 });
    for (const name of fs.readdirSync(currentFrom).sort()) {
      const sourceEntry = join(currentFrom, name);
      const targetEntry = join(currentTo, name);
      check(ENTRY_NAME_RE.test(name), `refusing to copy an unsafe entry name: ${name}`);
      const entry = fs.lstatSync(sourceEntry);
      check(!entry.isSymbolicLink(), `refusing to copy a symlink: ${name}`);
      if (entry.isDirectory()) {
        copyInto(sourceEntry, targetEntry);
        continue;
      }
      check(entry.isFile(), `refusing to copy a special file: ${name}`);
      const mode = (entry.mode & 0o100) ? 0o700 : 0o600;
      const fd = fs.openSync(targetEntry, 'wx', mode);
      try {
        fs.writeFileSync(fd, fs.readFileSync(sourceEntry));
        fs.fchmodSync(fd, mode);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
    syncDirectory(currentTo);
  };

  copyInto(from, to);
  return digestTree(to);
}

/** fsync one directory so its entries are durable. Never follows a symlink. */
export function syncDirectory(directory) {
  const fd = fs.openSync(directory,
    fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    fs.fchmodSync(fd, 0o700);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Assemble this package's own roots into a destination directory: package.json plus
 * bin/, modules/, shared/ and apps/ when it exists. This is what makes an installed or
 * staged copy of the meta package complete - the CLI needs bin/ and shared/, every verb
 * that delegates needs modules/, and `start` needs apps/ for the local UI runtime.
 * @returns {{dest:string, roots:string[], missing:string[], digest:string}}
 */
export function assemblePackage(packageRoot, destination) {
  const from = resolve(packageRoot);
  const to = resolve(destination);
  check(Boolean(fs.lstatSync(join(from, 'package.json'), { throwIfNoEntry: false })?.isFile()),
    'the package root has no package.json');
  for (const name of REQUIRED_PACKAGE_ROOTS) {
    check(Boolean(fs.lstatSync(join(from, name), { throwIfNoEntry: false })?.isDirectory()),
      `the package root has no ${name}/ directory`);
  }
  check(!fs.lstatSync(to, { throwIfNoEntry: false }), 'the assembly destination already exists');

  fs.mkdirSync(to, { mode: 0o700, recursive: false });
  const included = [];
  const missing = [];
  for (const name of PACKAGE_ROOTS) {
    if (fs.lstatSync(join(from, name), { throwIfNoEntry: false })?.isDirectory()) {
      copyTree(join(from, name), join(to, name));
      included.push(name);
    } else {
      missing.push(name);
    }
  }
  const fd = fs.openSync(join(to, 'package.json'), 'wx', 0o600);
  try {
    fs.writeFileSync(fd, fs.readFileSync(join(from, 'package.json')));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  syncDirectory(to);
  return Object.freeze({
    dest: to,
    roots: Object.freeze(included),
    missing: Object.freeze(missing),
    digest: digestTree(to).digest
  });
}
