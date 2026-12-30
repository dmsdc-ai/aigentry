import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const operator = 'modules/installer/local-release.mjs';
const lease = 'modules/sync/journal-lease.mjs';
const peer = 'modules/sync/peer-channel.mjs';
const devices = ['modules/sync/device-cli.mjs', 'modules/sync/local-device.mjs'];
// Former receipt order, including the optional operator last. Independent of the current installer.
const former = [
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
  'ecosystem.json',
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
  'modules/sync/device-client.mjs',
  'modules/sync/journal.mjs',
  'modules/sync/replica.mjs',
  'modules/tasks/store.mjs',
  'modules/terminals/evidence.mjs',
  'modules/terminals/hosts.mjs',
  'modules/terminals/reasons.mjs',
  'modules/terminals/sessions.mjs',
  'package.json',
  'shared/contracts/compat.cjs',
  'shared/contracts/components.json',
  operator,
];
const previousFiles = [...former.slice(0, -1), lease, peer].sort().concat(operator);
const deviceFiles = [...previousFiles.slice(0, -1), ...devices].sort().concat(operator);
// The current release in receipt order. It is written out, so a name that is lost, added or moved shows up here.
const current = [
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
  operator,
];
// First shipped with the current release. A receipt holds none of these, or the whole release.
const added = [
  'lib/context-select.js',
  'lib/reason.js',
  'modules/context/select.mjs',
  'modules/sync/engines-manifest.mjs',
  'runtime/adapter/backup.mjs',
  'runtime/adapter/store.mjs',
];
const later = current.filter(name => !deviceFiles.includes(name));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function clean(path) {
  if (!fs.lstatSync(path).isDirectory()) return fs.unlinkSync(path);
  fs.chmodSync(path, 0o700);
  for (const name of fs.readdirSync(path)) clean(join(path, name));
  fs.rmdirSync(path);
}

function fixture(t) {
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'release-closure-'));
  t.after(() => clean(root));
  const source = join(root, 'source');
  const prefix = join(root, 'prefix');
  const base = join(prefix, 'share/aigentry');
  const target = join(prefix, 'bin/aigentry');
  assert.equal(new Set(former).size, 45);
  assert.equal(new Set(previousFiles).size, 47);
  assert.equal(new Set(deviceFiles).size, 49);
  assert.equal(new Set(current).size, 75);
  assert.equal(new Set(later).size, 26);
  for (const name of current) {
    const path = join(source, name);
    fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path, fs.readFileSync(join(project, name)), { mode: 0o600 });
  }

  function run(action, digest, previous) {
    const args = [join(project, operator), action];
    if (action === 'digest' || action === 'install') args.push('--source', source);
    if (action !== 'digest') args.push('--prefix', prefix, '--digest', digest);
    if (previous) args.push('--previous-digest', previous);
    const result = spawnSync(process.execPath, args, {
      cwd: root, env: { PATH: '', HOME: root }, encoding: 'utf8', timeout: 30000,
    });
    assert.ifError(result.error);
    return result;
  }
  function ok(...args) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  return { source, prefix, base, target, run, ok };
}

test('installed server sync, peer transport and device entry points load from the sealed 75-file release', async t => {
  const { source, base, ok } = fixture(t);
  const { digest, files } = ok('digest');
  const installed = ok('install', digest);
  assert.equal(ok('verify', digest).receipt, installed.receipt);
  const release = join(base, 'releases', digest);
  // main.mjs loads device-sync lazily. Import the dependency without starting a listener.
  const load = name => import(pathToFileURL(join(release, name)).href);
  assert.equal(typeof (await load('apps/server/device-sync.mjs')).createDeviceSync, 'function');
  assert.equal(typeof (await load(peer)).createPeerServer, 'function');
  // Exercise both sealed exports before descriptor, storage or network access.
  const { runPeer } = await load(devices[0]);
  const { openLocalDevice } = await load(devices[1]);
  await assert.rejects(runPeer('invalid'), { message: 'Peer operation refused' });
  assert.throws(() => openLocalDevice({ exchange: null }), { message: 'Local device unavailable' });
  assert.equal(files, 75);
  const paths = fs.readdirSync(release, { recursive: true })
    .filter(name => fs.lstatSync(join(release, name)).isFile());
  assert.deepEqual(paths.sort(), [...current].sort());
  const entries = current.map(name => [name, hash(fs.readFileSync(join(source, name)))]);
  assert.equal(digest, hash(JSON.stringify(entries)));
  for (const name of [lease, peer, ...devices, ...added]) {
    const path = join(release, name);
    assert.equal(fs.statSync(path).mode & 0o777, 0o400);
    assert.deepEqual(fs.readFileSync(path), fs.readFileSync(join(source, name)));
    fs.appendFileSync(join(source, name), '\n');
    assert.notEqual(ok('digest').digest, digest);
    fs.copyFileSync(path, join(source, name));
  }
});

