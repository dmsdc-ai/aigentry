/**
 * A POSIX file model, for characterizing the captured store on Windows.
 *
 * The captured modules rely on things Windows does not have or answers otherwise.
 * On Windows this file stands in for five of them, so every case runs its whole
 * body against the captured logic:
 *   1. a numeric owner (`process.getuid` and the owner in a stat);
 *   2. permission bits;
 *   3. `fchmod` and `fsync` on a directory handle opened for reading;
 *   4. the open flags `O_DIRECTORY` and `O_NOFOLLOW`. They are checked in a step
 *      before the open, so a swap between the two steps is not noticed;
 *   5. the volume id of an open file. It is the one `lstat` gave at the open,
 *      because the host may give another one by handle. Only the backup code asks.
 * On every other host it hands back `node:fs` and the fixture's own path, and
 * models nothing.
 *
 * What a Windows pass under this model does NOT show: that Windows protects
 * these files for their owner, or that a directory entry is durable there. Each
 * stand-in says so in the run's output, on a `compat-platform-model` line (the
 * fifth only if the two ids differ), and `windows-evidence.mjs` counts such passes
 * apart from what the host itself proved.
 *
 * The limits that keep it honest:
 *   - it binds to the captured bytes only, by digest. Any other source meets
 *     the host as it is;
 *   - it changes no global. A scratch copy of the captured module imports this
 *     file where it imported `node:fs`; the fixture itself is never written;
 *   - it answers only for paths below directories this run made;
 *   - it asks the host first, and stands in for one refusal only: `EPERM` on a
 *     directory handle. Every other error is thrown on, and every answer is
 *     kept in `hostAnswers`, so a refusal can still be asserted as one;
 *   - an owner is recorded when this run makes an entry. An entry it did not
 *     make through here belongs to nobody, and the store refuses it;
 *   - an entry nobody gave a mode keeps the host's mode, which the store refuses.
 *
 * Two known limits: the owner and mode of a deleted entry stay in memory until the
 * process ends, and the scratch copy of the captured modules stays on disk if the
 * process is killed.
 */
import { createHash } from 'node:crypto';
import hostFs from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import hostProcess from 'node:process';
import { pathToFileURL } from 'node:url';

export const MODELLED = hostProcess.platform === 'win32';

/** SHA-256 of the captured modules this model may stand under, with LF line endings. */
const CAPTURED = new Set([
  '2258f71321f49a1772d3fb8f9ef4f2dd2f032755cd70257311fb8fb89c17b79e', // modules/tasks/store.mjs
  'a4ce7937cfcfe0af3030e133751919e0bb05604e7ab4d980fe028f7396c290c8', // apps/server/store-api.mjs
  'cc093d50754a57d43b9b40adc7f60a7d2b762aa0532ed2f44403697f5e137e52', // modules/recovery/backup.mjs
]);
/** The one line replaced in a scratch copy. A caller may name other lines. */
const SWAPS = [
  ["import * as fs from 'node:fs';", `import { fs, process } from ${JSON.stringify(import.meta.url)};`],
];

// Modelled users. None is zero: Windows reports owner 0 for every file, and the
// captured backup code trusts owner 0 as root.
const RUN_USER = 1000;
const OTHER_USER = 1001;
const NOBODY = 65534;
let actor = RUN_USER;
// Windows has neither flag, so the captured `O_RDONLY | O_DIRECTORY | O_NOFOLLOW`
// would silently become 0 and drop both guards. `openSync` below enforces them.
const O_DIRECTORY = hostFs.constants.O_DIRECTORY ?? 0x400000;
const O_NOFOLLOW = hostFs.constants.O_NOFOLLOW ?? 0x800000;

const roots = [];          // real paths of the private directories this run made
const owners = new Map();  // file id -> the modelled user who made it; an id survives a rename
const modes = new Map();   // file id -> permission bits
const handles = new Map(); // open handle -> { id, dev, directory }

/** What the host answered to each fchmod and fsync made through this file, in order. */
export const hostAnswers = [];

const MODE_LIMIT = 'the mode is kept per file id and returned by stat; the host enforces nothing';
const reported = new Set();
/** One machine-readable line per limitation, printed when the host shows it. */
export function report(operation, native, model) {
  if (reported.has(operation)) return;
  reported.add(operation);
  console.log(`compat-platform-model ${JSON.stringify({ host: hostProcess.platform, operation, native, model })}`);
}

const idOf = path => hostFs.lstatSync(path, { bigint: true }).ino;

function governed(path) {
  const at = resolve(path);
  return roots.some(root => at === root || at.startsWith(root + sep));
}

/** This run just made an entry: keep who made it, and the mode if one was given. */
function record(path, mode) {
  const id = idOf(path);
  owners.set(id, actor);
  if (typeof mode === 'number') modes.set(id, mode);
}

