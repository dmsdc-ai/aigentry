#!/usr/bin/env node
// Builds the four archived reader releases that the upgrade and rollback tests start from. They are
// snapshots from development. The word "release" here does not mean that one was ever published.
//
//   node .github/fixtures/readers/stage.mjs <new root>        builds the releases and checks them
//   node .github/fixtures/readers/stage.mjs --check <root>    checks a root that was built before
//
// The root has to be new and outside this checkout. It gets one folder for each release. Only when every
// path and every byte is the approved one, and every folder and file is private to the current user, does
// the tool print one NAME=folder line for each release. In any other case it prints none and exits with 1.
// An unfinished root is left as it is and never reused. Systems other than Linux and macOS are refused
// before anything is read or written.
//
// The archived sources are data. They are copied and compared, never imported or started. There is no
// network access, and importing this file does nothing.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const TOOL = fs.realpathSync(fileURLToPath(import.meta.url));
const HERE = path.dirname(TOOL);
const CHECKOUT = path.resolve(HERE, '../../..');
const SOURCES = path.join(HERE, 'sources');
const SUFFIX = '.txt';
// The checks need user ids, file modes and a way to open a file without following a link.
const PLATFORMS = ['linux', 'darwin'];
const FOLDER_MODE = 0o700;
const FILE_MODE = 0o600;

// The approved releases. A digest is the sha256 of JSON.stringify([[path, sha256], ...]) in the order of
// releases.tsv, so it covers every path, every byte and the order. The names are the ones the tests use;
// the first release has 45 files.
const RELEASES = [
  {
    name: 'ready46',
    variable: 'AIGENTRY_TEST_READY46',
    files: 45,
    digest: 'd02ee2614ca94c43754f629f2bf550c5482cb5359785c407bb3dffde25cd05d6',
  },
  {
    name: 'ready47',
    variable: 'AIGENTRY_TEST_READY47',
    files: 47,
    digest: '9a5aa7fb6ea90380eac4ec7e457803e21182d79e43362d1a6c8f910247e17296',
  },
  {
    name: 'ready49',
    variable: 'AIGENTRY_TEST_READY49',
    files: 49,
    digest: '2c3bfbe256276bc3fbf40a7024676608742619a005a017805aef3ac8822c9fd9',
  },
  {
    name: 'fallback',
    variable: 'AIGENTRY_TEST_FALLBACK',
    files: 49,
    digest: '5359a898fbbfb6ca89883196a64697aab02559da006535a08d874dd2509600d5',
  },
];
const SAFE_PATH = /^[a-z0-9][a-z0-9.-]*(?:\/[a-z0-9][a-z0-9.-]*)*$/;
const SHA256 = /^[a-f0-9]{64}$/;

const hash = (data) => createHash('sha256').update(data).digest('hex');
const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

function stop(why) {
  throw new Error(why);
}

/**
 * A folder or file of a finished root belongs to the current user and has the mode that build() gives it.
 * On Linux a folder can inherit the set-group-ID bit from the one above. That gives nobody access.
 */
function checkEntry(at, stat) {
  const [mode, wanted] = stat.isDirectory() ? [stat.mode & 0o5777, FOLDER_MODE] : [stat.mode & 0o7777, FILE_MODE];
  if (stat.uid !== process.getuid()) stop(`${at} belongs to another user`);
  if (mode !== wanted) stop(`${at} has mode ${mode.toString(8)} instead of ${wanted.toString(8)}`);
}

/**
 * The bytes of a plain file. A link, a file with a second name, a pipe or a folder is refused. In a finished
 * root the owner and the mode count too. They are taken from the open file, not from its path.
 */
function readPlain(file, inRoot = false) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const handle = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fs.fstatSync(handle);
    if (!stat.isFile() || stat.nlink !== 1) stop(`not a plain file with one name: ${file}`);
    if (inRoot) checkEntry(file, stat);
    return fs.readFileSync(handle);
  } finally {
    fs.closeSync(handle);
  }
}

/** releases.tsv as a list of [path, sha256] for each release. Each list has to be the approved one. */
function readReleases() {
  const lines = readPlain(path.join(HERE, 'releases.tsv')).toString('utf8').split('\n');
  if (lines.shift() !== 'release\tpath\tsha256' || lines.pop() !== '') stop('releases.tsv has another format');
  const lists = new Map(RELEASES.map(({ name }) => [name, []]));
  for (const line of lines) {
    const [name, file, sha256, ...rest] = line.split('\t');
    const list = lists.get(name);
    if (!list || !SAFE_PATH.test(file) || !SHA256.test(sha256) || rest.length > 0) {
      stop(`releases.tsv has a bad row: ${JSON.stringify(line)}`);
    }
    list.push([file, sha256]);
  }
  for (const { name, files, digest } of RELEASES) {
    const list = lists.get(name);
    if (list.length !== files || hash(JSON.stringify(list)) !== digest) {
      stop(`releases.tsv does not describe the approved release ${name}`);
    }
  }
  return lists;
}

