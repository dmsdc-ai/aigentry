/**
 * Installer surface: bin/aigentry.js + modules/installer/* (node --test).
 *
 *   node --test tests/installer.test.mjs
 *
 * Two kinds of assertion, both offline:
 *   * the CLI driven as a child process (`node bin/aigentry.js install …`), so exit codes
 *     and output are observed the way an operator observes them;
 *   * direct calls into modules/installer/*, which is where the digest, transaction and
 *     argv guarantees actually live.
 *
 * Offline by construction. Every artifact root, prefix, data directory and assembled
 * package is built in a fresh temporary directory; nothing is downloaded, no registry is
 * contacted, no service is started and no live tree is touched. The one process these
 * tests ever spawn besides the CLI itself is a synthetic `apps/server/main.mjs` fixture
 * that records its own argv and exits — which is exactly how the no-shell guarantee of
 * `serve` is proven rather than asserted.
 *
 * Placement: this file expects to live at <package>/tests/installer.test.mjs next to
 * <package>/bin/aigentry.js and <package>/modules/installer/. Groups whose preconditions
 * are absent are skipped with a reason rather than reported as passes.
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const CLI = join(ROOT, 'bin', 'aigentry.js');
const PKG_FILE = join(ROOT, 'package.json');
const COMPAT_FILE = join(ROOT, 'shared', 'contracts', 'compat.cjs');
const MANIFEST_FILE = join(ROOT, 'shared', 'contracts', 'components.json');
const INSTALLER_FILE = join(ROOT, 'modules', 'installer', 'index.mjs');

const exists = (p) => fs.existsSync(p);

const cliSkip = !exists(CLI) ? `bin/aigentry.js is not at ${CLI}`
  : !exists(PKG_FILE) ? 'package.json is absent (CLI not installed in a package tree)'
    : !exists(COMPAT_FILE) ? 'shared/contracts/compat.cjs is absent'
      : !exists(MANIFEST_FILE) ? 'shared/contracts/components.json is absent'
        : !exists(INSTALLER_FILE) ? 'modules/installer/index.mjs is absent' : false;

/** Permission-based expectations need POSIX modes and a non-root user to mean anything. */
const posixSkip = cliSkip
  || (process.platform === 'win32' && 'POSIX directory permissions are required')
  || (typeof process.getuid === 'function' && process.getuid() === 0
    && 'running as root: permissions are not enforced');

const installer = cliSkip ? null : await import(pathToFileURL(INSTALLER_FILE).href);
const compat = cliSkip ? null : createRequire(import.meta.url)(COMPAT_FILE);

// ── fixtures ────────────────────────────────────────────────────────────────

function tempDir(prefix) {
  const dir = fs.mkdtempSync(join(fs.realpathSync.native(os.tmpdir()), prefix));
  return fs.realpathSync.native(dir);
}

function writeFile(path, text, mode = 0o600) {
  fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path, text, { mode });
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const installedVersion = (target) => readJson(join(target, 'package.json')).version;

/** Recursive listing used to prove a plan or a preflight changed nothing on disk. */
function listing(dir) {
  const out = [];
  const walk = (current, rel) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = join(current, name);
      const stat = fs.lstatSync(full);
      out.push(`${rel}${name} ${stat.isDirectory() ? 'd' : 'f'} ${(stat.mode & 0o7777).toString(8)} ${stat.isDirectory() ? '-' : stat.size}`);
      if (stat.isDirectory()) walk(full, `${rel}${name}/`);
    }
  };
  walk(dir, '');
  return out;
}

/** No user file, no installed sibling and, because the port is invalid, no daemon probe. */
const PRIVATE_HOME = tempDir('aigentry-home-');
after(() => fs.rmSync(PRIVATE_HOME, { recursive: true, force: true }));
const ISOLATED = Object.freeze({
  HOME: PRIVATE_HOME, USERPROFILE: PRIVATE_HOME, PATH: '', NODE_PATH: '', TELEPTY_PORT: '0'
});

/** Run a CLI as a child process. Never a shell; never the network. */
function run(args, options = {}) {
  const result = spawnSync(process.execPath, [options.cli || CLI, ...args], {
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, NO_COLOR: '1', ...ISOLATED, ...(options.env || {}) }
  });
  assert.equal(result.error, undefined, `spawn failed: ${result.error && result.error.message}`);
  assert.equal(result.signal, null, `CLI was killed by ${result.signal}`);
  return {
    code: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    all: (result.stdout || '') + (result.stderr || '')
  };
}

/**
 * A PATH with no sibling global prefix on it. Several assertions below count exactly how
 * many components a plan writes, and an unrelated global install on the developer's own
 * PATH would otherwise be discovered as an independent copy and change that count.
 */
const NO_SIBLINGS = Object.freeze({ PATH: '', NODE_PATH: '' });

const slug = (pkg, version) => `${pkg.replace('@', '').replace('/', '-')}-${version}`;

/** One unpacked artifact tree: a real package.json plus a byte of content. */
function makeArtifactTree(root, pkg, version, extra = {}) {
  const dir = join(root, slug(pkg, version));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFile(join(dir, 'package.json'), JSON.stringify({ name: pkg, version, main: 'index.js' }));
  writeFile(join(dir, 'index.js'), `module.exports = ${JSON.stringify(version)};\n`);
  for (const [rel, text] of Object.entries(extra)) writeFile(join(dir, rel), text);
  return dir;
}

/**
 * A local artifact root: one tree per (pkg, version) and an index.json whose digests are
 * the real tree digests. This is the trusted drop an operator is expected to place.
 */
function makeArtifactRoot(specs) {
  const root = tempDir('aigentry-artifacts-');
  const artifacts = specs.map(({ pkg, version, extra }) => {
    const dir = makeArtifactTree(root, pkg, version, extra);
    return { pkg, version, path: basename(dir), digest: installer.digestTree(dir).digest };
  });
  writeFile(join(root, 'index.json'),
    JSON.stringify({ schema: 'aigentry.artifacts/v1', artifacts }, null, 2));
  return { root, artifacts };
}

/** '^0.2.14' → '0.2.14': the lowest version the declared range accepts. */
const lowestAccepted = (range) => String(range).replace(/^[\^~>=v\s]+/, '');
const declaredComponents = () => readJson(MANIFEST_FILE).components.filter((c) => c.declared != null);

/** Declared, bundled and detected, but archived: this installer never selects it. */
const ARCHIVED_PKG = '@dmsdc-ai/aterm';

/** What an install from local artifacts places: the required components. */
function installableComponents() {
  const found = declaredComponents().filter((c) => c.pkg !== ARCHIVED_PKG);
  assert.deepEqual(found.map((c) => c.name), ['telepty', 'devkit', 'brain', 'deliberation']);
  return found;
}

/** An artifact root covering every declared production dependency of this package. */
function artifactsForManifest(override = {}) {
  return makeArtifactRoot(declaredComponents()
    .map((c) => ({ pkg: c.pkg, version: override[c.pkg] || lowestAccepted(c.declared) })));
}

const syntheticComponent = (name, pkg, declared, required = true) => ({
  name, pkg, bin: null, role: null,
  kind: required ? 'bundled' : 'optional',
  required, declared,
  gate: { accepts: declared || '*', blocking: required }
});

