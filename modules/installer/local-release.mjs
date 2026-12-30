// Offline POSIX operator. Run this trusted file separately from the snapshot.
import * as fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';

// Explicit inventory. Never discover additional candidates from source.
// It holds every file that a listed file loads, lazily or not: the `lib/` behind the thin
// `bin/aigentry.js`, and the engine adapter that `modules/sync/journal.mjs` imports at
// module scope. Without them a released copy cannot load its own entry or its journal.
// Between the brackets there are only names, one per line, because
// `tools/release/build-recovery.mjs` reads them as text. Keep the order of the existing
// names: the digest of every earlier receipt depends on it.
const inventory = [
  'apps/desktop/launcher.mjs',
  'apps/obsidian-plugin/main.js',
  'apps/obsidian-plugin/manifest.json',
  'apps/obsidian-plugin/styles.css',
  'apps/server/device-sync.mjs',
  'apps/server/http.mjs',
  'apps/server/log.mjs',
  'apps/server/main.mjs',
  'apps/server/session-bridge.mjs',
  'apps/server/sessions.mjs',
  'apps/server/static.mjs',
  'apps/server/store-api.mjs',
  'apps/web/icon.svg',
  'apps/web/index.html',
  'apps/web/manifest.webmanifest',
  'apps/web/sw.js',
  'bin/aigentry.js',
  'lib/backup.js',
  'lib/commands.js',
  'lib/compat.js',
  'lib/context-select.js',
  'lib/context.js',
  'lib/install.js',
  'lib/journal.js',
  'lib/orchestrator.js',
  'lib/peer.js',
  'lib/reason.js',
  'lib/registry.js',
  'lib/resolve.js',
  'lib/runtime.js',
  'lib/serve.js',
  'lib/telepty.js',
  'lib/terminal.js',
  'ecosystem.json',
  'modules/context/select.mjs',
  'modules/installer/artifacts.mjs',
  'modules/installer/index.mjs',
  'modules/installer/plan.mjs',
  'modules/installer/runtime.mjs',
  'modules/installer/transaction.mjs',
  'modules/knowledge/cli.mjs',
  'modules/knowledge/context.mjs',
  'modules/knowledge/importer.mjs',
  'modules/knowledge/mapping.mjs',
  'modules/knowledge/privacy.mjs',
  'modules/knowledge/projector.mjs',
  'modules/knowledge/queue-read.mjs',
  'modules/knowledge/staging.mjs',
  'modules/permissions/mesh-evidence.mjs',
  'modules/recovery/backup.mjs',
  'modules/sync/device-cli.mjs',
  'modules/sync/engine-artifact.mjs',
  'modules/sync/engines-manifest.mjs',
  'modules/sync/device-client.mjs',
  'modules/sync/journal-lease.mjs',
  'modules/sync/journal.mjs',
  'modules/sync/local-device.mjs',
  'modules/sync/peer-channel.mjs',
  'modules/sync/replica.mjs',
  'modules/tasks/store.mjs',
  'modules/terminals/evidence.mjs',
  'modules/terminals/hosts.mjs',
  'modules/terminals/reasons.mjs',
  'modules/terminals/sessions.mjs',
  'package.json',
  'shared/contracts/compat.cjs',
  'shared/contracts/components.json',
  'runtime/adapter/backup.mjs',
  'runtime/adapter/cli.mjs',
  'runtime/adapter/client.mjs',
  'runtime/adapter/records.mjs',
  'runtime/adapter/runtime.mjs',
  'runtime/adapter/store.mjs',
  'runtime/adapter/sync-state.mjs',
];
/**
 * The files this release ships for the first time. No earlier receipt holds any of them,
 * so a receipt may lack them all. One that holds any of them must hold the whole inventory.
 */
const added = [
  'lib/context-select.js',
  'lib/reason.js',
  'modules/context/select.mjs',
  'modules/sync/engines-manifest.mjs',
  'runtime/adapter/backup.mjs',
  'runtime/adapter/store.mjs',
];
/**
 * Files no historical receipt can contain, because the release did not ship them yet.
 * A receipt is read as the release it pinned, so a missing member of this set is not a
 * damaged release and must not refuse verify or rollback — which is the only way back
 * from a bad upgrade. Every other inventory file must be present in a receipt.
 *
 * The first six entries are the device and peer files. The others are the knowledge CLI, the
 * `lib/` files behind `bin/aigentry.js`, the engine files, and the files in `added`. Without
 * these entries, a receipt from before those files were shipped would no longer verify.
 */
