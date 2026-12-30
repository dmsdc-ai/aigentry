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
  function run(action, digest, event) {
    const args = [];
    if (event && event !== 'observe') {
      const setup = `import fs from 'node:fs';
        import { join, dirname } from 'node:path';
        import { syncBuiltinESMExports } from 'node:module';
        (${fault})(${JSON.stringify(event)});
        syncBuiltinESMExports();`;
      args.push('--import', 'data:text/javascript,' + encodeURIComponent(setup));
    }
    args.push(operator, action);
    if (action !== 'digest') args.push('--prefix', prefix);
    if (['digest', 'install'].includes(action)) args.push('--source', source);
    if (digest) args.push('--digest', digest);
    const result = spawnSync(process.execPath, args, {
      cwd: root, env: { PATH: '', HOME: root }, encoding: 'utf8', timeout: 30000
    });
    assert.ifError(result.error);
    if (event) return result;
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  return { root, source, prefix, target, base, run };
}

function refused(result) {
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /Local release refused/);
}

// Only the child operator receives this filesystem fault. The product and
// health probes run unchanged. Both competing writes and short writes hit disk.
function fault(event) {
  const { renameSync, linkSync, writeFileSync } = fs;
  const root = process.cwd();
  const target = join(root, "owner's prefix/bin/aigentry");
  const receipts = join(root, "owner's prefix/share/aigentry/receipts");
  function compete(publish) {
    return (from, to, ...args) => {
      if (to === target) writeFileSync(to, 'competitor', { flag: 'wx', mode: 0o500 });
      return publish(from, to, ...args);
    };
  }
  if (event === 'compete') {
    fs.renameSync = compete(renameSync);
    fs.linkSync = compete(linkSync);
  } else {
    fs.writeFileSync = (path, data, options) => {
      if (typeof path !== 'string' || dirname(path) !== receipts)
        return writeFileSync(path, data, options);
      writeFileSync(path, data.slice(0, 8), options);
      writeFileSync(join(root, 'interrupted'), path);
      throw Object.assign(new Error('short write'), { code: 'ENOSPC' });
    };
  }
}

test('first activation preserves a competing launcher created at publication', t => {
  const { run, target } = fixture(t);
  const result = run('install', run('digest').digest, 'compete');
  assert.equal(fs.readFileSync(target, 'utf8'), 'competitor');
  refused(result);
});

test('current digest alone cannot authorize a predecessor', t => {
  const { run, target, source } = fixture(t);
  const first = run('digest').digest;
  run('install', first);
  fs.appendFileSync(join(source, 'apps/web/index.html'), '\n');
  const second = run('digest').digest;
  assert.notEqual(first, second);
  run('install', second);
  const before = fs.readFileSync(target);
  const result = run('rollback', second, 'observe');
  assert.ok(before.equals(fs.readFileSync(target)), 'rollback switched launcher with only current pin');
  refused(result);
  run('verify', second);
});

for (const upgrade of [false, true]) {
  test('short receipt write and recovery during ' + (upgrade ? 'upgrade' : 'first install'), t => {
    const { root, target, base, source, run } = fixture(t);
    const first = run('digest').digest;
    if (upgrade) {
      run('install', first);
      fs.appendFileSync(join(source, 'apps/web/index.html'), '\n');
    }
    const before = upgrade ? fs.readFileSync(target) : null;
    const pin = run('digest').digest;
    refused(run('install', pin, 'interrupt'));
    const path = fs.readFileSync(join(root, 'interrupted'), 'utf8');
    if (upgrade) {
      assert.deepEqual(fs.readFileSync(target), before);
      run('verify', first);
    } else assert.equal(fs.existsSync(target), false);
    const partial = fs.existsSync(path);
    if (partial) assert.equal(fs.statSync(path).size, 8);
    const retry = run('install', pin, 'observe');
    if (retry.status === 1 && partial) {
      // Simulate supervised quarantine of only our known, unreferenced fragment.
      refused(retry);
      assert.equal(dirname(path), join(base, 'receipts'));
      fs.renameSync(path, join(root, 'quarantine'));
      const recovered = run('install', pin);
      assert.equal(run('verify', pin).receipt, recovered.receipt);
      assert.equal(path, join(base, 'receipts', recovered.receipt));
      assert.fail('retry blocked by partial final receipt until manual quarantine');
    }
    assert.equal(retry.status, 0, retry.stderr);
    const receipt = run('verify', pin).receipt;
    assert.ok(!partial || path !== join(base, 'receipts', receipt), 'partial final receipt');
  });
}

test('legacy component is untouched, unexecuted and absent from probe discovery', t => {
  const { prefix, run } = fixture(t);
  const pin = run('digest').digest;
  const baseline = run('install', pin);
  const legacy = join(prefix, 'bin/aterm');
  const metadata = join(prefix, 'lib/node_modules/@dmsdc-ai/aterm/package.json');
  fs.mkdirSync(dirname(metadata), { recursive: true });
  const script = '#!/bin/sh\necho invoked > ../invoked\n';
  const pkg = JSON.stringify({ name: '@dmsdc-ai/aterm', version: '0.2.14' });
  fs.writeFileSync(legacy, script, { mode: 0o700 });
  fs.writeFileSync(metadata, pkg);
  const observed = run('verify', pin);
  assert.equal(fs.existsSync(join(prefix, 'invoked')), false);
  assert.equal(fs.readFileSync(legacy, 'utf8'), script);
  assert.equal(fs.readFileSync(metadata, 'utf8'), pkg);
  assert.equal(observed.missing, baseline.missing, 'probe discovered legacy package');
});