const syntheticManifest = (components) => ({
  schema: 'aigentry.components/v1',
  manifestVersion: '1.0.0',
  package: { name: 'synthetic', version: '1.0.0', engines: { node: '>=18' } },
  policy: { blockOn: ['missing', 'incompatible'] },
  components
});

/** Build a plan straight from plan.mjs: pure, writes nothing. */
function planWith({ manifest, index, prefix, action = 'install', observed = {}, only }) {
  return installer.planFor({
    manifest, compat, index, prefix, action, observed, only,
    unsafeTargets: {},
    targetPathFor: (pkg) => installer.targetPath(prefix, pkg)
  });
}

const stateOf = (plan, name) => plan.steps.find((step) => step.name === name).state;

/** A synthetic local UI runtime that records its own argv into the data directory. */
const RUNTIME_SOURCE = `import * as fs from 'node:fs';
import { join } from 'node:path';
const argv = process.argv.slice(2);
const data = argv[argv.indexOf('--data') + 1];
fs.writeFileSync(join(data, 'argv.json'), JSON.stringify(argv), { mode: 0o600 });
`;

/** An assembled package (bin/modules/shared/apps + package.json) with that runtime in it. */
function assembleWithRuntime() {
  const base = tempDir('aigentry-assembled-');
  const dest = join(base, 'pkg');
  const assembled = installer.assemblePackage(ROOT, dest);
  const entry = join(dest, 'apps', 'server', 'main.mjs');
  writeFile(entry, RUNTIME_SOURCE);
  return { base, dest, entry, assembled, cli: join(dest, 'bin', 'aigentry.js') };
}

// ── artifacts.mjs: a local, digest-verified artifact store ──────────────────

test('the artifact index is validated and a malformed one is refused', { skip: cliSkip }, () => {
  const { root } = makeArtifactRoot([{ pkg: 'alpha', version: '1.0.0' }]);
  const index = installer.loadIndex(root);
  assert.equal(index.artifacts.length, 1);
  assert.equal(index.artifacts[0].pkg, 'alpha');
  assert.equal(index.artifacts[0].root, join(root, 'alpha-1.0.0'));

  const base = tempDir('aigentry-badindex-');
  assert.throws(() => installer.loadIndex(join(base, 'absent')), /does not exist/);
  assert.throws(() => installer.loadIndex(base), /no index\.json/);

  const cases = {
    'wrong schema': { schema: 'nope', artifacts: [{ pkg: 'a', version: '1.0.0', path: 'a', digest: 'f'.repeat(64) }] },
    'no artifacts': { schema: 'aigentry.artifacts/v1', artifacts: [] },
    'escaping path': { schema: 'aigentry.artifacts/v1', artifacts: [{ pkg: 'a', version: '1.0.0', path: '../outside', digest: 'f'.repeat(64) }] },
    'absolute path': { schema: 'aigentry.artifacts/v1', artifacts: [{ pkg: 'a', version: '1.0.0', path: '/etc', digest: 'f'.repeat(64) }] },
    'short digest': { schema: 'aigentry.artifacts/v1', artifacts: [{ pkg: 'a', version: '1.0.0', path: 'a', digest: 'abc' }] },
    'bad version': { schema: 'aigentry.artifacts/v1', artifacts: [{ pkg: 'a', version: 'latest', path: 'a', digest: 'f'.repeat(64) }] },
    'duplicate': {
      schema: 'aigentry.artifacts/v1',
      artifacts: [
        { pkg: 'a', version: '1.0.0', path: 'a', digest: 'f'.repeat(64) },
        { pkg: 'a', version: '1.0.0', path: 'b', digest: 'e'.repeat(64) }
      ]
    }
  };
  for (const [why, body] of Object.entries(cases)) {
    const dir = tempDir('aigentry-badindex-');
    writeFile(join(dir, 'index.json'), JSON.stringify(body));
    assert.throws(() => installer.loadIndex(dir), { name: 'ArtifactError' }, `accepted an index with a ${why}`);
  }
  writeFile(join(base, 'index.json'), 'not json at all');
  assert.throws(() => installer.loadIndex(base), /not valid JSON/);
});

test('a tree digest is stable, content-sensitive and refuses a symlink', { skip: cliSkip }, () => {
  const root = tempDir('aigentry-digest-');
  const tree = makeArtifactTree(root, 'alpha', '1.0.0', { 'lib/deep.js': 'export default 1;\n' });
  const first = installer.digestTree(tree);
  assert.equal(installer.digestTree(tree).digest, first.digest, 'the digest is not stable');
  assert.equal(first.files, 3);

  const copy = join(root, 'copy');
  const copied = installer.copyTree(tree, copy);
  assert.equal(copied.digest, first.digest, 'a faithful copy digests differently from its source');

  writeFile(join(copy, 'index.js'), 'module.exports = "tampered";\n');
  assert.notEqual(installer.digestTree(copy).digest, first.digest, 'a changed byte kept the digest');

  if (process.platform !== 'win32') {
    const withLink = makeArtifactTree(root, 'beta', '1.0.0');
    fs.symlinkSync(join(withLink, 'index.js'), join(withLink, 'link.js'));
    assert.throws(() => installer.digestTree(withLink), /symlink/);
  }
});

test('an artifact is trusted only when its tree matches the declared digest', { skip: cliSkip }, () => {
  const { root } = makeArtifactRoot([{ pkg: 'alpha', version: '1.0.0' }]);
  const index = installer.loadIndex(root);
  const entry = index.artifacts[0];
  assert.equal(installer.verifyArtifact(entry).digest, entry.digest);

  // Tamper after the index was written: exactly the case a digest exists for.
  writeFile(join(entry.root, 'index.js'), 'module.exports = "swapped";\n');
  assert.throws(() => installer.verifyArtifact(entry), /failed its content digest check/);

  // A tree that disagrees with the index about what it is.
  const other = makeArtifactRoot([{ pkg: 'beta', version: '2.0.0' }]);
  const beta = installer.loadIndex(other.root).artifacts[0];
  assert.throws(() => installer.verifyArtifact({ ...beta, pkg: 'gamma' }), /declares package name/);
  assert.throws(() => installer.verifyArtifact({ ...beta, version: '9.9.9', digest: beta.digest }),
    { name: 'ArtifactError' });
});

test('a copied tree is private, executable bits survive, and overlap is refused',
  { skip: posixSkip }, () => {
    const root = tempDir('aigentry-copy-');
    const tree = makeArtifactTree(root, 'alpha', '1.0.0');
    fs.chmodSync(join(tree, 'index.js'), 0o755);
    const before = installer.digestTree(tree).digest;

    const dest = join(root, 'copied');
    assert.equal(installer.copyTree(tree, dest).digest, before,
      'the executable bit was lost or gained in the copy');
    assert.equal(fs.lstatSync(dest).mode & 0o7777, 0o700);
    assert.equal(fs.lstatSync(join(dest, 'index.js')).mode & 0o7777, 0o700, 'an executable file is not 0700');
    assert.equal(fs.lstatSync(join(dest, 'package.json')).mode & 0o7777, 0o600, 'a plain file is not 0600');

    assert.throws(() => installer.copyTree(tree, dest), /already exists/);
    assert.throws(() => installer.copyTree(tree, join(tree, 'inside')), /overlaps its source/);
  });

