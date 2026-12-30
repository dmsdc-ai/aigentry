import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const operator = join(project, 'modules/installer/local-release.mjs');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function clean(path) {
  if (!fs.lstatSync(path).isDirectory()) return fs.unlinkSync(path);
  fs.chmodSync(path, 0o700);
  for (const name of fs.readdirSync(path)) clean(join(path, name));
  fs.rmdirSync(path);
}

function snapshot(path) {
  const info = fs.lstatSync(path, { bigint: true });
  const metadata = [info.ino, info.mode, info.ctimeNs];
  if (info.isDirectory()) {
    return [...metadata, fs.readdirSync(path).sort().map(name => [name, snapshot(join(path, name))])];
  }
  assert.ok(info.isFile());
  return [...metadata, hash(fs.readFileSync(path))];
}

const archive = process.env.AIGENTRY_TEST_READY49;
const reader = 'modules/tasks/store.mjs';
const actions = ['plan-update', 'update'];
const priorDigest = '2c3bfbe256276bc3fbf40a7024676608742619a005a017805aef3ac8822c9fd9';
// Every file that joined the release after the archived 49-file one.
const laterFiles = [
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
  'modules/context/select.mjs',
  'modules/sync/engine-artifact.mjs',
  'modules/sync/engines-manifest.mjs',
  'runtime/adapter/backup.mjs',
  'runtime/adapter/cli.mjs',
  'runtime/adapter/client.mjs',
  'runtime/adapter/records.mjs',
  'runtime/adapter/runtime.mjs',
  'runtime/adapter/store.mjs',
  'runtime/adapter/sync-state.mjs',
];

// What an archived 49-file release holds, and what the current one holds.
const archivedRoots = ['package.json', 'ecosystem.json', 'bin', 'shared', 'modules', 'apps'];
const currentRoots = [...archivedRoots, 'lib', 'runtime/adapter'];

function copySource(from, to, roots) {
  fs.mkdirSync(to);
  for (const name of roots) {
    fs.cpSync(join(from, name), join(to, name), {
      recursive: true,
      filter(path) {
        const stat = fs.lstatSync(path);
        return !path.split('/').at(-1).startsWith('.') &&
          (stat.isDirectory() || (stat.isFile() && /\.(?:[cm]?js|json|svg|webmanifest|html|css)$/.test(path)));
      }
    });
  }
}

function walk(root, folder = '') {
  return fs.readdirSync(join(root, folder)).sort().flatMap(name => {
    const path = folder + name;
    return fs.lstatSync(join(root, path)).isDirectory() ? walk(root, path + '/') : [path];
  });
}

// The digest that a 49-file tree really has: names in order, the operator last.
function treeDigest(root) {
  const last = 'modules/installer/local-release.mjs';
  const names = walk(root).filter(name => name !== last).sort().concat(last);
  return hash(JSON.stringify(names.map(name => [name, hash(fs.readFileSync(join(root, name)))])));
}