const historical = new Set([
  'apps/server/device-sync.mjs',
  'modules/sync/device-client.mjs',
  'modules/sync/journal-lease.mjs',
  'modules/sync/peer-channel.mjs',
  'modules/sync/device-cli.mjs',
  'modules/sync/local-device.mjs',
  'modules/knowledge/cli.mjs',
  'modules/sync/engine-artifact.mjs',
  'lib/backup.js',
  'lib/commands.js',
  'lib/compat.js',
  'lib/context.js',
  'lib/install.js',
  'lib/journal.js',
  'lib/orchestrator.js',
  'lib/peer.js',
  'lib/registry.js',
  'lib/resolve.js',
  'lib/runtime.js',
  'lib/serve.js',
  'lib/telepty.js',
  'lib/terminal.js',
  'runtime/adapter/cli.mjs',
  'runtime/adapter/client.mjs',
  'runtime/adapter/records.mjs',
  'runtime/adapter/runtime.mjs',
  'runtime/adapter/sync-state.mjs',
  ...added,
]);
/**
 * The one earlier release that `digest` and `plan-update` can read as a source, so that a way
 * back to it can be diagnosed. `held` names the historical files it already had; it lacks all
 * the others. `install` and `update` never read it, and no plan calls it reversible.
 */
const prior = {
  digest: '2c3bfbe256276bc3fbf40a7024676608742619a005a017805aef3ac8822c9fd9',
  held: [
    'apps/server/device-sync.mjs',
    'modules/knowledge/cli.mjs',
    'modules/sync/device-cli.mjs',
    'modules/sync/device-client.mjs',
    'modules/sync/journal-lease.mjs',
    'modules/sync/local-device.mjs',
    'modules/sync/peer-channel.mjs',
  ],
};
const later = [...historical].filter(name => !prior.held.includes(name));
const operator = 'modules/installer/local-release.mjs';
const hash = data => createHash('sha256').update(data).digest('hex');
const valid = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const uid = process.getuid();
let phase = 'arguments';
function check(ok) {
  if (!ok) throw new Error('refused');
}
function stat(path) {
  return fs.lstatSync(path, { throwIfNoEntry: false });
}
function absolute(path) {
  check(path && path !== '/' && resolve(path) === path && !/[\x00-\x1f]/.test(path));
  return path;
}
function directory(path, create = false, mode) {
  if (create && !stat(path)) fs.mkdirSync(path, { mode: 0o700 });
  const info = stat(path);
  check(info?.isDirectory() && info.uid === uid && !(info.mode & 0o022));
  if (mode) check((info.mode & 0o7777) === mode);
}
function ancestors(path) {
  let current = '/';
  for (const part of dirname(absolute(path)).split('/').filter(Boolean)) {
    current = join(current, part);
    const info = stat(current);
    check(info?.isDirectory() && [0, uid].includes(info.uid));
    check(!(info.mode & 0o022) || (info.uid === 0 && (info.mode & 0o1000)));
  }
}
function read(path, mode, limit = 32768) {
  const info = stat(path);
  check(info?.isFile() && info.uid === uid && info.nlink === 1 && info.size <= limit);
  check(mode ? (info.mode & 0o7777) === mode : !(info.mode & 0o022));
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    check(opened.dev === info.dev && opened.ino === info.ino);
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}
function write(path, data, mode) {
  fs.writeFileSync(path, data, { flag: 'wx', mode });
}

// Never write directly to a final receipt or launcher name.
function stageFile(dir, data, mode) {
  const temp = join(dir, '.aigentry-' + randomUUID());
  try {
    fs.writeFileSync(temp, data, { flag: 'wx', mode, flush: true });
    check(read(temp, mode).equals(data));
    return temp;
  } catch (error) {
    if (error.code !== 'EEXIST' && stat(temp)) fs.unlinkSync(temp);
    throw error;
  }
}

// True if a source has no file that came after the prior release. An incomplete current source
// can look like this too, so only the exact digest in snapshot() identifies the prior release.
function hasNoLater(root) {
  return later.every(name => !stat(join(root, name)));
}