test('an assembled package carries bin, lib, modules, shared and apps, and still runs',
  { skip: cliSkip }, () => {
    const { dest, assembled, cli } = assembleWithRuntime();
    for (const name of ['bin', 'lib', 'modules', 'shared']) {
      assert.ok(assembled.roots.includes(name), `the assembly dropped ${name}/`);
    }
    assert.equal(assembled.roots.includes('apps'), exists(join(ROOT, 'apps')),
      'apps/ was reported as assembled without being in the source package');
    for (const file of [
      join(dest, 'package.json'),
      join(dest, 'bin', 'aigentry.js'),
      join(dest, 'modules', 'installer', 'index.mjs'),
      join(dest, 'modules', 'recovery', 'backup.mjs'),
      join(dest, 'shared', 'contracts', 'components.json'),
      join(dest, 'apps', 'server', 'main.mjs')
    ]) {
      assert.ok(exists(file), `the assembled package is missing ${file}`);
    }

    // The assembled copy is a working CLI, which is the point of assembling those roots.
    const version = run(['version'], { cli });
    assert.equal(version.code, 0, version.all);
    assert.equal(version.stdout.trim(), readJson(PKG_FILE).version);

    assert.throws(() => installer.assemblePackage(ROOT, dest), /already exists/);
    const bare = tempDir('aigentry-bare-');
    writeFile(join(bare, 'package.json'), '{"name":"bare","version":"0.0.0"}');
    assert.throws(() => installer.assemblePackage(bare, join(bare, 'out')), /has no bin\/ directory/);
  });

// ── plan.mjs: what would change, decided without changing anything ──────────

test('an install plan installs what is missing and leaves an in-range copy alone',
  { skip: cliSkip }, () => {
    const prefix = tempDir('aigentry-plan-');
    const { root } = makeArtifactRoot([
      { pkg: 'alpha', version: '1.0.0' }, { pkg: 'alpha', version: '1.2.0' },
      { pkg: 'alpha', version: '2.0.0' }, { pkg: '@scope/beta', version: '0.1.0' }
    ]);
    const index = installer.loadIndex(root);
    const manifest = syntheticManifest([
      syntheticComponent('alpha', 'alpha', '^1.0.0'),
      syntheticComponent('beta', '@scope/beta', '^0.1.0')
    ]);

    const fresh = planWith({ manifest, index, prefix });
    assert.equal(fresh.verdict, 'pass');
    assert.equal(fresh.writes, 2);
    assert.equal(stateOf(fresh, 'alpha'), 'install');
    // 2.0.0 exists in the index but is outside ^1.0.0: it must never be selected.
    assert.equal(fresh.steps.find((s) => s.name === 'alpha').to, '1.2.0');

    const satisfied = planWith({
      manifest, index, prefix,
      observed: { alpha: { target: { version: '1.0.0', root: installer.targetPath(prefix, 'alpha') } } }
    });
    assert.equal(stateOf(satisfied, 'alpha'), 'satisfied', 'install moved an in-range copy');
    assert.equal(satisfied.writes, 1);

    const stale = planWith({
      manifest, index, prefix,
      observed: { alpha: { target: { version: '0.9.0', root: installer.targetPath(prefix, 'alpha') } } }
    });
    assert.equal(stateOf(stale, 'alpha'), 'update', 'an out-of-range copy was left in place');
    assert.equal(stale.steps.find((s) => s.name === 'alpha').to, '1.2.0');
    assert.equal(stale.assertions.appliedAnything, false);
    assert.equal(stale.assertions.downloads, false);
    assert.equal(listing(prefix).length, 0, 'planning wrote something into the prefix');
  });

test('an update plan moves an in-range copy forward and never installs a new one',
  { skip: cliSkip }, () => {
    const prefix = tempDir('aigentry-planupdate-');
    const { root } = makeArtifactRoot([
      { pkg: 'alpha', version: '1.0.0' }, { pkg: 'alpha', version: '1.2.0' },
      { pkg: 'beta', version: '1.0.0' }
    ]);
    const index = installer.loadIndex(root);
    const manifest = syntheticManifest([
      syntheticComponent('alpha', 'alpha', '^1.0.0'),
      syntheticComponent('beta', 'beta', '^1.0.0')
    ]);
    const plan = planWith({
      manifest, index, prefix, action: 'update',
      observed: { alpha: { target: { version: '1.0.0', root: installer.targetPath(prefix, 'alpha') } } }
    });
    assert.equal(stateOf(plan, 'alpha'), 'update');
    assert.equal(stateOf(plan, 'beta'), 'absent', 'update installed a component that was absent');
    assert.equal(plan.writes, 1);
  });

test('a required component with no in-range artifact blocks the plan', { skip: cliSkip }, () => {
  const prefix = tempDir('aigentry-planblock-');
  const { root } = makeArtifactRoot([{ pkg: 'alpha', version: '0.3.0' }]);
  const index = installer.loadIndex(root);
  const manifest = syntheticManifest([syntheticComponent('alpha', 'alpha', '^1.0.0')]);
  const plan = planWith({ manifest, index, prefix });
  assert.equal(stateOf(plan, 'alpha'), 'unavailable');
  assert.deepEqual([...plan.blocking], ['alpha']);
  assert.equal(plan.verdict, 'blocked');
  assert.equal(plan.exitCode, 1);
  assert.equal(plan.writes, 0);
  assert.throws(() => installer.applyPlan({ plan, prefix }), /blocked/);
  assert.equal(exists(join(prefix, 'node_modules')), false, 'a blocked plan created node_modules');
});

test('an optional component is skipped unless --only asks for it', { skip: cliSkip }, () => {
  const prefix = tempDir('aigentry-planopt-');
  const { root } = makeArtifactRoot([{ pkg: 'extra', version: '1.0.0' }]);
  const index = installer.loadIndex(root);
  const manifest = syntheticManifest([syntheticComponent('extra', 'extra', null, false)]);

  const bare = planWith({ manifest, index, prefix });
  assert.equal(stateOf(bare, 'extra'), 'skipped');
  assert.equal(bare.writes, 0);
  assert.equal(bare.verdict, 'pass', 'an optional component blocked the plan');

  const asked = planWith({ manifest, index, prefix, only: ['extra'] });
  assert.equal(stateOf(asked, 'extra'), 'install');
  assert.equal(asked.writes, 1);
});

test('an independent copy outside the prefix keeps a component out of the plan',
  { skip: cliSkip }, () => {
    const prefix = tempDir('aigentry-planindep-');
    const elsewhere = tempDir('aigentry-independent-');
    const { root } = makeArtifactRoot([{ pkg: 'telepty', version: '0.6.6' }]);
    const index = installer.loadIndex(root);
    const manifest = syntheticManifest([syntheticComponent('telepty', 'telepty', '^0.6.6')]);

    const plan = planWith({
      manifest, index, prefix,
      observed: { telepty: { target: null, independent: { version: '0.6.9', root: elsewhere } } }
    });
    assert.equal(stateOf(plan, 'telepty'), 'independent');
    assert.equal(plan.writes, 0, 'a second copy was planned over an independent one');
    assert.equal(plan.verdict, 'pass');
    assert.ok(/independent copy v0\.6\.9/.test(plan.steps[0].detail), plan.steps[0].detail);

    // An independent copy *outside* the declared range does not excuse the component.
    const stale = planWith({
      manifest, index, prefix,
      observed: { telepty: { target: null, independent: { version: '0.5.0', root: elsewhere } } }
    });
    assert.equal(stateOf(stale, 'telepty'), 'install');
  });

