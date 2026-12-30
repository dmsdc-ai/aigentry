import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assemblePackage, digestTree, PACKAGE_ROOT } from '../modules/installer/index.mjs';

const required = ['brain', 'deliberation', 'devkit', 'telepty'];
const selectors = ['aterm', '@dmsdc-ai/aterm'];

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'archived-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = join(root, 'app');
  const home = join(root, 'home');
  mkdirSync(home, { mode: 0o700 });
  assemblePackage(PACKAGE_ROOT, app);

  function run(expected, ...args) {
    const before = digestTree(root);
    const result = spawnSync(process.execPath, [join(app, 'bin', 'aigentry.js'), ...args], {
      cwd: home, encoding: 'utf8', timeout: 15000,
      env: {
        HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
        PATH: '', NODE_PATH: '', npm_config_offline: 'true',
        TELEPTY_PORT: '1' // keeps status away from a daemon on the default port
      }
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.deepEqual(readdirSync(home), [], 'unexpected files or directories in home/cwd');
    assert.deepEqual(digestTree(root), before, 'CLI changed the fixture');
    assert.equal(result.status, expected, result.stderr || result.stdout);
    return result;
  }
  return { root, app, run };
}

for (const action of ['install', 'update']) {
  for (const selector of selectors) {
    for (const selection of [
      ['--only', selector],
      ['--only', 'brain', '--only', selector],
      ['--only=' + selector, '--only=telepty']
    ]) {
      for (const flags of [[], ['--apply', '--force']]) {
        const args = [action, ...selection, ...flags, '--json'];
        test('without prefix blocks ' + args.join(' '), t => {
          const { run } = fixture(t);
          const { stdout, stderr } = run(1, ...args);
          assert.doesNotMatch(stderr, /--prefix DIR is required/i);
          const outcome = JSON.parse(stdout);
          assert.equal(outcome.action, action);
          assert.equal(outcome.exitCode, 1);
          assert.equal(outcome.applied, false);
          assert.equal(outcome.receipt, null);
          assert.equal(outcome.preflight.verdict, 'blocked');
          assert.equal(outcome.plan.prefix, null);
          assert.equal(outcome.plan.action, action);
          assert.equal(outcome.plan.verdict, 'blocked');
          assert.equal(outcome.plan.exitCode, 1);
          assert.deepEqual(outcome.plan.blocking, ['aterm']);
          assert.deepEqual(outcome.plan.steps, []);
          assert.equal(outcome.plan.writes, 0);
          assert.deepEqual(outcome.preflight.plan, outcome.plan);
        });
      }
    }

    test(action + ' refuses forced ' + selector + ' in human output', t => {
      const { root, run } = fixture(t);
      const prefix = join(root, 'prefix');
      mkdirSync(prefix, { mode: 0o700 });
      const { stdout, stderr } = run(1, action, '--prefix', prefix, '--only', selector, '--apply', '--force');
      const message = stdout + '\n' + stderr;
      assert.match(message, /\bblocked\b/i);
      assert.match(message, /aterm.*archived|archived.*aterm/i);
      assert.doesNotMatch(message, /nothing to do|re-run with --apply/i);
      assert.deepEqual(readdirSync(prefix), []);
    });
  }

  test(action + ' still requires a prefix for ordinary requests', t => {
    const { run } = fixture(t);
    for (const args of [[], ['--only', 'brain', '--json']]) {
      const { stdout, stderr } = run(2, action, ...args);
      assert.equal(stdout.trim(), '');
      assert.match(stderr, /--prefix DIR is required/);
      assert.ok(stderr.includes('Usage: aigentry ' + action));
    }
  });
}

test('help distinguishes detection from installation and limits force guidance', t => {
  const { run } = fixture(t);
  const { stdout } = run(0, '--help');
  const terminal = stdout.split(/\r?\n/).filter(line => /\baterm\b/i.test(line));
  assert.ok(terminal.length);
  assert.doesNotMatch(stdout, /--only[ =](?:@dmsdc-ai\/)?aterm\b|installed separately[^\n]*\baterm\b/i);
  const force = stdout.split(/\r?\n/).filter(line => line.includes('--force'));
  assert.ok(force.length, 'missing --force help');
  // Help offers --force only as an option of a writing verb, never as a way past a refusal.
  for (const line of force) assert.match(line, /^\s*aigentry (?:install|update|rollback|serve) .*\[--force\]/);
  if (/blocked preflight/i.test(stdout)) {
    assert.match(stdout, /(?:--force|forc\w*)[^\n]*(?:cannot|never|except|does not|won't|still blocked|advisory|only)|(?:aterm|archived)[^\n]*(?:even with|despite) --force/i);
  }
  for (const name of required) assert.ok(stdout.includes(name));
  // The compatibility report and the refusal say what help leaves out.
  const report = JSON.parse(run(1, 'compat', '--json').stdout);
  assert.match(report.components.find(row => row.pkg === selectors[1]).role, /detection[ -]only/i);
  for (const action of ['install', 'update']) {
    const refusal = run(1, action, '--only', 'aterm', '--apply', '--force').stdout;
    assert.match(refusal, /\baterm is archived and detection-only\b/i);
    assert.doesNotMatch(refusal, /--force|re-run with --apply/i);
  }
});

test('unfiltered status reports all four missing requirements and keeps aterm optional', t => {
  const { app, run } = fixture(t);
  const { dependencies } = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'));
  const status = JSON.parse(run(0, 'status', '--json').stdout);
  assert.equal(status.schema, 'aigentry.status/v1');
  const rows = status.components.filter(row => row.required);
  assert.deepEqual(rows.map(row => row.name).sort(), required);
  for (const row of rows) {
    assert.equal(row.kind, 'bundled');
    assert.equal(row.installed, false);
    assert.equal(row.state, 'missing');
    assert.match(row.declared, /^\^\d/);
    assert.equal(row.declared, dependencies[row.package]);
  }
  const terminal = status.components.find(row => row.package === selectors[1]);
  assert.equal(terminal.kind, 'bundled');
  assert.equal(terminal.required, false);
  assert.equal(terminal.installed, false);
  assert.equal(terminal.state, 'unavailable');
  assert.equal(terminal.declared, '^0.2.14');
  assert.equal(terminal.declared, dependencies[terminal.package]);
  assert.equal(status.compat.verdict, 'blocked');
  assert.deepEqual(status.compat.blocking.slice().sort(), required);
  const human = run(0, 's').stdout;
  assert.match(human, /\b0\/5 modules installed\b/);
  for (const name of required) assert.match(human, new RegExp('✗ ' + name + '\\s+✗ missing\\b'));
  assert.match(human, /– aterm\s+– optional\b/);
});