function snapshot(root, mode = 'source') {
  const sealed = mode === 'sealed' || mode === 'receipt';
  if (mode === 'prior') check(hasNoLater(root));
  directory(root, false, sealed && 0o500);
  const dirs = new Set(['']);
  const files = new Map();
  let total = 0;
  // Only receipts and the prior release may omit historical groups. Preserve file order so
  // verify() can compare the original digest against the receipt pin.
  for (const name of [...inventory, operator]) {
    const path = join(root, name);
    // A file the release never had has no directory either, so an omitted name is
    // decided before its parents are required to exist. For example, a release from before the
    // engine adapter was shipped has no `runtime/adapter/`, and its receipt must still verify.
    if (mode === 'receipt' && historical.has(name) && !stat(path)) continue;
    if (mode === 'prior' && later.includes(name)) continue;
    if (name === operator && !stat(path)) continue;
    let parent = '';
    for (const part of name.split('/').slice(0, -1)) {
      parent = join(parent, part);
      if (!dirs.has(parent)) {
        directory(join(root, parent), false, sealed && 0o500);
        dirs.add(parent);
      }
    }
    const bytes = read(path, sealed && 0o400, 32 * 1024 * 1024);
    total += bytes.length;
    check(total <= 256 * 1024 * 1024);
    files.set(name, bytes);
  }
  if (sealed) {
    check(files.has('apps/server/device-sync.mjs') === files.has('modules/sync/device-client.mjs'));
    const hasLease = files.has('modules/sync/journal-lease.mjs');
    check(hasLease === files.has('modules/sync/peer-channel.mjs'));
    check(!hasLease || files.has('modules/sync/device-client.mjs'));
    const hasLocalDevice = files.has('modules/sync/local-device.mjs');
    check(hasLocalDevice === files.has('modules/sync/device-cli.mjs'));
    check(!hasLocalDevice || hasLease);
    check(!added.some(name => files.has(name)) || inventory.every(name => files.has(name)));
    for (const dir of dirs) {
      for (const item of fs.readdirSync(join(root, dir))) {
        const name = join(dir, item);
        check(dirs.has(name) || files.has(name));
      }
    }
  }
  const pkg = JSON.parse(files.get('package.json'));
  check(pkg.name === '@dmsdc-ai/aigentry' && pkg.bin?.aigentry === 'bin/aigentry.js');
  const digest = hash(JSON.stringify([...files].map(([name, data]) => [name, hash(data)])));
  check(mode !== 'prior' || digest === prior.digest);
  return { dirs, files, digest, version: pkg.version, mode };
}

