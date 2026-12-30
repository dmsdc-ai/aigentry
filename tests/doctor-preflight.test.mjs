import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPlan, loadContracts } from '../modules/installer/index.mjs';

const source = fileURLToPath(new URL('../', import.meta.url));
const { manifest } = loadContracts(source);

// The published commands of each bundled package. doctor treats a package without them as broken.
const BINS = {
  aterm: ['aterm'], telepty: ['telepty'], devkit: ['aigentry-devkit'], brain: ['aigentry-brain'],
  deliberation: ['deliberation-doctor', 'deliberation-install']
};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'doctor-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const file of ['bin/aigentry.js', 'package.json', 'shared/contracts/compat.cjs',
    'shared/contracts/components.json']) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    copyFileSync(join(source, file), join(root, file));
  }
  // The entry loads lib/. modules/ stays absent: doctor must not need the installer.
  cpSync(join(source, 'lib'), join(root, 'lib'), { recursive: true });
  // Preloaded into the CLI: no socket is opened, and a service running on this host is never asked.
  writeFileSync(join(root, 'offline.cjs'), `require('node:http').request = () => {
  throw Object.assign(new Error('offline'), { code: 'ECONNREFUSED' });
};\n`);
  // Keep all component resolution local, including optional rows.
  for (const c of manifest.components) {
    const dir = join(root, 'node_modules', c.pkg);
    mkdirSync(dir, { recursive: true });
    const bins = BINS[c.name] || [];
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: c.pkg, version: c.declared ? c.declared.slice(1) : '1.0.0',
      bin: Object.fromEntries(bins.map((bin) => [bin, `${bin}.js`]))
    }));
    for (const bin of bins) writeFileSync(join(dir, `${bin}.js`), "throw new Error('never executed');\n");
  }
  return root;
}

function doctor(root) {
  const child = spawnSync(process.execPath, ['--require', join(root, 'offline.cjs'),
    join(root, 'bin/aigentry.js'), 'doctor', '--json'], {
    cwd: root, env: { PATH: join(root, 'bin'), HOME: root }, encoding: 'utf8', timeout: 10000
  });
  assert.ifError(child.error);
  const report = JSON.parse(child.stdout);
  assert.equal(report.schema, 'aigentry.doctor/v1');
  assert.equal(child.status, report.exitCode, child.stderr);
  return report;
}

test('doctor distinguishes an executable from a regular file on PATH',
  { skip: process.platform === 'win32' }, (t) => {
    const root = fixture(t);
    const file = join(root, 'bin/aigentry');
    const state = () => doctor(root).checks.find(c => c.id === 'meta.path').state;
    writeFileSync(file, '#!/bin/sh\nexit 1\n');
    chmodSync(file, 0o700);
    assert.equal(state(), 'ok');
    chmodSync(file, 0o600);
    assert.equal(state(), 'unavailable');
  });

function substitute(root) {
  const pkg = manifest.components.find(c => c.name === 'deliberation').pkg;
  writeFileSync(join(root, 'node_modules', pkg, 'package.json'),
    JSON.stringify({ name: 'unrelated-package', version: '0.0.47' }));
}

test('doctor cannot credit a different package with the required version', (t) => {
  const root = fixture(t);
  assert.equal(doctor(root).verdict, 'pass');
  substitute(root);
  const report = doctor(root);
  assert.notEqual(report.compat.components.find(c => c.name === 'deliberation').state, 'ok');
  assert.notEqual(report.exitCode, 0);
});

test('preflight plan rejects a misnamed independent copy as evidence of compatibility', (t) => {
  const root = fixture(t);
  const prefix = join(root, 'target');
  mkdirSync(prefix, { mode: 0o700 });
  const plan = () => buildPlan({ packageRoot: source, prefix, independentRoots: [root],
    only: ['deliberation'] });
  assert.equal(plan().steps[0].state, 'independent');
  substitute(root);
  assert.notEqual(plan().verdict, 'pass');
});