/** Put the recorded owner, and the mode if one was ever given, into a host stat. */
function withModel(stat, id) {
  const big = typeof stat.mode === 'bigint';
  const owner = owners.get(id) ?? NOBODY;
  stat.uid = big ? BigInt(owner) : owner;
  const mode = modes.get(id);
  if (mode !== undefined) {
    stat.mode = big ? (stat.mode & ~0o7777n) | BigInt(mode) : (stat.mode & ~0o7777) | mode;
  }
  return stat;
}

/** Let the host act; accept its refusal only where this model stands in for it. */
function askHost(operation, entry, act, model) {
  let answer = 'accepted';
  try {
    act();
  } catch (error) {
    if (!entry.directory || error.code !== 'EPERM') throw error;
    answer = error.code;
    report(`${operation} on a directory handle`, answer, model);
  }
  hostAnswers.push({ operation, directory: entry.directory, answer });
}

function openRefusal(code, path) {
  return Object.assign(new Error(`${code}: open '${path}'`), { code, syscall: 'open', path });
}

function lstatSync(path, options) {
  const stat = hostFs.lstatSync(path, options);
  return stat && governed(path) ? withModel(stat, idOf(path)) : stat;
}

function statSync(path, options) {
  const stat = hostFs.statSync(path, options);
  if (!stat) return stat;
  const target = hostFs.realpathSync.native(path);
  return governed(target) ? withModel(stat, idOf(target)) : stat;
}

function mkdtempSync(prefix, options) {
  const made = hostFs.mkdtempSync(prefix, options);
  const root = hostFs.realpathSync.native(made);
  roots.push(root);
  record(root, 0o700);
  return made;
}

function mkdirSync(path, options) {
  const made = hostFs.mkdirSync(path, options);
  // A recursive call that found the directory there made nothing, so it owns nothing.
  const created = !options?.recursive || made !== undefined;
  if (created && governed(path)) record(path, options?.mode);
  return made;
}

function symlinkSync(target, path, type) {
  hostFs.symlinkSync(target, path, type);
  if (governed(path)) record(path);
}

/** A copy belongs to whoever makes it. A copy onto something already there claims nothing. */
function cpSync(from, to, options) {
  const isNew = !hostFs.existsSync(to);
  hostFs.cpSync(from, to, options);
  if (!isNew || !governed(to)) return;
  record(to);
  if (!hostFs.lstatSync(to).isDirectory()) return;
  for (const name of hostFs.readdirSync(to, { recursive: true })) record(join(to, name));
}

function chmodSync(path, mode) {
  hostFs.chmodSync(path, mode);
  const target = hostFs.realpathSync.native(path);
  if (governed(target)) modes.set(idOf(target), mode);
}

function openSync(path, flags, mode) {
  let hostFlags = flags;
  if (typeof flags === 'number') {
    if (flags & O_NOFOLLOW && hostFs.lstatSync(path).isSymbolicLink()) throw openRefusal('ELOOP', path);
    if (flags & O_DIRECTORY && !hostFs.statSync(path).isDirectory()) throw openRefusal('ENOTDIR', path);
    hostFlags = flags & ~(O_DIRECTORY | O_NOFOLLOW);
  }
  const handle = hostFs.openSync(path, hostFlags, mode);
  if (governed(path)) {
    const { ino: id, dev } = hostFs.lstatSync(path, { bigint: true });
    // `wx` succeeds only by creating the file, so its owner and mode are known.
    if (flags === 'wx') record(path, mode);
    handles.set(handle, { id, dev, directory: hostFs.lstatSync(path).isDirectory() });
  }
  return handle;
}

function closeSync(handle) {
  handles.delete(handle);
  hostFs.closeSync(handle);
}

function fchmodSync(handle, mode) {
  const entry = handles.get(handle);
  if (!entry) return hostFs.fchmodSync(handle, mode);
  askHost('fchmod', entry, () => hostFs.fchmodSync(handle, mode), MODE_LIMIT);
  modes.set(entry.id, mode);
}

function fstatSync(handle, options) {
  const stat = hostFs.fstatSync(handle, options);
  const entry = handles.get(handle);
  if (!entry) return stat;
  const { ino, dev } = hostFs.fstatSync(handle, { bigint: true });
  if (ino !== entry.id) throw new Error('the open handle does not have the file id it was opened with');
  if (dev !== entry.dev) {
    report('volume id by handle and by path', 'they differ for one file', 'the volume id is the one lstat gives');
  }
  stat.dev = typeof stat.dev === 'bigint' ? entry.dev : Number(entry.dev);
  return withModel(stat, entry.id);
}

