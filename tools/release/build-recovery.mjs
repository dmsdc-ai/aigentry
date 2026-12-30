// Trusted offline POSIX companion. Source files are data, never imports.
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';

const recoveryDigests = new Map([
  ['c4e6524b2cf8e1b230bbeaeceddc9b73b0f452392ff6b3c214dfbd4d334ca6ce',
    '1f1adc07dbbe4b2aa33cbd95910fa25773f8d36fa67cb3edf36ec33712d0aa40'],
  ['5057c69c71c3de3bd15222753efe096012a159e6d3cdec71a3a9e013130a3a94',
    'acc9ecab7ea5e5ca40f4813f4d6a39eedbfce5e89a39aa54f91e1fd4fccd5f0a'],
  ['672bb9f6584d49dd750a24fe107cfe3a311fd72a8e73eba0b3bddb33de838fe3',
    'a7f186e58baca393f6a26780f365d768a0427b9a206e367b78d6fbf0677fe9c9'],
  ['c67c88264045122682e4af7b001df87b006b9954e901c4250f7ba0c8a0c1ccf1',
    '1e8dd4b1f331578afcaa7c3ea2e6805ea66c1d3599835a619182514340d302e5'],
]);
// Accepted operators, each with the number of names in its inventory. An operator here approves
// no release: a candidate also needs its own row above, measured apart from this file.
const operators = new Map([
  ['c848abc43248c05996f06d45c32480ef76970864401084efd638f005a3e5b929', 48],
  ['e762445e149f0042c88e4325409830f60dc8122813e3b769250a6f9eb1d89bc5', 74],
]);
const operator = 'modules/installer/local-release.mjs';
const main = 'apps/server/main.mjs';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const uid = process.getuid();
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK, O_WRONLY, O_CREAT, O_EXCL } = fs.constants;
const stat = path => fs.lstatSync(path, { bigint: true });
const identity = s => [s.dev, s.ino, s.birthtimeNs].join('/');
const version = s => [identity(s), s.mode, s.uid, s.nlink, s.size, s.ctimeNs, s.mtimeNs].join('/');
const directories = new Map();
const files = new Map();

function check(ok) {
  if (!ok) throw new Error('Recovery build refused');
}

function directory(path, kind = 'ancestor') {
  const s = stat(path);
  const owner = Number(s.uid);
  const mode = Number(s.mode & 0o7777n);
  check(s.isDirectory() && (owner === uid || owner === 0));
  if (kind === 'ancestor') {
    check(!(mode & 0o022) || (owner === 0 && (mode & 0o1000)));
  } else {
    check(owner === uid && !(mode & 0o022));
    if (kind === 'output') check(mode === 0o700);
  }
  const id = identity(s);
  if (directories.has(path)) check(directories.get(path) === id);
  directories.set(path, id);
  return id;
}

function ancestry(path, excluded) {
  let current = '/';
  for (const part of path.split('/').filter(Boolean)) {
    current = join(current, part);
    check(directory(current) !== excluded);
  }
  check(fs.realpathSync.native(path) === path);
}

function remember(path, s) {
  check(s.isFile() && Number(s.uid) === uid && s.nlink === 1n &&
    !(s.mode & 0o022n) && s.size <= 32n * 1024n * 1024n);
  if (files.has(path)) check(files.get(path) === version(s));
  files.set(path, version(s));
}

function read(path, mode) {
  const before = stat(path);
  remember(path, before);
  if (mode) check(Number(before.mode & 0o7777n) === mode);
  const fd = fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    remember(path, fs.fstatSync(fd, { bigint: true }));
    const data = fs.readFileSync(fd);
    check(data.length === Number(before.size));
    remember(path, fs.fstatSync(fd, { bigint: true }));
    remember(path, stat(path));
    return data;
  } finally {
    fs.closeSync(fd);
  }
}

function parents(name) {
  const result = [];
  for (let dir = dirname(name); dir !== '.'; dir = dirname(dir)) result.unshift(dir);
  return result;
}

