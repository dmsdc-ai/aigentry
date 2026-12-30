import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assemblePackage, digestTree, PACKAGE_ROOT } from '../modules/installer/index.mjs';
import { collectEvidence } from '../modules/terminals/evidence.mjs';
import { detectHost } from '../modules/terminals/hosts.mjs';

const archived = '@dmsdc-ai/aterm';
const required = { telepty: '0.8.5', devkit: '0.1.14', brain: '0.3.1', deliberation: '0.0.47' };
const commands = {
  telepty: ['telepty'], devkit: ['aigentry-devkit'], brain: ['aigentry-brain'],
  deliberation: ['deliberation-doctor', 'deliberation-install'], aterm: ['aterm']
};
const pkg = name => name === 'aterm' ? archived : '@dmsdc-ai/aigentry-' + name;
const terminal = row => row.name === 'aterm' || row.pkg === archived;
const json = file => JSON.parse(readFileSync(file, 'utf8'));

// The manifest and the command file it declares. Detection reads both and runs neither.
function metadata(directory, name, version) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const bin = Object.fromEntries(commands[name].map(command => [command, 'cli.js']));
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: pkg(name), version, bin }));
  writeFileSync(join(directory, 'cli.js'), "throw new Error('a fixture command was run');\n", { mode: 0o700 });
}

function fixture(t, versions = required) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'archive-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = join(root, 'app');
  const prefix = join(root, 'prefix');
  const bin = join(root, 'external', 'bin');
  const artifacts = join(root, 'artifacts');
  assemblePackage(PACKAGE_ROOT, app);
  for (const dir of [prefix, bin, artifacts]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [name, version] of Object.entries(versions)) {
    if (version) metadata(join(app, 'node_modules', pkg(name)), name, version);
  }
  function catalog(available) {
    const entries = Object.entries(available).map(([name, version]) => {
      const tree = join(artifacts, name);
      metadata(tree, name, version);
      return { pkg: pkg(name), version, path: name, digest: digestTree(tree).digest };
    });
    writeFileSync(join(artifacts, 'index.json'), JSON.stringify({ schema: 'aigentry.artifacts/v1', artifacts: entries }));
  }
  function cli(verb, ...args) {
    const result = spawnSync(process.execPath, [join(app, 'bin/aigentry.js'), verb, '--json', ...args], {
      cwd: root, encoding: 'utf8', timeout: 15000,
      // Port 1 keeps status and doctor away from a daemon on the default port.
      env: { HOME: root, USERPROFILE: root, PATH: bin, NODE_PATH: '', npm_config_offline: 'true', TELEPTY_PORT: '1' }
    });
    assert.ifError(result.error);
    assert.ok(result.stdout.trim(), result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(result.status, verb === 'status' ? 0 : report.exitCode, result.stderr);
    return report;
  }
  function plan(action, ...only) {
    const result = cli(action, '--prefix', prefix, '--artifacts', artifacts, ...only);
    assert.equal(result.applied, false);
    assert.equal(result.receipt, null);
    assert.equal(result.plan.action, action);
    assert.equal(result.plan.exitCode, result.exitCode);
    return result.plan;
  }
  return { app, prefix, bin, catalog, cli, plan };
}

test('five packages stay declared and four placement decisions exclude archived aterm', t => {
  const { app, prefix, catalog, plan } = fixture(t);
  const manifest = json(join(app, 'package.json'));
  catalog({ ...required, telepty: '0.8.9', aterm: '0.2.15' });
  const install = plan('install');
  const selected = plan('install', '--only', 'aterm');
  for (const [name, version] of Object.entries({ ...required, aterm: '0.2.14' })) {
    metadata(join(prefix, 'node_modules', pkg(name)), name, version);
  }
  const update = plan('update');
  const targeted = plan('update', '--only', 'aterm');
  const plans = { install, selected, update, targeted };
  const decisions = Object.fromEntries(Object.entries(plans).map(([key, value]) =>
    [key, value.steps.filter(terminal).map(step => step.state)]));
  const forbidden = Object.values(decisions).filter(states =>
    states.some(state => ['install', 'update'].includes(state))).length;
  t.diagnostic(JSON.stringify({ forbidden, decisions }));
  assert.equal(forbidden, 0);
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), [archived, ...Object.keys(required).map(pkg)].sort());
  assert.equal(manifest.dependencies[archived], '^0.2.14');
  for (const field of ['optionalDependencies', 'peerDependencies']) {
    for (const [key, value] of Object.entries(manifest[field] ?? {})) {
      assert.ok(key !== archived && !String(value).startsWith('npm:' + archived), field);
    }
  }
  for (const field of ['bundledDependencies', 'bundleDependencies']) {
    if (Array.isArray(manifest[field])) assert.ok(!manifest[field].includes(archived));
  }
  for (const [name, version] of Object.entries(required)) {
    assert.equal(manifest.dependencies[pkg(name)], '^' + version);
    assert.equal(install.steps.find(s => s.pkg === pkg(name))?.state, 'install');
  }
  assert.equal(update.steps.find(s => s.name === 'telepty')?.state, 'update');
  for (const value of Object.values(plans)) assert.deepEqual(value.steps.filter(terminal), []);
  for (const value of [selected, targeted]) assert.equal(value.writes, 0);
  for (const value of [install, update]) assert.equal(value.exitCode, 0);
});

