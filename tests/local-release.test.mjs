import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const project = fileURLToPath(new URL('../', import.meta.url));
const operator = join(project, 'modules/installer/local-release.mjs');

function clean(path) {
  if (fs.lstatSync(path).isDirectory()) {
    fs.chmodSync(path, 0o700);
    for (const item of fs.readdirSync(path)) clean(join(path, item));
    fs.rmdirSync(path);
  } else fs.unlinkSync(path);
}

function fixture(t) {
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'release-'));
  t.after(() => clean(root));
  const source = join(root, 'snapshot');
  const prefix = join(root, "owner's prefix");
  const target = join(prefix, 'bin/aigentry');
  const base = join(prefix, 'share/aigentry');
  fs.mkdirSync(source);
  fs.mkdirSync(prefix);
  for (const name of ['package.json', 'ecosystem.json', 'bin', 'lib', 'shared', 'modules', 'apps', 'runtime/adapter']) {
    fs.cpSync(join(project, name), join(source, name), {
      recursive: true,
      filter: path => !path.split('/').at(-1).startsWith('.') &&
        (fs.lstatSync(path).isDirectory() || /\.(?:[cm]?js|json|svg|webmanifest|html|css)$/.test(path))
    });
  }
  function run(action, digest, refuse = false, previousDigest, ...flags) {
    const args = [operator, action];
    if (action !== 'digest') args.push('--prefix', prefix);
    if (['digest', 'install'].includes(action)) args.push('--source', source);
    if (digest) args.push('--digest', digest);
    if (previousDigest !== undefined) args.push('--previous-digest', previousDigest);
    args.push(...flags);
    const result = spawnSync(process.execPath, args, {
      cwd: root, env: { PATH: '', HOME: root }, encoding: 'utf8'
    });
    assert.equal(result.status, refuse ? 1 : 0, result.stderr);
    assert.ok(!(result.stdout + result.stderr).includes(root));
    if (refuse) return assert.match(result.stderr, /Local release refused/);
    return JSON.parse(result.stdout);
  }
  return { root, source, prefix, target, base, run };
}

test('real CLI, repeat, upgrade, restore exact bytes and roll back initial activation', t => {
  const { source, target, base, run } = fixture(t);
  const first = run('digest').digest;
  for (const name of ['.env', 'lib/unapproved.js', 'modules/unapproved.mjs', 'apps/web/private.json',
    'runtime/adapter/unapproved.mjs']) {
    fs.writeFileSync(join(source, name), 'private fixture');
  }
  assert.equal(run('digest').digest, first);
  const installed = run('install', first);
  const bytes = fs.readFileSync(target);
  const release = join(base, 'releases', first);
  assert.equal(installed.changed, true);
  assert.equal(run('install', first).changed, false);
  const report = run('verify', first);
  assert.equal(report.statusExit, 0);
  assert.equal(report.doctorExit, 1);
  assert.equal(report.doctor, 'blocked');
  assert.ok(report.missing > 0);
  assert.equal(fs.statSync(release).mode & 0o777, 0o500);
  assert.ok(fs.existsSync(join(release, 'apps/web/index.html')));
  for (const name of ['.env', 'lib/unapproved.js', 'modules/unapproved.mjs', 'apps/web/private.json',
    'runtime/adapter/unapproved.mjs']) {
    assert.equal(fs.existsSync(join(release, name)), false);
  }
  fs.appendFileSync(join(source, 'apps/web/index.html'), '\n');
  run('install', first, true);
  const second = run('digest').digest;
  assert.notEqual(first, second);
  const update = run('install', second);
  run('verify', first, true);
  const updatedBytes = fs.readFileSync(target);
  run('rollback', second, true, second);
  assert.deepEqual(fs.readFileSync(target), updatedBytes);
  run('rollback', second, true);
  assert.deepEqual(fs.readFileSync(target), updatedBytes);
  assert.equal(run('rollback', second, false, first).digest, first);
  assert.deepEqual(fs.readFileSync(target), bytes);
  assert.equal(run('verify', first).receipt, installed.receipt);
  assert.ok(fs.existsSync(join(base, 'receipts', update.receipt)));
  assert.ok(fs.existsSync(join(base, 'releases', second)));
  run('rollback', first, true);
  assert.deepEqual(fs.readFileSync(target), bytes);
  assert.equal(run('rollback', first, false, undefined, '--remove-initial').digest, null);
  assert.equal(fs.existsSync(target), false);
});

test('reject missing pin, unknown file, symlinks and held lock', t => {
  const { source, root, prefix, target, run } = fixture(t);
  const digest = run('digest').digest;
  run('install', undefined, true);
  const lock = join(prefix, '.aigentry-release.lock');
  fs.mkdirSync(lock);
  run('install', digest, true);
  fs.rmdirSync(lock);
  fs.symlinkSync(root, dirname(target));
  run('install', digest, true);
  fs.unlinkSync(dirname(target));
  fs.mkdirSync(dirname(target));
  fs.writeFileSync(target, 'existing', { mode: 0o500 });
  run('install', digest, true);
  assert.equal(fs.readFileSync(target, 'utf8'), 'existing');
  fs.unlinkSync(target);
  fs.symlinkSync(join(root, 'missing'), target);
  run('install', digest, true);
  assert.ok(fs.lstatSync(target).isSymbolicLink());
  fs.renameSync(join(source, 'shared'), join(root, 'shared'));
  fs.symlinkSync(join(root, 'shared'), join(source, 'shared'));
  run('digest', undefined, true);
});

test('failed probe preserves launcher and missing receipt blocks changes', t => {
  const { source, target, base, run } = fixture(t);
  const digest = run('digest').digest;
  const { receipt } = run('install', digest);
  const original = fs.readFileSync(target);
  fs.writeFileSync(join(source, 'bin/aigentry.js'), 'process.exit(2)');
  run('install', run('digest').digest, true);
  assert.deepEqual(fs.readFileSync(target), original);
  run('verify', digest);
  fs.unlinkSync(join(base, 'receipts', receipt));
  run('rollback', digest, true);
  run('install', digest, true);
  assert.deepEqual(fs.readFileSync(target), original);
});

test('reject content drift even with original permissions restored', t => {
  const { base, run } = fixture(t);
  const digest = run('digest').digest;
  run('install', digest);
  const file = join(base, 'releases', digest, 'apps/web/index.html');
  fs.chmodSync(file, 0o600);
  fs.appendFileSync(file, 'drift');
  fs.chmodSync(file, 0o400);
  run('verify', digest, true);
  run('install', digest, true);
});