// The rank says which stored data a task store can read. A different store may
// replace the active one only if its rank is the same or higher.
// Rank 1 preserves own __proto__ keys during canonicalization. Rank 2 also
// preserves editor intent and the original body during compaction. Rank 3 also
// reads the editor evidence of paired devices.
// A rank does not cover `decision-link` records or integers beyond the exact range.
// The two sets after the table name the stores that differ there.
const storeReaders = new Map([
  ['90e9f6dba3c659da633a5aabebbb43f51b2957ede60ab0a73e8025f47973c790', 0],
  ['f144e4f306cc86e5b76fee875e79c57b2516e78cab943385cd205f45a5302774', 1],
  ['fddb27ed2820384d3db2b7dddee06292a3dafa0e4da6376833c5cd3b5a722a3b', 1],
  ['2021e64da460095a5c8f6ec551259ee681bf65eee0620891fee9c1ee94fc1653', 2],
  ['2258f71321f49a1772d3fb8f9ef4f2dd2f032755cd70257311fb8fb89c17b79e', 3],
  ['601036a0db5de2ef107bd7e813dc2bb2d39c19f46099d0f1b4ad6254cf50b50e', 3],
  // The next four rows are one program and differ only in comments. The table
  // compares bytes and refuses a digest it does not know, so each copy has a row.
  ['2c99d70d4b9304d7a4ba5e464797ad5164f7280cd37aaf0b38160742abbbf4b4', 3],
  ['0d3eff9d55a83f4a87052a0bba24f51866be1a0e14888a4af9cd9997a4cd8c80', 3],
  ['78dfb78442c170f04a8dd1870521de4bff6de283f13f9988e011696c2793cd83', 3],
  ['92039a5d3bb092d761cc96be39ee452d07dde59ae65f69409dcdf594c12c7ea1', 3],
  // Unlike the four copies above, this store reads integers beyond the exact range in old data.
  // It refuses to write new ones, but unchanged saved edits in a sync journal can keep theirs.
  ['169459d39517867a6a324cc025f688c95e214e66616eac68d2f2b2d815d7df48', 3]
]);
// These refuse a whole folder if it holds an integer beyond the exact range.
const exactReaders = new Set([
  '2c99d70d4b9304d7a4ba5e464797ad5164f7280cd37aaf0b38160742abbbf4b4',
  '0d3eff9d55a83f4a87052a0bba24f51866be1a0e14888a4af9cd9997a4cd8c80',
  '78dfb78442c170f04a8dd1870521de4bff6de283f13f9988e011696c2793cd83',
  '92039a5d3bb092d761cc96be39ee452d07dde59ae65f69409dcdf594c12c7ea1',
]);
// These read `decision-link` records. The others refuse a whole folder that holds one.
// A new store that reads them needs an entry here as well as a row in the table.
const linkReaders = new Set([
  ...exactReaders,
  '169459d39517867a6a324cc025f688c95e214e66616eac68d2f2b2d815d7df48',
]);
function compatibleStore(active, proposed) {
  const before = active.files.get('modules/tasks/store.mjs');
  const after = proposed.files.get('modules/tasks/store.mjs');
  if (!Buffer.isBuffer(before) || !Buffer.isBuffer(after)) return false;
  if (before.equals(after)) return true;
  const from = storeReaders.get(hash(before));
  const to = storeReaders.get(hash(after));
  return from !== undefined && to !== undefined && to >= from;
}
// Names the kinds of data that can make a folder unreadable after a permitted change
// of store. This operator never opens user data, so it cannot tell whether a folder
// holds them.
function unreadable(from, to) {
  if (!compatibleStore(from, to)) return [];
  const [before, after] = [from, to].map(tree => hash(tree.files.get('modules/tasks/store.mjs')));
  const kinds = [];
  if (linkReaders.has(before) && !linkReaders.has(after)) kinds.push('decision-link');
  if (!exactReaders.has(before) && exactReaders.has(after)) kinds.push('large-integer');
  return kinds;
}
// The result field for these kinds. A way without any is left out, and so is an empty field.
function unchecked(ways) {
  const named = Object.entries(ways).filter(([, kinds]) => kinds.length);
  return named.length ? { unchecked: Object.fromEntries(named) } : {};
}

function publish(releases, source) {
  const dest = join(releases, source.digest);
  if (!stat(dest)) {
    const temp = fs.mkdtempSync(join(releases, '.stage-'));
    try {
      for (const dir of source.dirs) if (dir) directory(join(temp, dir), true);
      for (const [name, data] of source.files) write(join(temp, name), data, 0o400);
      for (const dir of [...source.dirs].reverse()) fs.chmodSync(join(temp, dir), 0o500);
      check(snapshot(temp, 'sealed').digest === source.digest && !stat(dest));
      fs.renameSync(temp, dest);
    } catch (error) {
      for (const dir of source.dirs) {
        const path = join(temp, dir);
        if (stat(path)?.isDirectory()) fs.chmodSync(path, 0o700);
      }
      fs.rmSync(temp, { recursive: true, force: true });
      throw error;
    }
  }
  check(snapshot(dest, 'sealed').digest === source.digest);
}

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
function launcher(releases, receipt) {
  const cli = join(releases, receipt.digest, 'bin/aigentry.js');
  return Buffer.from(`#!/bin/sh\n# aigentry-v1 ${receipt.id}\nexec ${quote(process.execPath)} ${quote(cli)} "$@"\n`);
}

// Empty PATH excludes independent components. The CLI also calls
// require.resolve(pkg + '/package.json') for bundled components, which
// otherwise walks outside the sealed tree. Restrict bare CJS resolution
// in probe children only. The installed launcher keeps normal discovery.
const probeImport = Buffer.from(`
  import Module, { isBuiltin } from 'node:module';
  import { isAbsolute } from 'node:path';
  const resolve = Module._resolveFilename;
  if (typeof resolve !== 'function') throw new Error('unsupported resolver');
  Module._resolveFilename = function (name, ...args) {
    if (!isBuiltin(name) && !isAbsolute(name) &&
        !name.startsWith('./') && !name.startsWith('../')) {
      throw new Error('external component discovery disabled');
    }
    return resolve.call(this, name, ...args);
  };
`).toString('base64');