test('no terminal artifact is needed to place the required packages', t => {
  const { catalog, plan } = fixture(t);
  catalog(required);
  const result = plan('install');
  t.diagnostic(JSON.stringify({ blocking: result.blocking, writes: result.writes }));
  assert.deepEqual(result.blocking, []);
  assert.equal(result.exitCode, 0);
  assert.equal(result.writes, Object.keys(required).length);
  assert.deepEqual(result.steps.filter(terminal), []);
});

for (const [version, state] of [[null, 'unavailable'], ['0.2.14', 'ok'], ['0.1.0', 'incompatible']]) {
  test('doctor and status with external aterm ' + (version ?? 'absent'), t => {
    const { bin, cli, catalog, plan } = fixture(t);
    if (version) {
      const installed = join(bin, '..', 'lib', 'node_modules', archived);
      metadata(installed, 'aterm', version);
      symlinkSync(join(installed, 'cli.js'), join(bin, 'aterm'));
    }
    const doctor = cli('doctor');
    const row = doctor.compat.components.find(terminal);
    const report = cli('status');
    const status = report.components.find(terminal);
    t.diagnostic(JSON.stringify({ version, state: row?.state, blocking: doctor.compat.blocking,
      independent: row?.copies.independent?.version, kind: status?.kind }));
    if (version) {
      catalog({ ...required, aterm: '0.2.15' });
      for (const action of ['install', 'update']) {
        const result = plan(action);
        assert.equal(result.exitCode, 0);
        assert.deepEqual(result.steps.filter(terminal), []);
      }
    }
    assert.deepEqual(doctor.compat.blocking, []);
    assert.equal(doctor.verdict, 'pass');
    assert.equal(doctor.exitCode, 0);
    assert.deepEqual(report.compat.blocking, []);
    assert.equal(report.compat.verdict, 'pass');
    for (const item of [row, status]) {
      assert.equal(item.kind, 'bundled');
      assert.equal(item.required, false);
      assert.equal(item.declared, '^0.2.14');
      assert.equal(item.state, state);
    }
    assert.equal(row.blocking, false);
    assert.equal(status.installed, Boolean(version));
    assert.equal(status.onPath, Boolean(version));
    assert.equal(status.source, version ? 'path' : null);
    assert.equal(status.version, version);
    assert.equal(row.copies.bundled, null);
    assert.equal(row.copies.independent?.version ?? null, version);
    const checks = doctor.checks.filter(item => item.id.startsWith('component.aterm.'));
    assert.deepEqual(checks.map(item => item.required), [false, false]);
    for (const { components } of [doctor.compat, report]) {
      assert.deepEqual(components.filter(item => item.required).map(item => [item.name, item.state]).sort(),
        Object.keys(required).sort().map(name => [name, 'ok']));
    }
  });
}

test('aterm host discovery preserves unverified marker diagnostics', () => {
  const host = detectHost(collectEvidence({
    env: { ATERM_SESSION_ID: 'fixture-session' }, stdin: {}, stdout: {}, cwd: '/fixture'
  }));
  assert.equal(host.id, 'aterm');
  assert.equal(host.session, 'fixture-session');
  assert.equal(host.state, 'unverified');
  assert.ok(host.detail);
});

for (const name of Object.keys(required)) {
  for (const [state, version] of [['missing', null], ['incompatible', '99.0.0']]) {
    test('doctor blocks ' + state + ' ' + name, t => {
      const { cli } = fixture(t, { ...required, [name]: version });
      const doctor = cli('doctor');
      const row = doctor.compat.components.find(item => item.name === name);
      t.diagnostic(JSON.stringify({ name, state: row.state, blocking: doctor.compat.blocking }));
      assert.equal(row.kind, 'bundled');
      assert.equal(row.required, true);
      assert.equal(row.declared, '^' + required[name]);
      assert.equal(row.state, state);
      assert.equal(row.blocking, true);
      assert.equal(doctor.verdict, 'blocked');
      assert.equal(doctor.exitCode, 1);
      assert.deepEqual(doctor.compat.blocking, [name]);
    });
  }
}