/** The bytes for every sha256 in the lists. sources/ has to hold exactly these files. */
function readSources(lists) {
  const wanted = new Set([...lists.values()].flat().map(([, sha256]) => sha256));
  if (!same(fs.readdirSync(SOURCES), [...wanted].map((sha256) => sha256 + SUFFIX))) {
    stop('sources/ has missing or unknown files');
  }
  const contents = new Map();
  for (const sha256 of wanted) {
    const data = readPlain(path.join(SOURCES, sha256 + SUFFIX));
    if (hash(data) !== sha256) stop(`sources/${sha256}${SUFFIX} does not match its name`);
    contents.set(sha256, data);
  }
  return contents;
}

/**
 * A root is printed on one line, so its name has no control characters, and it is outside this checkout.
 * Folders are compared by what they are on disk, so a link or another spelling is found too.
 */
function refusePlace(root) {
  if (/\p{Cc}/u.test(root)) stop('the root has a control character in its path');
  const checkout = fs.statSync(CHECKOUT, { bigint: true });
  for (let at = root; ; at = path.dirname(at)) {
    const stat = fs.statSync(at, { bigint: true, throwIfNoEntry: false });
    if (stat && stat.dev === checkout.dev && stat.ino === checkout.ino) stop('the root has to be outside this checkout');
    if (at === path.dirname(at)) return;
  }
}

/** The place for a new root, as a real path. A name that is taken is refused, even by a dead link. */
function newRoot(arg) {
  const wanted = path.resolve(arg);
  const parent = fs.realpathSync.native(path.dirname(wanted));
  const root = path.join(parent, path.basename(wanted));
  refusePlace(root);
  if (fs.lstatSync(root, { throwIfNoEntry: false })) stop(`${root} is there already; a root is never reused`);
  return root;
}

function build(root, lists, contents) {
  // Without "recursive", mkdir fails if anything took the name in the meantime.
  fs.mkdirSync(root, { mode: FOLDER_MODE });
  for (const [name, list] of lists) {
    fs.mkdirSync(path.join(root, name), { mode: FOLDER_MODE });
    for (const [file, sha256] of list) {
      const target = path.join(root, name, file);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: FOLDER_MODE });
      fs.writeFileSync(target, contents.get(sha256), { flag: 'wx', mode: FILE_MODE });
    }
  }
}

/**
 * Every name below a folder that is not a real folder itself. An empty folder is refused, and so is one
 * with another owner or mode.
 */
function walk(folder, prefix = '') {
  const names = fs.readdirSync(folder);
  if (names.length === 0) stop(`empty folder: ${folder}`);
  checkEntry(folder, fs.lstatSync(folder));
  return names.flatMap((name) => {
    const at = path.join(folder, name);
    return fs.lstatSync(at).isDirectory() ? walk(at, `${prefix}${name}/`) : [prefix + name];
  });
}

/**
 * Reads everything back from disk: a private root, exactly these paths, private folders, private plain files
 * and the approved bytes.
 */
function check(root, lists) {
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || fs.realpathSync.native(root) !== root) stop(`${root} is not a real folder`);
  if (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) stop(`${root} is open to other users`);
  refusePlace(root);
  const paths = [...lists].flatMap(([name, list]) => list.map(([file]) => `${name}/${file}`));
  if (!same(walk(root), paths)) stop(`${root} has missing or unknown files`);
  for (const { name, digest } of RELEASES) {
    const found = lists.get(name).map(([file]) => [file, hash(readPlain(path.join(root, name, file), true))]);
    if (hash(JSON.stringify(found)) !== digest) stop(`${name} in ${root} is not the approved release`);
  }
}

function main(args) {
  if (!PLATFORMS.includes(process.platform)) stop(`only Linux and macOS are supported, not ${process.platform}`);
  const checkOnly = args[0] === '--check';
  const [arg, ...rest] = checkOnly ? args.slice(1) : args;
  if (!arg || arg.startsWith('-') || rest.length > 0) stop('usage: stage.mjs <new root> | stage.mjs --check <root>');

  const lists = readReleases();
  let root;
  if (checkOnly) {
    root = path.resolve(arg);
    if (!fs.lstatSync(root).isDirectory()) stop(`${root} is not a real folder`);
    root = fs.realpathSync.native(root);
  } else {
    const contents = readSources(lists);
    root = newRoot(arg);
    build(root, lists, contents);
  }
  check(root, lists);
  for (const { name, variable } of RELEASES) console.log(`${variable}=${path.join(root, name)}`);
}

const started = process.argv[1] ?? '';
if (fs.statSync(started, { throwIfNoEntry: false }) && fs.realpathSync(started) === TOOL) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`archived readers refused: ${error.message}`);
    process.exitCode = 1;
  }
}
