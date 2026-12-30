import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, rmSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyPlan, assemblePackage, buildPlan, digestTree, loadContracts, loadIndex,
  observeCopies, PACKAGE_ROOT, runInstall, targetPath, TransactionError
} from '../modules/installer/index.mjs';

const archived = '@dmsdc-ai/aterm';
const pkg = name => name === 'aterm' ? archived : '@dmsdc-ai/aigentry-' + name;
const versions = { brain: '0.3.2', devkit: '0.1.14', telepty: '0.8.5', deliberation: '0.0.47' };

function metadata(path, name, version) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  writeFileSync(join(path, 'package.json'), JSON.stringify({ name: pkg(name), version }));
}

// Compare file identity as well as bytes, including prior journals and directory changes.
function snapshot(path) {
  const stat = lstatSync(path, { bigint: true });
  const contents = stat.isDirectory()
    ? readdirSync(path).sort().map(name => [name, snapshot(join(path, name))])
    : readFileSync(path);
  return [stat.ino, stat.mode, stat.ctimeNs, stat.mtimeNs, contents];
}

function fixture(t, action, oldVersion) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'archived-tx-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prefix = join(root, 'prefix');
  const artifactRoot = join(root, 'artifacts');
  mkdirSync(prefix, { mode: 0o700 });
  const catalog = { ...versions, logger: '1.0.0', aterm: '0.2.15' };
  const artifacts = Object.entries(catalog).map(([name, version]) => {
    const tree = join(artifactRoot, name);
    metadata(tree, name, version);
    return { pkg: pkg(name), version, path: name, digest: digestTree(tree).digest };
  });
  writeFileSync(join(artifactRoot, 'index.json'), JSON.stringify({ schema: 'aigentry.artifacts/v1', artifacts }));
  const input = { action, prefix, artifactRoot };
  const terminal = targetPath(prefix, archived);
  if (oldVersion) {
    metadata(terminal, 'aterm', oldVersion);
    writeFileSync(join(terminal, 'legacy.txt'), 'preserve this copy');
  }
  if (action === 'update') {
    for (const [name, version] of Object.entries(versions)) {
      metadata(targetPath(prefix, pkg(name)), name, name === 'brain' ? '0.3.1' : version);
    }
  }
  // A real optional placement supplies committed history for every refusal case.
  const seed = runInstall({ ...input, action: 'install', only: ['logger'], apply: true, skipPreflight: true });
  assert.deepEqual(seed.receipt.placed.map(item => item.pkg), [pkg('logger')]);
  return { root, input, terminal, journal: seed.receipt.journal };
}

for (const action of ['install', 'update']) {
  for (const selector of ['aterm', archived]) {
    test(`forced ${action} blocks explicit and mixed --only ${selector} without writes`, t => {
      const { root, input } = fixture(t, action, action === 'update' ? '0.2.14' : null);
      const app = join(root, 'app');
      assemblePackage(PACKAGE_ROOT, app);
      const before = snapshot(input.prefix);
      for (const args of [['--only', selector], ['--only', 'brain', '--only=' + selector]]) {
        const result = spawnSync(process.execPath, [
          join(app, 'bin/aigentry.js'), action, '--prefix', input.prefix, '--artifacts', input.artifactRoot,
          '--json', '--apply', '--force', ...args
        ], {
          cwd: root, encoding: 'utf8', timeout: 15000,
          env: { HOME: root, USERPROFILE: root, PATH: '', NODE_PATH: '', npm_config_offline: 'true' }
        });
        assert.ifError(result.error);
        assert.deepEqual(snapshot(input.prefix), before);
        assert.ok(result.status > 0, result.stderr);
        assert.ok(result.stdout.trim(), result.stderr);
        const report = JSON.parse(result.stdout);
        assert.equal(report.exitCode, result.status);
        assert.equal(report.applied, false);
        assert.equal(report.receipt, null);
        assert.equal(report.plan.action, action);
        assert.equal(report.plan.verdict, 'blocked');
        assert.equal(report.plan.exitCode, result.status);
        assert.equal(report.plan.writes, 0);
        assert.deepEqual(report.plan.steps.filter(s => s.pkg === archived || s.name === 'aterm'), []);
      }
    });
  }

  for (const old of [null, '0.2.14', '0.1.0']) {
    test(`default forced ${action} retains aterm ${old ?? 'absence'} and places supported packages`, t => {
      const { input, terminal, journal } = fixture(t, action, old);
      const before = old && snapshot(terminal);
      const history = snapshot(journal);
      const result = runInstall({ ...input, force: true, apply: true });
      assert.equal(result.exitCode, 0);
      assert.equal(result.applied, true);
      assert.deepEqual(result.plan.steps.filter(s => s.pkg === archived || s.name === 'aterm'), []);
      const expected = action === 'install' ? Object.keys(versions) : ['brain'];
      assert.deepEqual(result.receipt.placed.map(item => item.pkg).sort(), expected.map(pkg).sort());
      for (const name of expected) {
        const file = join(targetPath(input.prefix, pkg(name)), 'package.json');
        assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { name: pkg(name), version: versions[name] });
      }
      assert.deepEqual(snapshot(journal), history);
      if (old) assert.deepEqual(snapshot(terminal), before);
      else assert.equal(existsSync(terminal), false);
    });
  }

  test(`applyPlan rejects a stale ${action} before journalling even after a valid step`, t => {
    const { input, terminal } = fixture(t, action, action === 'update' ? '0.2.14' : null);
    const { prefix, artifactRoot } = input;
    const plan = buildPlan({ ...input, only: ['brain'] });
    assert.equal(plan.verdict, 'pass');
    assert.equal(plan.writes, 1);
    const artifact = loadIndex(artifactRoot).artifacts.find(entry => entry.pkg === archived);
    const { target } = observeCopies({ ...loadContracts(), prefix })[archived];
    const stale = {
      ...plan.steps[0], name: 'aterm', pkg: archived, target: terminal,
      declared: '^0.2.14', accepts: '^0.2.14', from: target?.version ?? null,
      ...(target && { preimage: target.identity }), to: artifact.version, artifact, state: action
    };
    const before = snapshot(prefix);
    for (const name of ['aterm', 'legacy-terminal']) {
      const supplied = {
        ...plan, steps: [...plan.steps, { ...stale, name }], writes: 2, summary: { total: 2, [action]: 2 }
      };
      assert.throws(() => applyPlan({ prefix, plan: supplied }), error =>
        error instanceof TransactionError && /aterm|archiv/i.test(error.message));
      assert.deepEqual(snapshot(prefix), before);
    }
  });
}