for (const missing of [[lease], [peer], [lease, peer], ...devices.map(name => [name]), devices,
  ...added.map(name => [name]), later]) {
  test('current source refuses missing ' + (missing === later ? 'every file added after the 49-file release' : missing.join(' and ')), t => {
    const { source, prefix, run, ok } = fixture(t);
    const { digest } = ok('digest');
    for (const name of missing) fs.unlinkSync(join(source, name));
    const measure = run('digest');
    // If measurement wrongly succeeds, use its own pin to expose an unsafe activation too.
    const install = run('install', measure.status === 0 ? JSON.parse(measure.stdout).digest : digest);
    assert.deepEqual([measure.status, install.status, fs.existsSync(prefix)], [1, 1, false]);
    for (const result of [measure, install]) {
      assert.match(result.stderr, /Local release refused/);
      assert.equal(result.stderr.trim(), 'Local release refused. Failed at source inventory.');
    }
  });
}

// A release of up to 49 files had no `lib/`: its entry held the whole command line. Fold today's entry and `lib/`
// into one file, so the health probe of an old receipt still runs the real commands.
function singleFileEntry(source) {
  const read = name => fs.readFileSync(join(source, name), 'utf8');
  const parts = current.filter(name => name.startsWith('lib/')).map(name =>
    JSON.stringify(basename(name, '.js')) + '(module, exports, require) {\n' + read(name) + '\n},\n');
  return Buffer.from([
    '#!/usr/bin/env node',
    'const parts = {',
    ...parts,
    '};',
    'const loaded = {};',
    'function load(name) {',
    '  const key = /^(?:\\.\\.\\/lib|\\.)\\/([a-z-]+)$/.exec(name)?.[1];',
    '  if (!key) return require(name);',
    '  if (!loaded[key]) {',
    '    loaded[key] = { exports: {} };',
    '    parts[key](loaded[key], loaded[key].exports, load);',
    '  }',
    '  return loaded[key].exports;',
    '}',
    'load.main = require.main;',
    '(require => {',
    read('bin/aigentry.js').replace(/^#!.*\n/, ''),
    '})(load);',
    '',
  ].join('\n'));
}

// Build the v1 receipt directly so compatibility never depends on accepting
// incomplete current sources.
function seedReceipt({ source, base, target }, names, frozen) {
  const files = names.map(name => {
    if (names === former && !frozen && [operator, 'apps/server/device-sync.mjs', 'modules/sync/device-client.mjs',
      'modules/sync/journal.mjs'].includes(name)) return [name, Buffer.from('export {};\n')];
    if (!frozen && name === 'bin/aigentry.js' && !names.includes('lib/commands.js')) return [name, singleFileEntry(source)];
    return [name, fs.readFileSync(join(frozen ? frozen.root : source, name))];
  });
  const digest = hash(JSON.stringify(files.map(([name, bytes]) => [name, hash(bytes)])));
  if (frozen) assert.equal(digest, frozen.pin);
  const release = join(base, 'releases', digest);
  const dirs = new Set();
  for (const [name, bytes] of files) {
    const path = join(release, name);
    fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path, bytes, { mode: 0o400 });
    for (let dir = dirname(path); dir !== dirname(release); dir = dirname(dir)) dirs.add(dir);
  }
  for (const dir of dirs) fs.chmodSync(dir, 0o500);
  const bytes = JSON.stringify({ digest, previous: null });
  const receipt = hash(bytes);
  fs.mkdirSync(join(base, 'receipts'), { mode: 0o700 });
  fs.writeFileSync(join(base, 'receipts', receipt), bytes, { mode: 0o400 });
  fs.mkdirSync(dirname(target), { mode: 0o700 });
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  const cli = join(release, 'bin/aigentry.js');
  const launcher = `#!/bin/sh\n# aigentry-v1 ${receipt}\nexec ${quote(process.execPath)} ${quote(cli)} "$@"\n`;
  fs.writeFileSync(target, launcher, { mode: 0o500 });
  return { digest, receipt, launcher };
}