function snapshot(source) {
  function load(name) {
    for (const dir of parents(name)) directory(join(source, dir), 'source');
    return read(join(source, name));
  }
  // Extract only the literal inventory from the independently pinned operator.
  const bytes = load(operator);
  const count = operators.get(hash(bytes));
  check(count);
  const block = bytes.toString().split('const inventory = [\n')[1].split('\n];')[0];
  const names = block.split('\n').map(line => {
    const match = /^  '([a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\.[a-z]+)',$/.exec(line);
    check(match);
    return match[1];
  });
  check(names.length === count && new Set([...names, operator]).size === count + 1);
  const tree = new Map();
  let total = bytes.length;
  for (const name of names) {
    const data = load(name);
    total += data.length;
    check(total <= 256 * 1024 * 1024);
    tree.set(name, data);
  }
  tree.set(operator, bytes);
  return tree;
}

function digestOf(tree) {
  return hash(JSON.stringify([...tree].map(([name, bytes]) => [name, hash(bytes)])));
}

function transform(tree) {
  const before = '  const dataStore = managed || paired ? openDataStore(root, { existing: true }) : openDataStore(root);\n';
  const after = [
    '  const dataStore = openDataStore(root, { existing: true });',
    '  if (!managed && !paired && !(dataStore.store.snapshot().slots > 0)) {',
    "    throw new Error('Recovery requires a populated store');",
    '  }',
    '',
  ].join('\n');
  const bytes = tree.get(main);
  const start = bytes.indexOf(before);
  check(start >= 0 && bytes.lastIndexOf(before) === start);
  tree.set(main, Buffer.concat([bytes.subarray(0, start), Buffer.from(after),
    bytes.subarray(start + before.length)]));
}

const modeFor = name => name === 'bin/aigentry.js' ? 0o700 : 0o600;

function materialize(out, tree) {
  const dirs = new Set(['', ...[...tree.keys()].flatMap(parents)]);
  for (const dir of dirs) {
    const path = join(out, dir);
    directory(dirname(path), dir ? 'output' : 'ancestor');
    fs.mkdirSync(path, { mode: 0o700 });
    directory(path, 'output');
  }
  for (const [name, data] of tree) {
    const path = join(out, name);
    for (const dir of ['', ...parents(name)]) directory(join(out, dir), 'output');
    const fd = fs.openSync(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, modeFor(name));
    try {
      fs.writeFileSync(fd, data);
      remember(path, fs.fstatSync(fd, { bigint: true }));
    } finally {
      fs.closeSync(fd);
    }
  }
  for (const [name, data] of tree) {
    check(read(join(out, name), modeFor(name)).equals(data));
  }
  for (const dir of dirs) {
    const path = join(out, dir);
    directory(path, 'output');
    for (const item of fs.readdirSync(path)) {
      const name = join(dir, item);
      check(dirs.has(name) || tree.has(name));
    }
  }
}

function build(args) {
  check(args.length === 6 && O_NOFOLLOW && O_NONBLOCK);
  const options = new Map();
  for (let i = 0; i < args.length; i += 2) {
    check(['--source', '--out', '--digest'].includes(args[i]) && !options.has(args[i]));
    options.set(args[i], args[i + 1]);
  }
  const source = options.get('--source');
  const out = options.get('--out');
  const candidate = options.get('--digest');
  check(recoveryDigests.has(candidate));
  for (const path of [source, out]) {
    check(path.startsWith('/') && path !== '/' && resolve(path) === path && !/[\x00-\x1f\x7f\\]/.test(path));
  }
  ancestry(source);
  const sourceId = directory(source, 'source');
  ancestry(dirname(out), sourceId);
  const tree = snapshot(source);
  const sourceDigest = digestOf(tree);
  check(sourceDigest === candidate);
  transform(tree);
  const digest = digestOf(tree);
  check(digest === recoveryDigests.get(sourceDigest));
  ancestry(dirname(out), sourceId);
  materialize(out, tree);
  for (const path of directories.keys()) directory(path);
  for (const path of files.keys()) remember(path, stat(path));
  return { digest, sourceDigest };
}

try {
  console.log(JSON.stringify(build(process.argv.slice(2))));
} catch {
  console.error('Recovery build refused');
  process.exitCode = 1;
}
