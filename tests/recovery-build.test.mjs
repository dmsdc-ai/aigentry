import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openDataStore } from '../apps/server/store-api.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const operator = 'modules/installer/local-release.mjs';
const builder = join(project, 'tools/release/build-recovery.mjs');
const main = 'apps/server/main.mjs';
const baseline = process.env.AIGENTRY_TEST_RECOVERY_BASELINE === '1';
// Independently verified source → recovery digests.
const recoveryPins = new Map([
  ['c4e6524b2cf8e1b230bbeaeceddc9b73b0f452392ff6b3c214dfbd4d334ca6ce',
    '1f1adc07dbbe4b2aa33cbd95910fa25773f8d36fa67cb3edf36ec33712d0aa40'],
  ['5057c69c71c3de3bd15222753efe096012a159e6d3cdec71a3a9e013130a3a94',
    'acc9ecab7ea5e5ca40f4813f4d6a39eedbfce5e89a39aa54f91e1fd4fccd5f0a'],
  ['672bb9f6584d49dd750a24fe107cfe3a311fd72a8e73eba0b3bddb33de838fe3',
    'a7f186e58baca393f6a26780f365d768a0427b9a206e367b78d6fbf0677fe9c9'],
  ['c67c88264045122682e4af7b001df87b006b9954e901c4250f7ba0c8a0c1ccf1',
    '1e8dd4b1f331578afcaa7c3ea2e6805ea66c1d3599835a619182514340d302e5'],
]);
const operatorPin = 'e762445e149f0042c88e4325409830f60dc8122813e3b769250a6f9eb1d89bc5';

// Independent inventory in local-release digest order. Never copy test fixtures.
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
  operator,
];

function clean(path) {
  if (!fs.lstatSync(path).isDirectory()) return fs.unlinkSync(path);
  fs.chmodSync(path, 0o700);
  for (const item of fs.readdirSync(path)) clean(join(path, item));
  fs.rmdirSync(path);
}

function tree(root, metadata = false) {
  return fs.readdirSync(root).sort().map(name => {
    const path = join(root, name);
    const stat = fs.lstatSync(path, { bigint: true });
    const pin = metadata ? [stat.ino, stat.mode, stat.mtimeNs, stat.ctimeNs] : [];
    if (stat.isDirectory()) return [name, ...pin, tree(path, metadata)];
    if (stat.isSymbolicLink()) return [name, ...pin, 'link', fs.readlinkSync(path)];
    assert.ok(stat.isFile());
    return [name, ...pin, createHash('sha256').update(fs.readFileSync(path)).digest('hex')];
  });
}