function probe(command, version) {
  const result = {};
  for (const verb of ['status', 'doctor']) {
    phase = verb + ' launch';
    const child = spawnSync(command, [verb, '--json'], {
      cwd: dirname(command),
      env: {
        PATH: '', HOME: '/dev/null',
        NODE_OPTIONS: '--import=data:text/javascript;base64,' + probeImport
      },
      encoding: 'utf8', timeout: 10000, killSignal: 'SIGKILL'
    });
    check(!child.error && child.signal === null);
    phase = verb + ' report';
    const data = JSON.parse(child.stdout);
    check(data.schema === 'aigentry.' + verb + '/v1' && data.version === version);
    if (verb === 'status') {
      check(child.status === 0 && data.components.length > 0);
      result.missing = data.components.filter(c => c.required && !c.installed).length;
    } else {
      check([0, 1, 7].includes(child.status) && child.status === data.exitCode);
      check(data.verdict === ({0:'pass', 1:'blocked', 7:'inconclusive'})[child.status]);
      result.doctor = data.verdict;
    }
    result[verb + 'Exit'] = child.status;
  }
  phase = 'activation';
  return result;
}

function operate(action, values, source) {
  const { prefix, digest, 'previous-digest': previousDigest } = values;
  const install = action === 'install';
  const plan = action === 'plan-update';
  const update = action === 'update';
  phase = 'prefix ancestry';
  ancestors(prefix);
  phase = 'prefix and lock';
  directory(prefix, install);
  const bin = join(prefix, 'bin');
  const target = join(bin, 'aigentry');
  const share = join(prefix, 'share');
  const root = join(share, 'aigentry');
  const releases = join(root, 'releases');
  const receipts = join(root, 'receipts');
  const lock = join(prefix, '.aigentry-release.lock');
  if (plan) check(!stat(lock));
  else fs.mkdirSync(lock, { mode: 0o700 });
  try {
    phase = 'installation layout';
    directory(bin, install);
    const exists = Boolean(stat(target));
    const before = exists ? read(target, 0o500) : null;
    const id = before?.toString().split('\n')[1]?.match(/^# aigentry-v1 ([a-f0-9]{64})$/)?.[1];
    check(exists ? valid(id) : install);
    directory(share, install && !exists);
    for (const dir of [root, releases, receipts]) directory(dir, install && !exists, 0o700);

    function receipt(key) {
      check(valid(key));
      const bytes = read(join(receipts, key), 0o400);
      check(hash(bytes) === key);
      const record = JSON.parse(bytes);
      check(valid(record.digest) && (record.previous === null || valid(record.previous)));
      return { ...record, id: key };
    }
    function verify(record) {
      const tree = snapshot(join(releases, record.digest), 'receipt');
      check(tree.digest === record.digest);
      return tree;
    }
    phase = 'receipt and release integrity';
    const current = exists ? receipt(id) : null;
    function recheckPins() {
      phase = 'update integrity';
      ancestors(values.source);
      check(snapshot(values.source, source.mode).digest === digest);
      ancestors(prefix);
      for (const dir of [prefix, bin, share]) directory(dir);
      for (const dir of [root, releases, receipts]) directory(dir, false, 0o700);
      verify(receipt(id));
      check(read(target, 0o500).equals(before));
      if (plan) check(!stat(lock));
      else directory(lock, false, 0o700);
    }
    let active;
    if (current) {
      check(before.equals(launcher(releases, current)));
      check(install || current.digest === (plan || update ? previousDigest : digest));
      active = verify(current);
      if (plan || update) {
        const forward = compatibleStore(active, source);
        const rollback = compatibleStore(source, active);
        const reversible = source.mode === 'source' && forward && rollback;
        if (plan) {
          // Advisory only. A later update must validate again under the lock.
          const dest = join(releases, digest);
          // A published copy of the prior release lacks files that a sealed one must have.
          const published = source.mode === 'prior' ? 'receipt' : 'sealed';
          if (stat(dest)) check(snapshot(dest, published).digest === digest);
          recheckPins();
          if (!reversible) process.exitCode = 1;
          return {
            currentDigest: current.digest, digest, forward, rollback, reversible, changed: false,
            ...unchecked({ forward: unreadable(active, source), rollback: unreadable(source, active) }),
          };
        }
        phase = 'task store compatibility';
        check(reversible);
        recheckPins();
      }
      if (action !== 'rollback' && current.digest === digest) {
        const health = probe(target, active.version);
        if (update) recheckPins();
        return { digest, receipt: id, changed: false, ...health };
      }
    }
    let next;
    if (install || update) {
      if (install && current) {
        phase = 'task store compatibility';
        check(compatibleStore(active, source));
      }
      phase = 'publication';
      publish(releases, source);
      const bytes = Buffer.from(JSON.stringify({ digest, previous: id ?? null }));
      const key = hash(bytes);
      const path = join(receipts, key);
      if (!stat(path)) {
        const staged = stageFile(receipts, bytes, 0o400);
        try { fs.linkSync(staged, path); }
        finally { fs.unlinkSync(staged); }
      }
      next = receipt(key);
    } else if (current.previous) {
      phase = 'previous digest pin';
      check(valid(previousDigest));
      next = receipt(current.previous);
      check(next.digest === previousDigest);
    } else {
      phase = 'initial launcher removal';
      check(values['remove-initial'] === true);
      check(read(target, 0o500).equals(before));
      fs.unlinkSync(target);
      return { digest: null, restoredFrom: id, changed: true };
    }

    // The launcher is the only mutable pointer. Receipts and releases survive rollback.
    const candidate = verify(next);
    if (action === 'rollback') {
      phase = 'task store compatibility';
      check(compatibleStore(active, candidate));
      phase = 'previous digest pin';
    }
    // Worked out before the launcher changes. Afterwards it is only copied to the result.
    let notice = {};
    if (action === 'rollback') {
      notice = unchecked({ rollback: unreadable(active, candidate) });
    } else if (active) {
      notice = unchecked({ forward: unreadable(active, candidate), rollback: unreadable(candidate, active) });
    }
    const bytes = launcher(releases, next);
    const temp = stageFile(bin, bytes, 0o500);
    try {
      const health = probe(temp, candidate.version);
      if (update) recheckPins();
      verify(update ? receipt(next.id) : next);
      check(read(temp, 0o500).equals(bytes));
      if (exists) {
        check(read(target, 0o500).equals(before));
        fs.renameSync(temp, target);
      } else {
        // link(2) fails atomically if any directory entry won the race.
        fs.linkSync(temp, target);
      }
      return { digest: next.digest, receipt: next.id, changed: true, ...health, ...notice };
    } finally {
      if (stat(temp)) fs.unlinkSync(temp);
    }
  } finally {
    if (!plan) fs.rmdirSync(lock);
  }
}

function main() {
  phase = 'operator identity';
  check(uid > 0 && process.geteuid() === uid);
  phase = 'arguments';
  const { values, positionals, tokens } = parseArgs({
    allowPositionals: true, tokens: true,
    options: {
      source: { type: 'string' }, prefix: { type: 'string' }, digest: { type: 'string' },
      'previous-digest': { type: 'string' }, 'remove-initial': { type: 'boolean' }
    }
  });
  const [action] = positionals;
  const updating = action === 'plan-update' || action === 'update';
  check(positionals.length === 1 && (updating || ['digest', 'install', 'verify', 'rollback'].includes(action)));
  const previous = values['previous-digest'];
  const remove = values['remove-initial'] === true;
  if (updating) {
    check(valid(previous) && !remove);
  } else if (action === 'rollback') {
    check(remove ? previous === undefined : valid(previous));
  } else {
    check(previous === undefined && !remove);
  }
  const measure = action === 'digest';
  const needsSource = measure || action === 'install' || updating;
  check(needsSource === (values.source !== undefined));
  check(tokens.filter(t => t.kind === 'option').length === Object.keys(values).length);
  if (measure) check(Object.keys(values).length === 1);
  else check(valid(values.digest) && absolute(values.prefix));
  let source;
  if (needsSource) {
    phase = 'source ancestry';
    ancestors(values.source);
    if (!measure) {
      check(!(values.prefix + '/').startsWith(values.source + '/'));
      check(!(values.source + '/').startsWith(values.prefix + '/'));
    }
    phase = 'source inventory';
    const inspect = measure || action === 'plan-update';
    source = snapshot(values.source, inspect && hasNoLater(values.source) ? 'prior' : 'source');
    if (measure) return { digest: source.digest, files: source.files.size };
    phase = 'digest pin';
    check(source.digest === values.digest);
  }
  return operate(action, values, source);
}

try {
  process.umask(0o077);
  console.log(JSON.stringify(main()));
} catch {
  console.error('Local release refused. Failed at ' + phase + '.');
  process.exitCode = 1;
}