// ── transaction.mjs: all or nothing, and revertible afterwards ──────────────

test('applying a plan places every tree in one journalled transaction', { skip: posixSkip }, () => {
  const prefix = tempDir('aigentry-tx-');
  const { root } = makeArtifactRoot([
    { pkg: 'alpha', version: '1.0.0' }, { pkg: '@scope/beta', version: '2.1.0' }
  ]);
  const index = installer.loadIndex(root);
  const manifest = syntheticManifest([
    syntheticComponent('alpha', 'alpha', '^1.0.0'),
    syntheticComponent('beta', '@scope/beta', '^2.0.0')
  ]);
  const plan = planWith({ manifest, index, prefix });
  const receipt = installer.applyPlan({ plan, prefix });

  assert.equal(receipt.committed, true);
  assert.equal(receipt.placed.length, 2);
  assert.equal(receipt.displaced.length, 0);
  for (const placed of receipt.placed) {
    assert.ok(exists(join(placed.target, 'package.json')), `${placed.pkg} was not placed`);
    assert.equal(installedVersion(placed.target), placed.version);
    assert.equal(installer.digestTree(placed.target).digest, placed.digest,
      'the placed tree does not match the digest the journal recorded');
  }
  assert.equal(fs.lstatSync(join(prefix, 'node_modules')).mode & 0o7777, 0o700);
  assert.equal(fs.lstatSync(join(prefix, 'node_modules', '@scope')).mode & 0o7777, 0o700);

  const tx = installer.loadTransaction(prefix, receipt.id);
  const steps = tx.records.map((r) => r.step);
  assert.equal(steps[0], 'begin');
  assert.equal(steps.at(-1), 'committed');
  assert.equal(steps.filter((s) => s === 'staged').length, 2);
  assert.equal(steps.filter((s) => s === 'placed').length, 2);
  assert.deepEqual(installer.listTransactions(prefix), [receipt.id]);
  assert.throws(() => installer.loadTransaction(prefix, 'tx-nonsense'), /unrecognized form/);
  assert.throws(() => installer.loadTransaction(prefix, 'tx-20200101T000000Z-aaaaaaaaaaaa'),
    /no transaction with that id/);
});

test('a failure part way through the commit rolls the whole transaction back',
  { skip: posixSkip }, () => {
    const prefix = tempDir('aigentry-txfail-');
    const { root } = makeArtifactRoot([
      { pkg: 'alpha', version: '1.0.0' }, { pkg: '@scope/beta', version: '1.0.0' }
    ]);
    const index = installer.loadIndex(root);
    const manifest = syntheticManifest([
      syntheticComponent('alpha', 'alpha', '^1.0.0'),
      syntheticComponent('beta', '@scope/beta', '^1.0.0')
    ]);
    // node_modules/ accepts a new entry; the scope directory does not. The first component
    // is placed, the second cannot be, and the first must therefore come back out.
    fs.mkdirSync(join(prefix, 'node_modules'), { mode: 0o700 });
    fs.mkdirSync(join(prefix, 'node_modules', '@scope'), { mode: 0o500 });

    const plan = planWith({ manifest, index, prefix });
    assert.equal(plan.writes, 2);
    try {
      assert.throws(() => installer.applyPlan({ plan, prefix }), (error) => {
        assert.equal(error.name, 'TransactionError');
        assert.equal(error.rolledBack, true, `rollback did not complete: ${error.message}`);
        assert.match(error.message, /rolled back/);
        return true;
      });
      assert.equal(exists(join(prefix, 'node_modules', 'alpha')), false,
        'the first component was left installed by a failed transaction');
      assert.equal(exists(join(prefix, 'node_modules', '@scope', 'beta')), false);

      const [id] = installer.listTransactions(prefix);
      const steps = installer.loadTransaction(prefix, id).records.map((r) => r.step);
      assert.ok(steps.includes('placed'), 'the test did not reach the commit phase');
      assert.equal(steps.at(-1), 'rolled-back', `journal ended with ${steps.at(-1)}`);
      assert.ok(!steps.includes('committed'), 'a failed transaction was journalled as committed');
    } finally {
      fs.chmodSync(join(prefix, 'node_modules', '@scope'), 0o700);
    }
  });

test('a tampered artifact is refused during staging and nothing is placed', { skip: cliSkip }, () => {
  const prefix = tempDir('aigentry-txtamper-');
  const { root } = makeArtifactRoot([{ pkg: 'alpha', version: '1.0.0' }]);
  const index = installer.loadIndex(root);
  const manifest = syntheticManifest([syntheticComponent('alpha', 'alpha', '^1.0.0')]);
  const plan = planWith({ manifest, index, prefix });

  writeFile(join(index.artifacts[0].root, 'index.js'), 'module.exports = "evil";\n');
  assert.throws(() => installer.applyPlan({ plan, prefix }), (error) => {
    assert.equal(error.name, 'TransactionError');
    assert.match(error.message, /failed its content digest check/);
    assert.equal(error.rolledBack, true);
    return true;
  });
  assert.equal(exists(join(prefix, 'node_modules', 'alpha')), false);
  const [id] = installer.listTransactions(prefix);
  const steps = installer.loadTransaction(prefix, id).records.map((r) => r.step);
  assert.ok(!steps.includes('placed'), 'a tampered artifact reached the commit phase');
});

test('an update displaces the previous tree, keeps it, and rollback restores it',
  { skip: posixSkip }, () => {
    const prefix = tempDir('aigentry-txupdate-');
    const manifest = syntheticManifest([syntheticComponent('alpha', 'alpha', '^1.0.0')]);
    const first = makeArtifactRoot([{ pkg: 'alpha', version: '1.0.0' }]);
    const second = makeArtifactRoot([
      { pkg: 'alpha', version: '1.0.0' }, { pkg: 'alpha', version: '1.3.0' }
    ]);
    const target = installer.targetPath(prefix, 'alpha');

    const install = installer.applyPlan({
      plan: planWith({ manifest, index: installer.loadIndex(first.root), prefix }),
      prefix
    });
    assert.equal(installedVersion(target), '1.0.0');

    // Observation is the real thing here: the plan is built from what is on disk.
    const observed = installer.observeCopies({ compat, manifest, prefix, independentRoots: [] });
    assert.equal(observed.alpha.target.version, '1.0.0');
    const update = installer.applyPlan({
      plan: planWith({
        manifest, index: installer.loadIndex(second.root), prefix, action: 'update', observed
      }),
      prefix
    });
    assert.equal(installedVersion(target), '1.3.0');
    assert.equal(update.displaced.length, 1, 'the previous tree was not displaced');
    assert.equal(readJson(join(update.displaced[0].backup, 'package.json')).version, '1.0.0',
      'the displaced tree was not kept under the transaction');

    const reverted = installer.revertTransaction({ prefix, id: update.id });
    assert.equal(reverted.reverted, true);
    assert.deepEqual([...reverted.removed], ['alpha']);
    assert.equal(installedVersion(target), '1.0.0', 'rollback did not restore the previous version');
    assert.throws(() => installer.revertTransaction({ prefix, id: update.id }), /already been reverted/);

    // The first transaction is still revertible, and reverting it removes the component.
    const undoInstall = installer.revertTransaction({ prefix, id: install.id });
    assert.equal(undoInstall.restored.length, 0);
    assert.equal(exists(target), false, 'reverting the install left the component behind');
  });

