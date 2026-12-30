import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { symlinkSync, chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { digestManagedTree } from '../modules/installer/artifacts.mjs';
import { predictPlacementDigests } from '../tools/release/placement-digests.mjs';

function sample() {
  const source = name => ({
    name, prefix: 'package', version: '1.0.0',
    integrity: 'sha512-' + createHash('sha512').update(name).digest('base64'),
  });
  const copy = (archive, path, content, executable = false) => ({
    archive, path, kind: 'file', executable, bytes: Buffer.byteLength(content),
    sha256: createHash('sha256').update(content).digest('hex'),
  });
  const projection = { depth: 3, entries: 7, tree_bytes: 5, file_bytes: 3 };
  const tree = {
    projection, baseline: { ...projection }, upper_bounds: [], over_budget: false,
    regular_files: 3, excluded: [], destinations: { '': 'app', 'node_modules/lib': 'dep' },
    directories: ['node_modules/lib', 'a/empty', 'node_modules', 'a'],
    regular_copies: {
      'a.txt': copy('app', 'a.txt', ''),
      'node_modules/lib/.x': copy('dep', '.x', 'xy'),
      'a/z': copy('app', 'a/z', 'abc', true),
    },
  };
  return {
    schema: 'fixture.placement/v1', test_only: true, activation: false, approval: false,
    validation: false, complete_inventory: true, missing: [],
    sources: { app: source('app'), dep: source('lib') },
    limits: { depth: 32, entries: 20000, tree_bytes: 256 * 2 ** 20, file_bytes: 32 * 2 ** 20 },
    trees: { local: { app: tree } },
  };
}

test('predicts the managed tree including empty directories and owner execution', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'placement-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const plan = sample();
  const tree = plan.trees.local.app;
  for (const dir of tree.directories) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, 'a.txt'), '');
  writeFileSync(join(root, 'node_modules/lib/.x'), 'xy');
  writeFileSync(join(root, 'a/z'), 'abc');
  for (const executable of process.platform === 'win32' ? [false] : [true, false]) {
    chmodSync(join(root, 'a/z'), executable ? 0o744 : 0o655);
    tree.regular_copies['a/z'].executable = executable;
    const original = structuredClone(plan);
    const result = predictPlacementDigests(plan);
    assert.deepEqual(result.trees.local.app, digestManagedTree(root));
    assert.deepEqual(result.totals, { trees: 1, files: 3, directories: 4, bytes: 5 });
    assert.equal(result.trusted, false);
    assert.deepEqual(plan, original);
  }
});

test('rejects incomplete plans and invalid placements before returning predictions', () => {
  for (const mutate of [
    p => { p.complete_inventory = false; },
    p => { p.missing.push('inventory'); },
    p => { p.activation = true; },
    p => { p.schema = 'unknown'; },
    p => { delete p.sources.dep; },
    (_, t) => { t.upper_bounds = ['depth']; },
    (_, t) => { t.regular_files = '3'; },
    (_, t) => { t.projection.entries++; },
    (_, t) => { t.projection.tree_bytes = '5'; },
    (_, t) => { t.projection.depth--; },
    (_, t) => { t.directories.push('a'); },
    (_, t) => { t.directories.push('A.txt'); },
    (_, t) => { t.directories.push('../escape'); },
    (_, t) => { t.directories.push('x/'.repeat(32) + 'z'); },
    (_, t) => { t.directories.pop(); },
    (_, t) => { t.destinations['node_modules/lib'] = 'app'; },
    (_, t, f) => { f.kind = 'symlink'; },
    (_, t, f) => { f.link = 'other'; },
    (_, t, f) => { f.archive = 'app'; },
    (_, t, f) => { f.path = 'node_modules/lib/.x'; f.archive = 'app'; },
    (_, t, f) => { f.bytes = '2'; },
    (_, t, f) => { f.bytes = 2.5; },
    (_, t, f) => { f.bytes = 32 * 2 ** 20 + 1; },
    (_, t, f) => { f.executable = 0; },
    (_, t, f) => { f.sha256 = 'bad'; },
  ]) {
    const plan = sample();
    const tree = plan.trees.local.app;
    mutate(plan, tree, tree.regular_copies['node_modules/lib/.x']);
    assert.throws(() => predictPlacementDigests(plan), TypeError, String(mutate));
  }
});

const cli = fileURLToPath(new URL('../tools/release/placement-digests.mjs', import.meta.url));

function planFile(t, contents) {
  const dir = mkdtempSync(join(tmpdir(), 'placement-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'plan.json');
  writeFileSync(file, contents);
  return file;
}

function runCli(...args) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function assertRejected(...args) {
  const { status, stdout } = runCli(...args);
  assert.ok(status > 0, 'expected a nonzero exit code');
  assert.equal(stdout, '');
}

test('CLI prints the same prediction as the API', t => {
  const plan = sample();
  const { status, stdout, stderr } = runCli(planFile(t, JSON.stringify(plan)));
  assert.equal(status, 0, stderr);
  assert.deepEqual(JSON.parse(stdout), predictPlacementDigests(plan));
});

test('CLI rejects an estimated tree', t => {
  const plan = sample();
  plan.trees.local.app.upper_bounds = ['depth'];
  assertRejected(planFile(t, JSON.stringify(plan)));
});

test('CLI rejects duplicate keys with equivalent JSON escapes', t => {
  const json = JSON.stringify(sample()).replace('"depth":3', '"d\\u0065pth":3,"depth":3');
  assertRejected(planFile(t, json));
});

test('CLI rejects malformed UTF-8 inside an otherwise valid version string', t => {
  const bytes = Buffer.from(JSON.stringify(sample()));
  const offset = bytes.indexOf('1.0.0');
  assert.ok(offset >= 0);
  bytes[offset] = 0xff;
  assertRejected(planFile(t, bytes));
});

test('CLI rejects a symlink to a valid temporary plan', t => {
  const file = planFile(t, JSON.stringify(sample()));
  const link = file + '.link';
  try {
    symlinkSync(file, link, 'file');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) {
      return t.skip('Symlink creation unavailable on this system (' + error.code + ')');
    }
    throw error;
  }
  assertRejected(link);
});

test('CLI rejects malformed JSON', t => {
  assertRejected(planFile(t, '{"schema":'));
});

test('CLI rejects missing and extra arguments', t => {
  assertRejected();
  assertRejected(planFile(t, JSON.stringify(sample())), 'extra');
});