function fsyncSync(handle) {
  const entry = handles.get(handle);
  if (!entry) return hostFs.fsyncSync(handle);
  askHost('fsync', entry, () => hostFs.fsyncSync(handle),
    'the order of calls is kept; durability of the directory entry is not shown');
}

/** `node:fs`, or on Windows the same functions with owner and mode modelled. */
export const fs = MODELLED ? {
  __proto__: hostFs,
  constants: { ...hostFs.constants, O_DIRECTORY, O_NOFOLLOW },
  chmodSync, closeSync, cpSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  statSync, symlinkSync,
} : hostFs;

export const getuid = () => (MODELLED ? actor : hostProcess.getuid());

/** Run `act` as a second modelled user, so that a case can meet a foreign owner. */
export function asOtherUser(act) {
  if (!MODELLED) throw new Error('there is no second user without the model');
  actor = OTHER_USER;
  try {
    return act();
  } finally {
    actor = RUN_USER;
  }
}

// The one member of `process` the captured modules use. Bound by name in the scratch copy.
const capturedProcess = Object.freeze({ getuid });
export { capturedProcess as process };

/** Whether a file holds captured bytes. When it does not, the run says so. */
export function isCaptured(file) {
  const text = hostFs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
  const captured = CAPTURED.has(createHash('sha256').update(text).digest('hex'));
  if (!captured) report(`bind ${basename(file)}`, 'not the captured bytes', 'none: this source runs on the host as it is');
  return captured;
}

/** The captured text with each named line replaced, or null when these are not the captured bytes. */
function boundText(file, swaps = SWAPS) {
  if (!isCaptured(file)) return null;
  return swaps.reduce((text, [from, to]) => {
    const parts = text.split(from);
    if (parts.length !== 2) throw new Error(`${basename(file)}: expected exactly one ${from}`);
    return parts.join(to);
  }, hostFs.readFileSync(file, 'utf8'));
}

/** Bind a scratch copy in place. Does nothing off Windows; never writes outside this run's directories. */
export function bindScratchCopy(file) {
  if (!MODELLED) return;
  if (!governed(file)) throw new Error(`${basename(file)}: only a scratch copy made by this run may be bound`);
  const text = boundText(file);
  if (text !== null) hostFs.writeFileSync(file, text);
}

/**
 * A function from relative path to import URL, for captured modules under `root`
 * that import each other: their own paths, or on Windows scratch copies with
 * `bound` files bound to the model and `beside` files copied as they are. If any
 * `bound` file is not the captured bytes, all of them stay where they are.
 */
export function capturedTree(root, bound, beside = [], swaps = SWAPS) {
  const texts = MODELLED ? bound.map(rel => boundText(join(root, rel), swaps)) : [];
  if (texts.length === 0 || texts.includes(null)) return rel => pathToFileURL(join(root, rel)).href;
  const directory = hostFs.mkdtempSync(join(tmpdir(), 'compat-captured-'));
  hostProcess.on('exit', () => hostFs.rmSync(directory, { recursive: true, force: true }));
  const copy = (rel, content) => {
    hostFs.mkdirSync(dirname(join(directory, rel)), { recursive: true });
    hostFs.writeFileSync(join(directory, rel), content);
  };
  bound.forEach((rel, index) => copy(rel, texts[index]));
  beside.forEach(rel => copy(rel, hostFs.readFileSync(join(root, rel))));
  return rel => pathToFileURL(join(directory, rel)).href;
}

/** The URL of one captured module that loads without its neighbours. */
export const capturedUrl = file => capturedTree(dirname(file), [basename(file)])(basename(file));

if (MODELLED) {
  // Prove the host lacks what is about to be modelled. If it ever gains it, the
  // model would hide a real answer, so loading it fails and it must be removed.
  const probe = hostFs.mkdtempSync(join(tmpdir(), 'compat-probe-'));
  const asked = [0o700, 0o755];
  const kept = asked.map((mode) => {
    hostFs.chmodSync(probe, mode);
    return hostFs.statSync(probe).mode & 0o7777;
  });
  hostFs.rmdirSync(probe);
  if (typeof hostProcess.getuid === 'function' || asked.every((mode, index) => mode === kept[index])) {
    throw new Error('this host has a numeric owner or keeps permission bits: remove the model, do not mask the host');
  }
  report('process.getuid', typeof hostProcess.getuid,
    'the owner is recorded when this run makes an entry; the real owner is not consulted');
  report('open flags O_DIRECTORY, O_NOFOLLOW',
    [hostFs.constants.O_DIRECTORY, hostFs.constants.O_NOFOLLOW].map(flag => typeof flag).join(', '),
    'both are checked in a step before the open; a swap in between is not noticed');
  report('chmod 0700, 0755', kept.map(mode => mode.toString(8).padStart(4, '0')).join(', '), MODE_LIMIT);
}