test('a rollback refuses a tree that changed after it was placed', { skip: cliSkip }, () => {
  const prefix = tempDir('aigentry-txdrift-');
  const { root } = makeArtifactRoot([{ pkg: 'alpha', version: '1.0.0' }]);
  const manifest = syntheticManifest([syntheticComponent('alpha', 'alpha', '^1.0.0')]);
  const receipt = installer.applyPlan({
    plan: planWith({ manifest, index: installer.loadIndex(root), prefix }), prefix
  });
  writeFile(join(receipt.placed[0].target, 'index.js'), 'module.exports = "edited in place";\n');

  assert.throws(() => installer.revertTransaction({ prefix, id: receipt.id }),
    /changed since this transaction placed it/);
  assert.ok(exists(receipt.placed[0].target), 'the refused revert moved the tree anyway');

  // --force is the documented way to say "revert it anyway".
  const forced = installer.revertTransaction({ prefix, id: receipt.id, force: true });
  assert.equal(forced.reverted, true);
  assert.equal(exists(receipt.placed[0].target), false);
});

test('the install prefix is never created and an unsafe one is refused', { skip: posixSkip }, () => {
  const base = tempDir('aigentry-prefixguard-');
  const absent = join(base, 'not-there');
  assert.throws(() => installer.assertPrefix(absent), /does not exist/);
  assert.equal(exists(absent), false, 'assertPrefix created the prefix');

  const asFile = join(base, 'a-file');
  writeFile(asFile, 'not a prefix');
  assert.throws(() => installer.assertPrefix(asFile), /not a directory/);

  if (process.platform !== 'win32') {
    const real = join(base, 'real');
    fs.mkdirSync(real, { mode: 0o700 });
    const link = join(base, 'a-link');
    fs.symlinkSync(real, link);
    assert.throws(() => installer.assertPrefix(link), /symlink/);
  }

  // A target that is a symlink or a plain file is reported before any plan is applied.
  const prefix = tempDir('aigentry-prefixtarget-');
  const target = installer.targetPath(prefix, 'alpha');
  writeFile(target, 'squatting on the target path');
  assert.match(installer.unsafeTargetReason(target), /not a directory/);
  assert.equal(installer.unsafeTargetReason(join(prefix, 'node_modules', 'absent')), null);
});

// ── runtime.mjs: node apps/server/main.mjs --data <dir> --port <n> ──────────

test('the local UI runtime is resolved as a fact, present or not', { skip: cliSkip }, () => {
  const { dest } = assembleWithRuntime();
  const present = installer.resolveRuntime(dest);
  assert.equal(present.present, true);
  assert.equal(present.entry, join(dest, 'apps', 'server', 'main.mjs'));

  const bare = tempDir('aigentry-noruntime-');
  const absent = installer.resolveRuntime(bare);
  assert.equal(absent.present, false);
  assert.match(absent.detail, /apps\/server\/main\.mjs is not part of this package/);
  assert.throws(() => installer.startRuntime({ packageRoot: bare, data: bare, port: 7777 }),
    /local UI runtime is unavailable/);
});

test('the runtime argv is exactly --data DIR --port N and nothing else', { skip: cliSkip }, () => {
  const entry = '/pkg/apps/server/main.mjs';
  assert.deepEqual(installer.runtimeArgv(entry, { data: '/var/data', port: 7777 }),
    [entry, '--data', '/var/data', '--port', '7777']);
});

test('a port must be an explicit unprivileged integer', { skip: cliSkip }, () => {
  assert.equal(installer.assertPort(1024), 1024);
  assert.equal(installer.assertPort('65535'), 65535);
  for (const bad of [80, 1023, 65536, 0, -1, 'abc', '08080', '7777.5', '', null, undefined]) {
    assert.throws(() => installer.assertPort(bad), { name: 'RuntimeError' }, `accepted port ${bad}`);
  }
});

test('the data directory must already exist and is never created', { skip: posixSkip }, () => {
  const base = tempDir('aigentry-data-');
  const absent = join(base, 'not-there');
  assert.throws(() => installer.assertDataDirectory(absent), /does not exist/);
  assert.equal(exists(absent), false, 'assertDataDirectory created the directory');
  const asFile = join(base, 'a-file');
  writeFile(asFile, 'x');
  assert.throws(() => installer.assertDataDirectory(asFile), /not a directory/);
  assert.equal(installer.assertDataDirectory(base), base);
});

test('start spawns node with an argv array, never a shell, and not at all on a dry run',
  { skip: cliSkip }, () => {
    const { dest, entry } = assembleWithRuntime();
    const data = tempDir('aigentry-startdata-');
    const calls = [];
    const spy = (command, argv, options) => {
      calls.push({ command, argv, options });
      return { status: 0, signal: null };
    };

    const dry = installer.startRuntime({ packageRoot: dest, data, port: '7777', dryRun: true, spawn: spy });
    assert.equal(dry.started, false);
    assert.deepEqual(dry.argv, [entry, '--data', data, '--port', '7777']);
    assert.equal(calls.length, 0, 'a dry run spawned a process');

    const started = installer.startRuntime({ packageRoot: dest, data, port: 7777, spawn: spy });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, process.execPath);
    assert.deepEqual(calls[0].argv, [entry, '--data', data, '--port', '7777']);
    assert.equal(calls[0].options.shell, false, 'start asked for a shell');
    assert.equal(started.started, true);
    assert.equal(started.code, 0);
  });

// ── the CLI itself ──────────────────────────────────────────────────────────

test('help lists the installer verbs and keeps the existing ones', { skip: cliSkip }, () => {
  const r = run(['help']);
  assert.equal(r.code, 0);
  for (const needle of ['aigentry status', 'aigentry compat', 'aigentry doctor',
    'aigentry sync', 'aigentry devices', 'aigentry backup', 'aigentry preflight',
    'aigentry install', 'aigentry update', 'aigentry rollback', 'aigentry start', 'aigentry serve',
    '--artifacts DIR', '--apply', 'Exit codes: 0 ok']) {
    assert.ok(r.stdout.includes(needle), `help is missing: ${needle}`);
  }
});