function fixture(t, kind = 'same') {
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'reversible-'));
  t.after(() => clean(root));
  const prefix = join(root, 'prefix');
  const source = join(root, 'source');
  const historic = join(root, 'historic49');
  // An archived release is measured and installed by the operator it was shipped with, and then verified by the
  // current one. The current operator reads the approved 49-file release for a plan, but never installs it.
  const historicOperator = join(historic, 'modules/installer/local-release.mjs');
  const target = join(prefix, 'bin/aigentry');
  const base = join(prefix, 'share/aigentry');
  fs.mkdirSync(prefix, { mode: 0o700 });
  copySource(project, source, currentRoots);

  // Record even a successful health probe during a supposedly static plan.
  const monitor = join(root, 'observe.cjs');
  fs.writeFileSync(monitor, `
    const prototype = require('node:child_process').ChildProcess.prototype;
    const spawn = prototype.spawn;
    prototype.spawn = function (...args) {
      require('node:fs').writeFileSync('executed', 'spawn');
      return spawn.apply(this, args);
    };
    const cp = require('node:child_process');
    const sync = cp.spawnSync;
    cp.spawnSync = (...args) => {
      require('node:fs').writeFileSync('executed', 'spawnSync');
      return sync(...args);
    };
    require('node:module').syncBuiltinESMExports();
  `);

  function run(action, options, status = 0, tool = operator) {
    const args = action === 'plan-update' ? ['--require', monitor] : [];
    args.push(tool, action);
    for (const [key, value] of Object.entries(options)) args.push('--' + key, value);
    const result = spawnSync(process.execPath, args, {
      cwd: root, env: { HOME: root, PATH: '' }, encoding: 'utf8'
    });
    assert.ifError(result.error);
    assert.ok(!(result.stdout + result.stderr).includes(root));
    assert.equal(result.status, status, action + ' ' + result.stderr);
    return result;
  }
  const ok = (action, options, tool) => JSON.parse(run(action, options, 0, tool).stdout);
  const measure = (path, tool) => ok('digest', { source: path }, tool).digest;
  let initial = source;
  if (kind === 'up' || kind === 'down') {
    assert.ok(archive.trim());
    copySource(archive, historic, archivedRoots);
    assert.equal(hash(fs.readFileSync(join(historic, reader))),
      'fddb27ed2820384d3db2b7dddee06292a3dafa0e4da6376833c5cd3b5a722a3b');
    assert.equal(hash(fs.readFileSync(join(source, reader))),
      '169459d39517867a6a324cc025f688c95e214e66616eac68d2f2b2d815d7df48');
    assert.equal(measure(historic, historicOperator), '2c3bfbe256276bc3fbf40a7024676608742619a005a017805aef3ac8822c9fd9');
    if (kind === 'up') initial = historic;
  }
  const initialOperator = kind === 'up' ? historicOperator : operator;
  const currentDigest = measure(initial, initialOperator);
  const old = ok('install', { prefix, source: initial, digest: currentDigest }, initialOperator);
  const receipt = join(base, 'receipts', old.receipt);
  if (kind === 'same' || kind === 'unknown') {
    fs.appendFileSync(join(source, kind === 'same' ? 'apps/web/index.html' : reader), '\n');
  }
  const candidate = kind === 'down' ? historic : source;
  const digest = measure(candidate, kind === 'down' ? historicOperator : operator);
  assert.notEqual(digest, currentDigest);
  const pins = { prefix, source: candidate, digest, 'previous-digest': currentDigest };

  function unchanged(action, options, status, whole = action === 'plan-update') {
    // An update may acquire and release the prefix lock. Plans cannot even do that.
    const state = () => whole ? snapshot(root) :
      fs.readdirSync(prefix).sort().map(name => [name, snapshot(join(prefix, name))]);
    const before = state();
    const result = run(action, options, status);
    assert.deepEqual(state(), before);
    return result;
  }
  function plan(forward, rollback, options = pins) {
    const reversible = forward && rollback;
    const result = unchanged('plan-update', options, reversible ? 0 : 1);
    // A plan that is not reversible is still a report, not a refusal.
    assert.doesNotMatch(result.stderr, /Local release refused/);
    assert.deepEqual(JSON.parse(result.stdout), {
      currentDigest: options['previous-digest'], digest: options.digest, forward, rollback, reversible, changed: false
    });
  }
  function reject(action, options = pins) {
    const result = unchanged(action, options, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Local release refused/);
  }
  function reason(result, phase) {
    assert.equal(result.stdout, '');
    assert.equal(result.stderr.trim(), `Local release refused. Failed at ${phase}.`);
  }
  // A source is refused before the prefix is opened, so not even the lock may leave a trace.
  function refuse(action, options, phase) {
    reason(unchanged(action, options, 1, phase === 'source inventory' || action === 'plan-update'), phase);
  }
  return {
    root, prefix, source, historic, target, base, receipt, pins, old, run, ok, plan, reject, unchanged, reason, refuse
  };
}

test('reversible plan is static and exact', t => fixture(t).plan(true, true));

