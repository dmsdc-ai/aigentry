/**
 * A private directory that the captured backup code sees as the whole disk.
 *
 * `backup.mjs` refuses a destination unless every parent, up to the top of the
 * disk, has a trusted owner and is closed to other writers. Windows answers
 * neither question, and this suite must not answer them for directories it did
 * not make. So on Windows the captured code is given POSIX paths whose `/` is
 * one private directory made by this run. Its walk ends there, and every entry
 * it judges is one the run made. On every other host this file hands back
 * `node:fs`, the real temp directory and the fixture's own path.
 *
 * What a Windows pass does NOT show: that the real parents of that directory
 * are safe. What the host says about them is measured and printed, not judged.
 * The private directory itself is judged by its real owner and access rules, in
 * the suite's `WIN-NATIVE` cases; `hostPath` gives them its real name.
 *
 * The limits that keep it honest:
 *   - it stands only under the captured bytes. Any other source gets the real
 *     file functions and real paths, never a path from here;
 *   - the functions below are a closed list with no fallback, so a call that is
 *     not listed fails instead of reaching a real path;
 *   - a name Windows would read as a path step is refused, and so is a host
 *     path outside the private directory.
 */
import hostFs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import posix from 'node:path/posix';
import hostProcess from 'node:process';

import { capturedTree, fs as modelFs, isCaptured, MODELLED, report } from './legacy-posix.mjs';

const FILES = ['modules/recovery/backup.mjs', 'modules/tasks/store.mjs'];
const SWAPS = [
  ["import * as fs from 'node:fs';", `import { fs, process } from ${JSON.stringify(import.meta.url)};`],
  // Captured on POSIX and written for its paths: the overlap guard appends '/'.
  ["from 'node:path';", "from 'node:path/posix';"],
];

let top; // the private directory, as the host names it

function toHost(seen) {
  const names = posix.resolve('/', seen).split('/').filter(Boolean);
  if (names.some(name => /[\\:]/.test(name))) throw new Error(`Windows would read this name as a path: ${seen}`);
  return path.join(top, ...names);
}

function toSeen(host) {
  const below = path.relative(top, host);
  if (path.isAbsolute(below) || below.split(path.sep)[0] === '..') {
    throw new Error('a host path lies outside the private directory');
  }
  return posix.join('/', ...below.split(path.sep));
}

const onPath = name => (seen, ...rest) => modelFs[name](toHost(seen), ...rest);
const onPathOrHandle = name => (target, ...rest) =>
  modelFs[name](typeof target === 'number' ? target : toHost(target), ...rest);

const seenFs = {
  constants: modelFs.constants,
  closeSync: modelFs.closeSync,
  fchmodSync: modelFs.fchmodSync,
  fstatSync: modelFs.fstatSync,
  fsyncSync: modelFs.fsyncSync,
  existsSync: onPath('existsSync'),
  lstatSync: onPath('lstatSync'),
  mkdirSync: onPath('mkdirSync'),
  mkdtempSync: (prefix, ...rest) => toSeen(modelFs.mkdtempSync(toHost(prefix), ...rest)),
  openSync: onPath('openSync'),
  readdirSync: onPath('readdirSync'),
  readFileSync: onPathOrHandle('readFileSync'),
  realpathSync: { native: (seen, ...rest) => toSeen(modelFs.realpathSync.native(toHost(seen), ...rest)) },
  renameSync: (from, to) => modelFs.renameSync(toHost(from), toHost(to)),
  rmdirSync: onPath('rmdirSync'),
  rmSync: onPath('rmSync'),
  statSync: onPath('statSync'),
  unlinkSync: onPath('unlinkSync'),
  writeFileSync: onPathOrHandle('writeFileSync'),
};

// Bound by name in the scratch copies of the captured modules.
export { seenFs as fs };
export { process } from './legacy-posix.mjs';

/** Measure what the host says about the real parents. Counts and answers only, never a name. */
function reportParents() {
  const answers = new Set();
  let count = 0;
  for (let at = top; at !== path.dirname(at);) {
    at = path.dirname(at);
    const { uid, mode } = hostFs.lstatSync(at);
    answers.add(`owner ${uid} mode ${(mode & 0o7777).toString(8).padStart(4, '0')}`);
    count += 1;
  }
  report('owner and mode of the real parent directories', `${count} parents: ${[...answers].join(', ')}`,
    'none: the captured code is shown the private directory as / and never sees or judges them');
}

/**
 * What the recovery suite runs on: file functions, the matching `join`, the
 * directory for scratch, and the URL of each captured module under `work`. On
 * Windows also the real path behind a name the captured code sees.
 */
export function privateRoot(work) {
  if (!MODELLED || !FILES.every(rel => isCaptured(path.join(work, rel)))) {
    return {
      fs: hostFs,
      join: path.join,
      scratchRoot: hostFs.realpathSync.native(tmpdir()),
      workModule: capturedTree(work, []),
    };
  }
  top = modelFs.realpathSync.native(modelFs.mkdtempSync(path.join(tmpdir(), 'compat-private-')));
  hostProcess.on('exit', () => hostFs.rmSync(top, { recursive: true, force: true }));
  reportParents();
  return {
    fs: seenFs,
    join: posix.join,
    scratchRoot: '/',
    workModule: capturedTree(work, FILES, [], SWAPS),
    hostPath: toHost,
  };
}