test('the existing status table and exit codes are untouched', { skip: cliSkip }, () => {
  const bare = run([]);
  assert.equal(bare.code, 0);
  assert.equal(run(['status']).stdout, bare.stdout);
  assert.equal(run(['s']).stdout, bare.stdout);
  assert.ok(bare.stdout.includes('Module           Version     CLI'), 'status table header changed');
  assert.equal(run(['status', '--nope']).code, 2);
  const unknown = run(['frobnicate']);
  assert.equal(unknown.code, 1);
  assert.ok(unknown.stderr.includes('Unknown command'));
});

test('the installer verbs are asynchronous, and their options are strict',
  { skip: cliSkip }, async () => {
    const require = createRequire(import.meta.url);
    const cli = require(CLI);
    const { createRuntime } = require(join(ROOT, 'lib', 'commands.js'));
    const { EXIT, SERVE_VERB, findVerb } = require(join(ROOT, 'lib', 'registry.js'));
    const { parseInstallerArgs } = require(join(ROOT, 'lib', 'install.js'));
    const { parseServeArgs } = require(join(ROOT, 'lib', 'serve.js'));
    assert.equal(SERVE_VERB, 'serve');
    assert.equal(findVerb('start').module, undefined, 'the service verb is routed to the local UI');
    const printed = [];
    const rt = createRuntime({ out: (text) => printed.push(text), err: () => {} });
    for (const verb of ['preflight', 'install', 'update', 'serve', 'rollback']) {
      assert.ok(findVerb(verb).module, `${verb} has no route of its own`);
      const pending = cli.main([verb, '--nope'], rt);
      assert.ok(pending instanceof Promise, `${verb} did not return a promise from main()`);
      assert.equal(await pending, EXIT.USAGE, `${verb} accepted an unknown option`);
    }
    assert.deepEqual(printed, [], 'a usage error was printed as a result');
    assert.deepEqual(parseInstallerArgs('install', ['--prefix', '/p', '--artifacts', '/a', '--apply']).options,
      { only: [], prefix: '/p', artifacts: '/a', apply: true });
    assert.equal(parseInstallerArgs('install', ['--prefix=/p']).options.prefix, '/p');
    assert.deepEqual(parseInstallerArgs('install', ['--only', 'aterm', '--only', 'telepty']).options.only,
      ['aterm', 'telepty']);
    assert.deepEqual(parseServeArgs(['--dry-run']), { dryRun: true });
    assert.ok(parseInstallerArgs('install', ['--nope']).usage);
    assert.ok(parseInstallerArgs('install', ['--prefix']).usage);
    assert.ok(parseInstallerArgs('install', ['--apply=yes']).usage);
    assert.ok(parseServeArgs(['--prefix', '/p']).usage, 'serve accepted --prefix');
  });

test('missing or unknown options are usage errors on every installer verb', { skip: cliSkip }, () => {
  const prefix = tempDir('aigentry-usage-');
  assert.equal(run(['install']).code, 2);
  assert.equal(run(['update']).code, 2);
  assert.equal(run(['install', '--prefix']).code, 2);
  assert.equal(run(['install', '--prefix', prefix, '--bogus']).code, 2);
  assert.equal(run(['preflight', '--bogus']).code, 2);
  assert.equal(run(['rollback', '--prefix', prefix]).code, 2);
  assert.equal(run(['rollback']).code, 2);
  assert.equal(run(['serve']).code, 2);
  assert.equal(run(['serve', '--data', prefix]).code, 2);
  assert.equal(run(['serve', '--data', prefix, '--port', '80']).code, 2);
  assert.equal(run(['serve', '--data', prefix, '--port', 'abc']).code, 2);
  assert.equal(run(['serve', '--data', prefix, '--port', '7777', '--bogus']).code, 2);
  // `start` is the service verb. It refuses the UI options before it looks for a service.
  assert.equal(run(['start', '--data', prefix, '--port', '7777']).code, 2);
  assert.deepEqual(listing(prefix), [], 'a usage error wrote into the prefix');
});

test('preflight is read-only, schema-stable and changes nothing', { skip: cliSkip }, () => {
  const prefix = tempDir('aigentry-preflight-');
  const { root } = artifactsForManifest();
  const before = listing(prefix);

  const text = run(['preflight', '--prefix', prefix, '--artifacts', root], { env: NO_SIBLINGS });
  const json = run(['preflight', '--prefix', prefix, '--artifacts', root, '--json'], { env: NO_SIBLINGS });
  assert.ok([0, 1, 7].includes(text.code), `preflight returned ${text.code}`);
  assert.equal(json.code, text.code, 'preflight --json disagrees with preflight');

  const report = JSON.parse(json.stdout);
  assert.equal(report.schema, 'aigentry.installer.preflight/v1');
  assert.equal(report.exitCode, json.code);
  assert.equal(report.assertions.readOnly, true);
  assert.equal(report.assertions.downloads, false);
  assert.equal(report.assertions.installVerified, false);
  for (const id of ['installer.package', 'installer.runtime', 'installer.artifacts',
    'installer.prefix', 'installer.plan', 'installer.artifact.digests', 'compat.components']) {
    assert.ok(report.checks.some((c) => c.id === id), `preflight is missing the ${id} check`);
  }
  assert.equal(report.checks.find((c) => c.id === 'installer.package').state, 'ok');
  assert.equal(report.plan.writes, installableComponents().length);
  assert.deepEqual(listing(prefix), before, 'preflight wrote into the prefix');
  assert.equal(exists(join(prefix, 'node_modules')), false);

  // Without a prefix or artifacts the unknowns are reported as unknown, never as a pass.
  const bare = JSON.parse(run(['preflight', '--json'], { env: NO_SIBLINGS }).stdout);
  assert.ok(bare.inconclusive.includes('installer.artifacts'));
  assert.ok(bare.inconclusive.includes('installer.prefix'));
  assert.equal(bare.exitCode, 7);
});

test('install plans by default and writes nothing without --apply', { skip: cliSkip }, () => {
  const prefix = tempDir('aigentry-planonly-');
  const { root } = artifactsForManifest();
  const before = listing(prefix);

  const text = run(['install', '--prefix', prefix, '--artifacts', root], { env: NO_SIBLINGS });
  assert.equal(text.code, 0, text.all);
  assert.ok(text.stdout.includes('plan only (nothing was written)'), text.stdout);
  assert.ok(text.stdout.includes('Re-run with --apply'), text.stdout);
  assert.deepEqual(listing(prefix), before, 'a plan-only install wrote into the prefix');

  const json = JSON.parse(run(['install', '--prefix', prefix, '--artifacts', root, '--json'],
    { env: NO_SIBLINGS }).stdout);
  assert.equal(json.applied, false);
  assert.equal(json.receipt, null);
  assert.equal(json.plan.schema, 'aigentry.installer.plan/v1');
  assert.equal(json.plan.writes, installableComponents().length);
  assert.equal(json.plan.assertions.appliedAnything, false);
  assert.deepEqual(listing(prefix), before);
});