test('update publishes a linked receipt and rollback restores exact activation', t => {
  const { prefix, target, receipt, pins, old, ok, reject } = fixture(t);
  const launcher = fs.readFileSync(target);
  const bytes = fs.readFileSync(receipt);
  const { digest } = pins;
  ok('update', pins);
  const active = ok('verify', { prefix, digest });
  assert.equal(active.digest, digest);
  assert.equal(active.receipt, hash(JSON.stringify({ digest, previous: old.receipt })));
  fs.appendFileSync(join(pins.source, 'apps/web/index.html'), '\n');
  const pending = ok('digest', { source: pins.source }).digest;
  assert.notEqual(pending, digest);
  for (const action of actions) reject(action, { ...pins, digest: pending });
  const restored = ok('rollback', { prefix, digest, 'previous-digest': old.digest });
  assert.equal(restored.receipt, old.receipt);
  assert.equal(ok('verify', { prefix, digest: old.digest }).receipt, old.receipt);
  assert.deepEqual(fs.readFileSync(target), launcher);
  assert.equal(fs.statSync(target).mode & 0o777, 0o500);
  assert.deepEqual(fs.readFileSync(receipt), bytes);
});

test('a current source without its later files is not taken for the archived release', t => {
  const { prefix, source, pins, old, ok, refuse } = fixture(t);
  for (const name of laterFiles) fs.unlinkSync(join(source, name));
  refuse('digest', { source }, 'source inventory');
  for (const digest of [pins.digest, priorDigest]) {
    for (const action of actions) refuse(action, { ...pins, digest }, 'source inventory');
    refuse('install', { prefix, source, digest }, 'source inventory');
  }
  assert.equal(ok('verify', { prefix, digest: old.digest }).receipt, old.receipt);
});

// Private copies of the archived release, each with a single change.
function hostileCopies({ root, source, historic }) {
  return Object.entries({
    changed: copy => fs.appendFileSync(join(copy, 'apps/web/index.html'), '\n'),
    missing: copy => fs.unlinkSync(join(copy, 'modules/sync/local-device.mjs')),
    later: copy => {
      fs.mkdirSync(join(copy, 'lib'), { mode: 0o700 });
      fs.copyFileSync(join(source, 'lib/reason.js'), join(copy, 'lib/reason.js'));
    }
  }).map(([kind, change]) => {
    const copy = join(root, kind);
    copySource(historic, copy, archivedRoots);
    assert.equal(treeDigest(copy), priorDigest);
    change(copy);
    assert.notEqual(treeDigest(copy), priorDigest);
    return copy;
  });
}

async function readsArchivedRelease(t) {
  await t.test('the archived 49-file release is read exactly', t => {
    const { historic, ok } = fixture(t, 'down');
    const names = walk(historic);
    assert.equal(names.length, 49);
    assert.deepEqual(names.filter(name => laterFiles.includes(name)), []);
    assert.equal(treeDigest(historic), priorDigest);
    assert.deepEqual(ok('digest', { source: historic }), { digest: priorDigest, files: 49 });
    // As in a current source, a file that no release lists is not counted.
    for (const name of ['.env', 'modules/unapproved.mjs']) fs.writeFileSync(join(historic, name), 'private fixture');
    assert.deepEqual(ok('digest', { source: historic }), { digest: priorDigest, files: 49 });
  });

  await t.test('one changed, missing or later file is refused as a source', t => {
    const data = fixture(t, 'down');
    const { root, source, historic, pins, run, ok, reason, refuse } = data;
    const refused = what => assert.doesNotThrow(
      () => reason(run('digest', { source: historic }, 1), 'source inventory'), what);
    for (const name of walk(historic)) {
      const path = join(historic, name);
      const bytes = fs.readFileSync(path);
      fs.appendFileSync(path, '\n');
      refused('changed ' + name);
      fs.writeFileSync(path, bytes);
      fs.renameSync(path, join(root, 'aside'));
      refused('missing ' + name);
      fs.renameSync(join(root, 'aside'), path);
    }
    for (const name of laterFiles) {
      const path = join(historic, name);
      fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      fs.copyFileSync(join(source, name), path);
      refused('later ' + name);
      fs.unlinkSync(path);
    }
    // Every change was undone, so the refusals came from the changes alone.
    assert.deepEqual(ok('digest', { source: historic }), { digest: priorDigest, files: 49 });
    for (const copy of hostileCopies(data)) {
      for (const digest of [priorDigest, treeDigest(copy)]) {
        refuse('plan-update', { ...pins, source: copy, digest }, 'source inventory');
      }
    }
  });

  await t.test('a plan also reads a copy that is already published', t => {
    const { prefix, source, historic, base, pins, ok, plan, refuse } = fixture(t, 'up');
    assert.equal(ok('install', { prefix, source, digest: pins.digest }).changed, true);
    const back = { prefix, source: historic, digest: priorDigest, 'previous-digest': pins.digest };
    const published = join(base, 'releases', priorDigest);
    assert.equal(treeDigest(published), priorDigest);
    plan(false, true, back);
    refuse('update', back, 'source inventory');
    const file = join(published, reader);
    fs.chmodSync(file, 0o600);
    fs.appendFileSync(file, '\n');
    fs.chmodSync(file, 0o400);
    refuse('plan-update', back, 'receipt and release integrity');
  });
}