function fixture(t) {
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'recovery-build-'));
  t.after(() => clean(root));
  const source = join(root, 'candidate');
  for (const name of inventory) {
    const path = join(source, name);
    fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path, fs.readFileSync(join(project, name)), { mode: 0o600 });
  }
  function run(args, refuse = false) {
    const result = spawnSync(process.execPath, args, {
      cwd: root, env: { HOME: root, PATH: '', TMPDIR: root }, encoding: 'utf8', timeout: 10000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    if (refuse) return assert.notEqual(result.status, 0);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  function measure(path) {
    const result = run([join(project, operator), 'digest', '--source', path]);
    assert.equal(result.files, inventory.length);
    assert.match(result.digest, /^[a-f0-9]{64}$/);
    return result.digest;
  }
  assert.equal(createHash('sha256').update(fs.readFileSync(join(project, operator))).digest('hex'), operatorPin);
  assert.equal(new Set(inventory).size, 75);
  const digest = measure(source);
  assert.ok(recoveryPins.has(digest), 'Unapproved candidate digest ' + digest);
  function build(out, pin = digest, input = source, refuse = false) {
    return run([builder, '--source', input, '--digest', pin, '--out', out], refuse);
  }
  return { root, source, digest, measure, build, run };
}

// Import before catching startup errors. A broken bundle cannot count as a refusal.
const probe = `
  import { Server } from 'node:net';
  import { pathToFileURL } from 'node:url';
  const { startServer } = await import(pathToFileURL(process.argv[2]));
  const listen = Server.prototype.listen;
  let calls = 0;
  Server.prototype.listen = function (...args) {
    calls++;
    return listen.apply(this, args);
  };
  // Only these codes are ever printed, and no other value of the error.
  const codes = ['EPERM', 'EACCES', 'EADDRINUSE', 'EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EMFILE', 'ENFILE', 'ENOBUFS'];
  let server, rejected = false, code;
  try { server = await startServer({ data: process.argv[3], port: 0 }); }
  catch (error) {
    rejected = true;
    if (calls > 0) {
      try { code = codes.find(known => known === error.code); } catch {}
      code ??= 'other';
    }
  }
  let records;
  if (!rejected) {
    try {
      const origin = 'http://127.0.0.1:' + server.address().port;
      const response = await fetch(origin + '/api/state', {
        headers: { Origin: origin, Connection: 'close' }, redirect: 'error', signal: AbortSignal.timeout(3000),
      });
      if (response.status !== 200) throw Error('State unavailable');
      records = (await response.json()).records;
    } finally { await new Promise(resolve => server.close(resolve)); }
  }
  console.log(JSON.stringify({ rejected, calls, records, code }));
`;

test('ordinary startup on isolated data roots', async t => {
  const { root, source, build, run } = fixture(t);
  // Reserve argv[1] so main.mjs cannot mistake the probe for direct CLI execution.
  const launch = (release, data) => run(['--input-type=module', '-e', probe, 'probe', join(release, main), data]);
  const shapes = ['missing', 'empty'];
  function prepare(shape) {
    const data = fs.mkdtempSync(join(root, shape + '-'));
    if (shape === 'empty') fs.mkdirSync(join(data, 'store'), { mode: 0o700 });
    return data;
  }
  for (const shape of shapes) {
    await t.test('candidate bootstrap ' + shape, () => {
      const data = prepare(shape);
      assert.deepEqual(launch(source, data), { rejected: false, calls: 1, records: [] });
      assert.ok(fs.statSync(join(data, 'store')).isDirectory());
    });
  }
  const release = baseline ? source : join(root, 'recovery');
  if (!baseline) build(release);
  await t.test('populated store preserves saved data', () => {
    const data = prepare('populated');
    const { store } = openDataStore(data);
    const change = { changeId: 'save-one', source: 'current', kind: 'note', id: 'example', base: 0,
      body: { title: 'Saved', project: 'demo', body: 'Original text', tags: '' } };
    const receipt = store.apply(change);
    const before = tree(data);
    const records = store.snapshot().records.map(({ source, kind, id, revision, body }) =>
      ({ source, kind, id, revision, body }));
    assert.equal(records.length, 1);
    assert.deepEqual(launch(release, data), { rejected: false, calls: 1, records });
    assert.deepEqual(tree(data), before);
    assert.deepEqual(openDataStore(data, { existing: true }).store.apply(change), { ...receipt, duplicate: true });
  });
  for (const shape of shapes) {
    await t.test('refuse ' + shape + ' store before listen or write', () => {
      const data = prepare(shape);
      const before = tree(data, true);
      const result = launch(release, data);
      assert.deepEqual({ ...result, after: tree(data, true) }, { rejected: true, calls: 0, after: before });
    });
  }
});

test('repeatable release pins and unchanged desktop surfaces', { skip: baseline }, t => {
  const { root, source, digest, build, measure } = fixture(t);
  fs.writeFileSync(join(source, 'ignored.txt'), 'outside inventory');
  const original = tree(source, true);
  const first = join(root, 'first');
  const second = join(root, 'second');
  const result = build(first);
  assert.deepEqual(result, { digest: measure(first), sourceDigest: digest });
  assert.equal(result.digest, recoveryPins.get(digest));
  assert.notEqual(result.digest, digest);
  assert.deepEqual(build(second), result);
  assert.equal(measure(second), result.digest);
  assert.deepEqual(tree(first), tree(second));
  assert.deepEqual(tree(source, true), original);
  fs.unlinkSync(join(source, 'ignored.txt'));
  const candidate = fs.readFileSync(join(source, main), 'utf8');
  const recovery = fs.readFileSync(join(first, main), 'utf8');
  assert.notEqual(candidate, recovery);
  // Keep both embedding entry points and the editor lifecycle byte-identical.
  const prefix = candidate.slice(0, candidate.indexOf('async function startLocal('));
  const suffix = candidate.slice(candidate.indexOf('  if (paired) {', prefix.length));
  assert.ok(prefix.includes('export async function startDesktopEditor'));
  assert.ok(suffix.includes('context.desktopReady = true'));
  assert.ok(recovery.startsWith(prefix) && recovery.endsWith(suffix));
  fs.writeFileSync(join(source, main), recovery);
  assert.deepEqual(tree(first), tree(source));
});

test('refused builds leave source, destination and siblings untouched', { skip: baseline }, t => {
  const { root, source, digest, build, measure } = fixture(t);
  const out = join(root, 'new');
  const occupied = join(root, 'occupied');
  const alias = join(root, 'alias');
  fs.mkdirSync(occupied, { mode: 0o700 });
  fs.symlinkSync(occupied, alias);
  fs.symlinkSync(source, join(root, 'linked-source'));
  function refuse(destination, pin = digest, input = source) {
    const before = tree(root, true);
    build(destination, pin, input, true);
    assert.deepEqual(tree(root, true), before);
  }
  refuse(out, (digest[0] === '0' ? '1' : '0') + digest.slice(1));
  refuse(out, digest.slice(1));
  const other = [...recoveryPins.keys()].find(pin => pin !== digest);
  assert.ok(other);
  refuse(out, other);
  refuse(occupied);
  fs.writeFileSync(join(occupied, 'keep'), 'preserve');
  refuse(occupied);
  refuse(join(alias, 'nested'));
  refuse(out, digest, join(root, 'linked-source'));
  refuse('relative-output');
  refuse(out, digest, 'candidate');
  refuse(join(source, 'nested'));
  fs.appendFileSync(join(source, 'apps/web/index.html'), '\n');
  refuse(out);
  refuse(out, other);
  refuse(out, measure(source));
  fs.copyFileSync(join(project, 'apps/web/index.html'), join(source, 'apps/web/index.html'));
  fs.appendFileSync(join(source, operator), '\n');
  refuse(out);
});