test('archived selectors block the whole request even with --apply --force', (t) => {
  const archived = '@dmsdc-ai/aterm';
  const brain = '@dmsdc-ai/aigentry-brain';
  const { root } = makeArtifactRoot([{ pkg: archived, version: '0.2.15' }, { pkg: brain, version: '0.3.2' }]);
  const prefix = tempDir('aigentry-archived-');
  t.after(() => {
    for (const dir of [prefix, root]) fs.rmSync(dir, { recursive: true, force: true });
  });
  for (const action of ['install', 'update']) {
    if (action === 'update') {
      for (const [name, version] of [[archived, '0.2.14'], [brain, '0.3.1']]) {
        writeFile(join(prefix, 'node_modules', name, 'package.json'), JSON.stringify({ name, version }));
      }
    }
    const before = installer.digestTree(prefix).digest;
    for (const selector of ['aterm', archived]) {
      for (const names of [[selector], ['brain', selector], [selector, 'brain']]) {
        const result = run([action, '--prefix', prefix, '--artifacts', root,
          ...names.flatMap((name) => ['--only', name]), '--apply', '--force', '--json'], { env: NO_SIBLINGS });
        assert.equal(result.code, 1, result.all);
        const { plan, applied, receipt } = JSON.parse(result.stdout);
        assert.equal(plan.verdict, 'blocked');
        assert.deepEqual(plan.blocking, ['aterm']);
        assert.equal(plan.exitCode, result.code);
        assert.equal(plan.writes, 0);
        assert.ok(plan.steps.every((step) => step.pkg !== archived && step.name !== 'aterm'));
        assert.equal(applied, false);
        assert.equal(receipt, null);
        assert.equal(installer.digestTree(prefix).digest, before);
      }
    }
  }
});

test('install --apply places every required component and rollback undoes it',
  { skip: posixSkip }, () => {
    const prefix = tempDir('aigentry-apply-');
    const { root } = artifactsForManifest();
    const components = installableComponents();

    const applied = run(['install', '--prefix', prefix, '--artifacts', root, '--apply', '--json'],
      { env: NO_SIBLINGS });
    assert.equal(applied.code, 0, applied.all);
    const outcome = JSON.parse(applied.stdout);
    assert.equal(outcome.applied, true);
    assert.equal(outcome.action, 'install');
    assert.equal(outcome.receipt.placed.length, components.length);
    for (const component of components) {
      const target = join(prefix, 'node_modules', ...component.pkg.split('/'));
      assert.ok(exists(target), `${component.pkg} was not installed`);
      assert.equal(installedVersion(target), lowestAccepted(component.declared));
    }

    // A second install is a no-op: everything is already in range.
    const again = JSON.parse(run(['install', '--prefix', prefix, '--artifacts', root, '--apply', '--json'],
      { env: NO_SIBLINGS }).stdout);
    assert.equal(again.plan.writes, 0, 'a satisfied prefix was rewritten');
    assert.equal(again.applied, false);
    assert.equal(again.exitCode, 0);

    const listed = JSON.parse(run(['rollback', '--prefix', prefix, '--list', '--json']).stdout);
    assert.deepEqual(listed.transactions, [outcome.receipt.id]);

    const back = run(['rollback', '--prefix', prefix, '--transaction', outcome.receipt.id, '--json']);
    assert.equal(back.code, 0, back.all);
    for (const component of components) {
      assert.equal(exists(join(prefix, 'node_modules', ...component.pkg.split('/'))), false,
        `${component.pkg} survived the rollback`);
    }
    const second = run(['rollback', '--prefix', prefix, '--transaction', outcome.receipt.id]);
    assert.equal(second.code, 1);
    assert.ok(second.stderr.includes('already been reverted'), second.stderr);
  });

test('install --apply refuses a prefix that does not exist and creates nothing',
  { skip: cliSkip }, () => {
    const base = tempDir('aigentry-noprefix-');
    const absent = join(base, 'not-there');
    const { root } = artifactsForManifest();
    const r = run(['install', '--prefix', absent, '--artifacts', root, '--apply']);
    assert.equal(r.code, 1);
    assert.equal(exists(absent), false, 'the CLI created its own prefix');
    assert.ok(!/placed/i.test(r.stdout), 'success was claimed for a refused prefix');
  });

test('install --apply fails closed on a tampered artifact and installs nothing',
  { skip: cliSkip }, () => {
    // One selected artifact at a time. --force skips the preflight verdict, never the digest.
    for (const { pkg } of installableComponents()) {
      for (const force of [[], ['--force']]) {
        const prefix = tempDir('aigentry-badart-');
        const { root, artifacts } = artifactsForManifest();
        const tampered = artifacts.find((artifact) => artifact.pkg === pkg);
        writeFile(join(root, tampered.path, 'index.js'), 'module.exports = "swapped";\n');

        const r = run(['install', '--prefix', prefix, '--artifacts', root, '--apply', ...force]);
        assert.equal(r.code, 1, r.all);
        assert.ok(r.stderr.includes('digest'), r.stderr);
        for (const component of declaredComponents()) {
          assert.equal(exists(join(prefix, 'node_modules', ...component.pkg.split('/'))), false,
            `${component.pkg} was installed although ${pkg} was tampered with`);
        }
      }
    }
  });

test('an archived aterm artifact is neither installed nor counted as verified',
  { skip: posixSkip }, () => {
    const prefix = tempDir('aigentry-archivedart-');
    const { root, artifacts } = artifactsForManifest();
    const archived = artifacts.find((artifact) => artifact.pkg === ARCHIVED_PKG);
    writeFile(join(root, archived.path, 'index.js'), 'module.exports = "swapped";\n');

    const applied = run(['install', '--prefix', prefix, '--artifacts', root, '--apply', '--json']);
    assert.equal(applied.code, 0, applied.all);
    const { plan, preflight, receipt } = JSON.parse(applied.stdout);
    assert.ok(plan.steps.every((step) => step.pkg !== ARCHIVED_PKG), 'aterm was planned');
    assert.deepEqual(receipt.placed.map((placed) => placed.pkg), installableComponents().map((c) => c.pkg));
    // The report counts the four trees it verified, so it makes no claim about the fifth.
    const digests = preflight.checks.find((c) => c.id === 'installer.artifact.digests');
    assert.equal(digests.state, 'ok');
    assert.match(digests.detail, /^4 artifact tree\(s\) matched/);
    assert.equal(exists(join(prefix, 'node_modules', ...ARCHIVED_PKG.split('/'))), false, 'aterm was installed');

    const asked = run(['install', '--prefix', prefix, '--artifacts', root, '--only', 'aterm', '--apply', '--force']);
    assert.equal(asked.code, 1, asked.all);
    assert.ok(asked.stdout.includes('aterm is archived and detection-only'), asked.all);
    assert.equal(exists(join(prefix, 'node_modules', ...ARCHIVED_PKG.split('/'))), false, 'aterm was installed');
  });

test('update reports a prefix that holds nothing instead of installing into it',
  { skip: cliSkip }, () => {
    const prefix = tempDir('aigentry-updateempty-');
    const { root } = artifactsForManifest();
    const json = JSON.parse(run(['update', '--prefix', prefix, '--artifacts', root, '--apply', '--json'],
      { env: NO_SIBLINGS }).stdout);
    assert.equal(json.action, 'update');
    assert.equal(json.plan.writes, 0);
    assert.equal(json.applied, false);
    assert.ok(json.plan.steps.every((step) => ['absent', 'skipped'].includes(step.state)),
      `unexpected states: ${json.plan.steps.map((s) => s.state).join(', ')}`);
    assert.equal(exists(join(prefix, 'node_modules')), false, 'update created node_modules');
  });