for (const names of [former, previousFiles, deviceFiles]) {
  test(`verify a pinned ${names.length}-file receipt, upgrade to 75 and restore the exact launcher`, t => {
    const fixtureData = fixture(t);
    const { target, ok, run } = fixtureData;
    const old = seedReceipt(fixtureData, names);
    assert.equal(ok('verify', old.digest).receipt, old.receipt);
    assert.equal(hash(fs.readFileSync(join(fixtureData.base, 'receipts', old.receipt))), old.receipt);
    const { digest, files } = ok('digest');
    assert.notEqual(digest, old.digest);
    const upgrade = ok('install', digest);
    assert.equal(upgrade.changed, true);
    assert.equal(ok('verify', digest).receipt, upgrade.receipt);
    assert.equal(run('rollback', digest, digest).status, 1);
    assert.equal(ok('verify', digest).receipt, upgrade.receipt);
    const restored = ok('rollback', digest, old.digest);
    assert.equal(restored.receipt, old.receipt);
    assert.equal(fs.readFileSync(target, 'utf8'), old.launcher);
    assert.equal(ok('verify', old.digest).receipt, old.receipt);
    assert.equal(hash(fs.readFileSync(join(fixtureData.base, 'receipts', old.receipt))), old.receipt);
    assert.equal(files, 75);
  });
}

for (const [names, variable, pin, receiptPin] of [
  [former, 'AIGENTRY_TEST_READY46',
    'd02ee2614ca94c43754f629f2bf550c5482cb5359785c407bb3dffde25cd05d6',
    'e754bdf426085ac02e2656e24c26b4bd1e85e56de4685140f0e4b0d5cdfedba7'],
  [previousFiles, 'AIGENTRY_TEST_READY47',
    '9a5aa7fb6ea90380eac4ec7e457803e21182d79e43362d1a6c8f910247e17296',
    '4f6f1b1ca0986cf2a223ebd86e1fcc98c1d6a491df2173e53e8665cd848dcb9e'],
]) {
  const root = process.env[variable];
  test(`promote frozen ${names.length}-file release to 75 and refuse incompatible rollback`, {
    skip: root === undefined && `requires ${variable} archived release`,
  }, t => {
    assert.ok(root.trim(), variable);
    const data = fixture(t);
    const { base, target, ok, run } = data;
    const old = seedReceipt(data, names, { root, pin });
    assert.equal(old.receipt, receiptPin);
    assert.equal(ok('verify', pin).receipt, receiptPin);
    const { digest, files } = ok('digest');
    assert.equal(files, 75);
    assert.notEqual(digest, pin);
    const upgrade = ok('install', digest);
    assert.equal(upgrade.changed, true);
    assert.equal(upgrade.receipt, hash(JSON.stringify({ digest, previous: receiptPin })));
    const active = fs.readFileSync(target);
    function assertPreserved() {
      assert.deepEqual(fs.readFileSync(target), active);
      for (const [id, expected, paths] of [[receiptPin, pin, names], [upgrade.receipt, digest, current]]) {
        assert.equal(hash(fs.readFileSync(join(base, 'receipts', id))), id);
        const release = join(base, 'releases', expected);
        const entries = paths.map(name => [name, hash(fs.readFileSync(join(release, name)))]);
        assert.equal(hash(JSON.stringify(entries)), expected);
      }
      assert.equal(ok('verify', digest).receipt, upgrade.receipt);
    }
    assertPreserved();
    for (const [previous, phase] of [[digest, 'previous digest pin'], [pin, 'task store compatibility']]) {
      const result = run('rollback', digest, previous);
      assert.equal(result.status, 1);
      assert.equal(result.stderr.trim(), `Local release refused. Failed at ${phase}.`);
      assertPreserved();
    }
  });
}

// Both devices without lease and peer match the valid predecessor's count.
// A current release has no valid part: each new file, or any other file beside them, has to be there.
for (const [whole, missing] of [
  ...[...devices.map(name => [name]), [lease, peer]].map(missing => [deviceFiles, missing]),
  ...[...added, 'lib/registry.js'].map(name => [current, [name]]),
]) {
  const names = whole.filter(name => !missing.includes(name));
  test(`reject a self-consistent ${names.length}-file receipt missing ${missing.join(' and ')}`, t => {
    const data = fixture(t);
    assert.equal(names.length, whole === current ? 74 : missing.length === 2 ? 47 : 48);
    const partial = seedReceipt(data, names);
    const result = data.run('verify', partial.digest);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Local release refused/);
    assert.equal(result.stderr.trim(), 'Local release refused. Failed at receipt and release integrity.');
    assert.equal(fs.readFileSync(data.target, 'utf8'), partial.launcher);
  });
}