async function neverInstallsArchivedRelease(t) {
  await t.test('the archived release is never installed by the current operator', t => {
    const data = fixture(t, 'down');
    const { root, prefix, historic, pins, old, ok, refuse } = data;
    for (const source of [historic, ...hostileCopies(data)]) {
      for (const digest of new Set([priorDigest, treeDigest(source)])) {
        refuse('update', { ...pins, source, digest }, 'source inventory');
        for (const place of [prefix, join(root, 'new-prefix')]) {
          refuse('install', { prefix: place, source, digest }, 'source inventory');
        }
      }
    }
    assert.equal(ok('verify', { prefix, digest: old.digest }).receipt, old.receipt);
  });

  await t.test('a complete source with the archived reader is refused by the reader comparison', t => {
    const { prefix, source, historic, pins, old, ok, plan, refuse } = fixture(t, 'down');
    fs.writeFileSync(join(source, reader), fs.readFileSync(join(historic, reader)));
    const { digest, files } = ok('digest', { source });
    assert.equal(files, 75);
    plan(false, true, { ...pins, source, digest });
    refuse('update', { ...pins, source, digest }, 'task store compatibility');
    refuse('install', { prefix, source, digest }, 'task store compatibility');
    assert.equal(ok('verify', { prefix, digest: old.digest }).receipt, old.receipt);
  });
}

for (const [kind, forward, rollback, phase] of [
  ['unknown', false, false, 'task store compatibility'],
  ['up', true, false, 'task store compatibility'],
  // Only a plan reads the archived release. An update stops at the source and never gets to compare readers.
  ['down', false, true, 'source inventory']
]) {
  const options = kind !== 'unknown' && archive === undefined ?
    { skip: 'requires AIGENTRY_TEST_READY49 archived release' } : {};
  test(kind + ' reader transition reports both directions', options, async t => {
    fixture(t, kind).plan(forward, rollback);
    if (kind === 'down') await readsArchivedRelease(t);
  });
  test(kind + ' reader transition refuses update before publication', options, async t => {
    const { unchanged, pins, old, ok, prefix, reason } = fixture(t, kind);
    const result = unchanged('update', pins, 1, phase === 'source inventory');
    assert.doesNotMatch(result.stderr, /Failed at arguments/);
    reason(result, phase);
    assert.equal(ok('verify', { prefix, digest: old.digest }).receipt, old.receipt);
    if (kind === 'down') await neverInstallsArchivedRelease(t);
  });
}

for (const action of actions) {
  test(action + ' requires all four flags and both correct pins', t => {
    const { pins, reject } = fixture(t);
    for (const key of Object.keys(pins)) {
      const partial = { ...pins };
      delete partial[key];
      reject(action, partial);
    }
    for (const key of ['digest', 'previous-digest']) {
      reject(action, { ...pins, [key]: '0'.repeat(64) });
    }
    const absent = join(pins.prefix, '..', 'absent');
    reject(action, { ...pins, prefix: absent });
    assert.equal(fs.existsSync(absent), false);
  });
  test(action + ' preserves an occupied lock', t => {
    const { prefix, reject } = fixture(t);
    fs.mkdirSync(join(prefix, '.aigentry-release.lock'));
    reject(action);
  });
  for (const part of ['target', 'receipt', 'release']) {
    test(action + ' rejects damaged ' + part, t => {
      const data = fixture(t);
      const path = part === 'release' ?
        join(data.base, 'releases', data.old.digest, 'apps/web/index.html') : data[part];
      const mode = fs.statSync(path).mode & 0o777;
      fs.chmodSync(path, 0o600);
      fs.appendFileSync(path, '\n');
      fs.chmodSync(path, mode);
      data.reject(action);
    });
  }
}