test('update --apply moves an installed component to the newest in-range artifact',
  { skip: posixSkip }, () => {
    const prefix = tempDir('aigentry-updateapply-');
    const components = declaredComponents();
    const bumped = {};
    for (const c of components) bumped[c.pkg] = lowestAccepted(c.declared);
    const first = artifactsForManifest(bumped);
    assert.equal(run(['install', '--prefix', prefix, '--artifacts', first.root, '--apply'],
      { env: NO_SIBLINGS }).code, 0);

    // A newer, still in-range artifact for Brain only.
    const target = components.find((c) => c.name === 'brain');
    const bumpedVersion = lowestAccepted(target.declared).replace(/(\d+)$/, (n) => String(Number(n) + 1));
    const second = makeArtifactRoot(components.map((c) => ({
      pkg: c.pkg,
      version: c.pkg === target.pkg ? bumpedVersion : lowestAccepted(c.declared)
    })));

    const json = JSON.parse(run(['update', '--prefix', prefix, '--artifacts', second.root, '--apply', '--json'],
      { env: NO_SIBLINGS }).stdout);
    assert.equal(json.applied, true, JSON.stringify(json.plan.steps.map((s) => [s.name, s.state])));
    assert.equal(json.plan.writes, 1, 'update touched more than the one component that moved');
    assert.equal(json.receipt.placed[0].pkg, target.pkg);
    assert.equal(installedVersion(join(prefix, 'node_modules', ...target.pkg.split('/'))), bumpedVersion);
    assert.equal(json.receipt.displaced.length, 1, 'the previous tree was not kept');

    const back = run(['rollback', '--prefix', prefix, '--transaction', json.receipt.id]);
    assert.equal(back.code, 0, back.all);
    assert.equal(installedVersion(join(prefix, 'node_modules', ...target.pkg.split('/'))),
      lowestAccepted(target.declared), 'rollback did not restore the previous version');
  });

test('install never writes over an independent copy outside the prefix', { skip: posixSkip }, () => {
  const prefix = tempDir('aigentry-indep-');
  const { root } = artifactsForManifest();
  const telepty = declaredComponents().find((c) => c.pkg === '@dmsdc-ai/aigentry-telepty');
  const version = lowestAccepted(telepty.declared);

  // A sibling global layout: <sibling>/bin on PATH and the copy under <sibling>/lib.
  const sibling = tempDir('aigentry-sibling-');
  const siblingRoot = join(sibling, 'lib', 'node_modules', ...telepty.pkg.split('/'));
  fs.mkdirSync(join(sibling, 'bin'), { recursive: true, mode: 0o700 });
  writeFile(join(siblingRoot, 'package.json'), JSON.stringify({ name: telepty.pkg, version }));
  const beforeSibling = listing(siblingRoot);

  const json = JSON.parse(run(
    ['install', '--prefix', prefix, '--artifacts', root, '--apply', '--json'],
    { env: { PATH: join(sibling, 'bin'), NODE_PATH: '' } }
  ).stdout);

  const step = json.plan.steps.find((s) => s.pkg === telepty.pkg);
  assert.equal(step.state, 'independent', `telepty was planned as '${step.state}'`);
  assert.equal(exists(join(prefix, 'node_modules', ...telepty.pkg.split('/'))), false,
    'a second telepty was installed next to the independent one');
  assert.deepEqual(listing(siblingRoot), beforeSibling, 'the independent copy was modified');
  assert.ok(json.receipt.placed.every((placed) => placed.pkg !== telepty.pkg));
});

test('serve runs the local UI runtime with the documented argv and no shell',
  { skip: cliSkip }, () => {
    const { cli } = assembleWithRuntime();
    const data = tempDir('aigentry-uidata-');

    const dry = JSON.parse(run(['serve', '--data', data, '--port', '7777', '--dry-run', '--json'], { cli }).stdout);
    assert.equal(dry.started, false);
    // The report never names the directory. What the runtime really receives is read back below.
    assert.deepEqual(dry.argv.slice(1), ['--data', '<dir>', '--port', '7777']);
    assert.equal(exists(join(data, 'argv.json')), false, 'a dry run started the runtime');

    const started = run(['serve', '--data', data, '--port', '7777'], { cli });
    assert.equal(started.code, 0, started.all);
    assert.ok(!started.all.includes(data), 'serve printed the data directory');
    assert.deepEqual(readJson(join(data, 'argv.json')), ['--data', data, '--port', '7777']);
  });

test('a data path with shell metacharacters reaches the runtime verbatim',
  {
    skip: cliSkip || (process.platform === 'win32' && 'POSIX path characters are required')
  }, () => {
    const { cli, entry } = assembleWithRuntime();
    writeFile(entry, `${RUNTIME_SOURCE}process.stdout.write('runtime output is captured\\n');\n`);
    const base = tempDir('aigentry-metachar-');
    // The marker carries its own shell quoting, so the literal path and the string a shell
    // would produce from it are different: a shell that evaluated this path would run
    // `echo pw''ned` and print the collapsed `pwned`, while the path itself only ever reads
    // `pw''ned`. So `pwned` in the output can come from a shell and from nothing else, even
    // if the path itself were printed.
    const data = join(base, "da ta; echo pw''ned");
    fs.mkdirSync(data, { mode: 0o700 });

    const r = run(['serve', '--data', data, '--port', '7777'], { cli });
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(readJson(join(data, 'argv.json')), ['--data', data, '--port', '7777'],
      'the data path did not survive as a single argv element');
    assert.ok(!r.all.includes('pwned'), 'the data path was interpreted by a shell');
    // The negative assertion above must not be able to pass because nothing was captured:
    // a shell would have written where the runtime wrote this line.
    assert.ok(r.stdout.includes('runtime output is captured'), r.all);
    assert.ok(!r.all.includes(data), 'serve printed the data directory');
  });

test('serve reports an absent local UI runtime instead of starting something else',
  { skip: cliSkip }, () => {
    const { dest, cli } = assembleWithRuntime();
    const data = tempDir('aigentry-noui-');
    const args = ['serve', '--data', data, '--port', '7777'];
    // The same copy and the same request work until the runtime is taken away.
    const whole = run([...args, '--dry-run'], { cli });
    assert.equal(whole.code, 0, whole.all);
    fs.rmSync(join(dest, 'apps'), { recursive: true });

    const r = run(args, { cli });
    assert.equal(r.code, 1);
    assert.ok(r.stderr.includes('local UI runtime is unavailable'), r.stderr);
    assert.deepEqual(listing(data), [], 'a refused serve wrote into the data directory');
  });

test('serve refuses a data directory that does not exist and never creates one',
  { skip: cliSkip }, () => {
    const { cli } = assembleWithRuntime();
    const base = tempDir('aigentry-nodata-');
    const absent = join(base, 'not-there');
    const r = run(['serve', '--data', absent, '--port', '7777'], { cli });
    assert.equal(r.code, 1);
    assert.ok(r.stderr.includes('does not exist'), r.stderr);
    assert.equal(exists(absent), false, 'serve created the data directory');
  });
