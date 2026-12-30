/**
 * Production install / upgrade / recovery regression (node --test).
 *
 *   node --test tests/production-install.test.mjs
 *
 * WHAT THIS FILE IS
 *
 * A black-box regression over the *operator* lifecycle of this package: map the shipped
 * entry point, preflight it, install from a local artifact drop, upgrade it, roll it back,
 * recover from a refused or half-finished attempt, and activate the local UI runtime.
 *
 * Black-box here has one concrete meaning, enforced by construction: this file imports no
 * production module. Nothing under modules/, shared/ or apps/ is `import`ed or `require`d
 * into the test process. The only product code that runs, runs the way an operator runs it
 * — as a child process of the shipped bin entry (`package.json#bin.aigentry` →
 * `bin/aigentry.js`) — and every assertion is made on its exit code, its stdout/stderr, its
 * documented `--json` schemas and the bytes it left on disk. The only product *data* read
 * directly is `shared/contracts/components.json`, which is a declared contract an operator
 * is expected to read, not code.
 *
 * Consequence, and the reason this file exists next to tests/installer.test.mjs rather than
 * inside it: the CLI is exercised from a *relocated* copy of the shipped tree (package.json
 * + bin/ + lib/ + modules/ + shared/ + apps/ copied into a temporary directory with this file's
 * own fs helpers, no installer API involved), which is what an installed package actually is.
 * A regression that only appears once the tree is moved out of the development checkout —
 * a path assumption, a missing shipped root, a `require` that only resolved because the dev
 * tree had node_modules above it — is visible here and only here.
 *
 * OFFLINE AND NON-DESTRUCTIVE BY CONSTRUCTION
 *
 *   * every prefix, artifact root, data directory and relocated package lives in a fresh
 *     `mkdtemp` directory and is removed at exit (set AIGENTRY_KEEP_TEMP=1 to keep them);
 *   * no network: nothing is downloaded, no registry, host or socket is contacted, and the
 *     artifact roots are local directories this file writes itself;
 *   * no global state: no global prefix, no PATH entry, no home directory, no service and
 *     no live store is read or written. HOME is an empty temporary directory and the service
 *     port is undecidable, so `status` probes nothing. PATH and NODE_PATH are blanked for every
 *     CLI call unless a test is specifically about an independently installed copy, so a
 *     developer's own global install cannot change a single count below;
 *   * no secrets and no user data: every fixture package is two synthetic files;
 *   * nothing is started except, in the `serve` group, a *synthetic* `apps/server/main.mjs`
 *     inside a throwaway copy, which records its own argv and exits. No port is bound, no
 *     daemon is created and no OS service is registered anywhere in this file.
 *
 * NO FAKE SUCCESSES
 *
 *   * a group whose precondition is absent is skipped with the reason, never passed;
 *   * refusal paths assert the refusal *and* that the target bytes are unchanged, so a
 *     "fails closed" claim is backed by a before/after listing rather than by an exit code;
 *   * the last group pins the product's own disclaimers: a passing preflight, a plan and a
 *     placed tree each state, in their own output, that they are not proof that an install
 *     succeeded. Neither is a green run of this file: it proves the lifecycle behaves as
 *     specified against synthetic artifacts on this host, and nothing about the real
 *     published components, which are never fetched here.
 *
 * KNOWN LIMIT OF THE SHIPPED SURFACE (asserted, not worked around)
 *
 * `index.json` must carry the sha256 *tree* digest of each artifact, and the package ships
 * no command that computes one. `treeDigest()` below is therefore an independent
 * reimplementation of the format documented in modules/installer/artifacts.mjs, and the
 * first test asserts that the shipped CLI accepts digests produced by it. If the product's
 * digest format ever changes, that test fails first and names the drift instead of letting
 * every install test fail with "digest check failed".
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const CLI = join(ROOT, 'bin', 'aigentry.js');
const PKG_FILE = join(ROOT, 'package.json');
const MANIFEST_FILE = join(ROOT, 'shared', 'contracts', 'components.json');
const COMPAT_FILE = join(ROOT, 'shared', 'contracts', 'compat.cjs');
const RUNTIME_REL = ['apps', 'server', 'main.mjs'];

const exists = (p) => Boolean(fs.lstatSync(p, { throwIfNoEntry: false }));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** Shipped roots an installed copy of this package carries. `apps` is optional. */
const SHIPPED_ROOTS = Object.freeze(['bin', 'lib', 'modules', 'shared', 'apps']);
const REQUIRED_ROOTS = Object.freeze(['bin', 'lib', 'modules', 'shared']);

const cliSkip = !exists(CLI) ? `bin/aigentry.js is not at ${CLI}`
  : !exists(PKG_FILE) ? 'package.json is absent (the CLI is not inside a package tree)'
    : !exists(COMPAT_FILE) ? 'shared/contracts/compat.cjs is absent'
      : !exists(MANIFEST_FILE) ? 'shared/contracts/components.json is absent'
        : !exists(join(ROOT, 'modules', 'installer', 'index.mjs'))
          ? 'modules/installer/index.mjs is absent (no installer surface to exercise)'
          : false;

/**
 * Owner and permission expectations only mean something with POSIX modes and a non-root
 * user: as root every prefix is writable and every owner check passes vacuously.
 */
const posixSkip = cliSkip
  || (process.platform === 'win32' && 'POSIX directory permissions are required')
  || (typeof process.getuid === 'function' && process.getuid() === 0
    && 'running as root: ownership and permission refusals are not enforced');

const appsSkip = cliSkip
  || (!exists(join(ROOT, ...RUNTIME_REL))
    && `${RUNTIME_REL.join('/')} is not part of this package (no local UI runtime to activate)`);

// ── temp fixtures (everything this file writes lives under these) ────────────

const TEMP_DIRS = [];

function tempDir(prefix) {
  const dir = fs.realpathSync.native(
    fs.mkdtempSync(join(fs.realpathSync.native(os.tmpdir()), prefix)));
  TEMP_DIRS.push(dir);
  return dir;
}

process.on('exit', () => {
  if (process.env.AIGENTRY_KEEP_TEMP) return;
  for (const dir of TEMP_DIRS) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* a leftover temp directory is not a test result */ }
  }
});

function writeFile(path, text, mode = 0o600) {
  fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path, text, { mode });
}

/**
 * Recursive listing with kind, mode and size — the evidence a "nothing was changed" or
 * "fails closed" claim is held to. An absent directory lists as the single token `<absent>`
 * so that "it was never created" is an assertable value rather than a thrown error.
 */
function listing(dir) {
  if (!exists(dir)) return ['<absent>'];
  const out = [];
  const walk = (current, rel) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = join(current, name);
      const stat = fs.lstatSync(full);
      const kind = stat.isDirectory() ? 'd' : stat.isSymbolicLink() ? 'l' : 'f';
      out.push(`${rel}${name} ${kind} ${(stat.mode & 0o7777).toString(8)} ${kind === 'd' ? '-' : stat.size}`);
      if (kind === 'd') walk(full, `${rel}${name}/`);
    }
  };
  walk(dir, '');
  return out;
}

/** Every file/directory mode under a tree, as octal strings. */
const modesUnder = (dir) => [...new Set(listing(dir).map((line) => line.split(' ')[2]))].sort();

/**
 * The digest format documented in modules/installer/artifacts.mjs, reimplemented here so
 * that building an artifact index needs no product code. For every entry in sorted
 * relative-path order: `<rel>\0d\0\0\n` for a directory, and
 * `<rel>\0<f|x>\0<size>\0<sha256 of the bytes, hex>\n` for a file.
 */
function treeDigest(treeRoot) {
  const hash = createHash('sha256');
  const walk = (current, rel) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = join(current, name);
      const path = rel ? `${rel}/${name}` : name;
      const stat = fs.lstatSync(full);
      assert.ok(!stat.isSymbolicLink(), `fixture tree holds a symlink: ${path}`);
      if (stat.isDirectory()) {
        hash.update(`${path}\u0000d\u0000\u0000\n`);
        walk(full, path);
        continue;
      }
      assert.ok(stat.isFile(), `fixture tree holds a special file: ${path}`);
      hash.update(`${path}\u0000${(stat.mode & 0o100) ? 'x' : 'f'}\u0000${stat.size}\u0000`);
      hash.update(createHash('sha256').update(fs.readFileSync(full)).digest('hex'));
      hash.update('\n');
    }
  };
  walk(resolve(treeRoot), '');
  return hash.digest('hex');
}

// ── driving the shipped CLI ─────────────────────────────────────────────────

/** An empty home, and a port the CLI refuses to parse: no user file is read and no socket opened. */
const EMPTY_HOME = tempDir('aigentry-home-');
const ISOLATED = Object.freeze({ HOME: EMPTY_HOME, USERPROFILE: EMPTY_HOME, TELEPTY_PORT: 'none' });

/**
 * Run the shipped entry point as a child process. Never a shell, never the network.
 *
 * PATH and NODE_PATH are blank by default: several assertions below count exactly how many
 * components a plan writes, and an unrelated global install on the developer's own PATH
 * would otherwise be discovered as an independent copy and change that count. Tests that
 * are *about* an independent copy pass NODE_PATH explicitly.
 */
function run(args, options = {}) {
  const result = spawnSync(process.execPath, [options.cli || CLI, ...args], {
    encoding: 'utf8',
    timeout: 120_000,
    cwd: options.cwd || os.tmpdir(),
    env: { ...process.env, NO_COLOR: '1', PATH: '', NODE_PATH: '', ...ISOLATED, ...(options.env || {}) }
  });
  assert.equal(result.error, undefined, `spawn failed: ${result.error && result.error.message}`);
  assert.equal(result.signal, null, `the CLI was killed by ${result.signal}`);
  return {
    code: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    all: (result.stdout || '') + (result.stderr || '')
  };
}

/** Run with `--json` already appended and parse stdout. A non-JSON stdout is a failure. */
function runJson(args, options = {}) {
  const result = run([...args, '--json'], options);
  let body;
  try {
    body = JSON.parse(result.stdout);
  } catch (error) {
    assert.fail(`expected JSON on stdout from \`aigentry ${args.join(' ')} --json\` `
      + `(exit ${result.code}): ${error.message}\n--- stdout ---\n${result.stdout}`
      + `\n--- stderr ---\n${result.stderr}`);
  }
  return { ...result, json: body };
}

// ── the relocated package under test ────────────────────────────────────────

/** Copy one shipped tree with explicit private modes. Refuses a symlink rather than follow it. */
function copyInto(from, to) {
  fs.mkdirSync(to, { mode: 0o700, recursive: true });
  for (const name of fs.readdirSync(from).sort()) {
    const source = join(from, name);
    const target = join(to, name);
    const stat = fs.lstatSync(source);
    assert.ok(!stat.isSymbolicLink(), `the shipped tree holds a symlink: ${source}`);
    if (stat.isDirectory()) {
      copyInto(source, target);
      continue;
    }
    assert.ok(stat.isFile(), `the shipped tree holds a special file: ${source}`);
    fs.writeFileSync(target, fs.readFileSync(source), { mode: (stat.mode & 0o100) ? 0o700 : 0o600 });
  }
}

/**
 * An installed copy of this package: package.json plus the requested shipped roots, in a
 * throwaway directory. This is the "installation" every group below drives — assembled with
 * this file's own fs helpers so that no installer API is on the path that produces it.
 */
function relocate(roots = SHIPPED_ROOTS) {
  const base = tempDir('aigentry-installed-');
  const dest = join(base, 'pkg');
  fs.mkdirSync(dest, { mode: 0o700 });
  fs.writeFileSync(join(dest, 'package.json'), fs.readFileSync(PKG_FILE), { mode: 0o600 });
  const present = [];
  for (const name of roots) {
    if (!exists(join(ROOT, name))) continue;
    copyInto(join(ROOT, name), join(dest, name));
    present.push(name);
  }
  return { base, dest, present, cli: join(dest, 'bin', 'aigentry.js') };
}

/** One relocated copy, shared by every group: installs never write into the package itself. */
const INSTALLED = cliSkip ? null : relocate();
const cli = INSTALLED ? INSTALLED.cli : CLI;

// ── artifact fixtures ───────────────────────────────────────────────────────

const slug = (pkg, version) => `${pkg.replace('@', '').replace('/', '-')}-${version}`;

/** One unpacked artifact tree: a real package.json plus a byte of content. */
function makeTree(root, pkg, version, extra = {}) {
  const dir = join(root, slug(pkg, version));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFile(join(dir, 'package.json'), JSON.stringify({ name: pkg, version, main: 'index.js' }, null, 2));
  writeFile(join(dir, 'index.js'), `module.exports = ${JSON.stringify(version)};\n`);
  for (const [rel, text] of Object.entries(extra)) writeFile(join(dir, rel), text);
  return dir;
}

/**
 * A local artifact drop: one tree per (pkg, version) plus an `index.json` whose digests are
 * the real tree digests. Nothing here is fetched; this is the directory an operator is
 * expected to place out of band.
 */
function makeArtifactRoot(specs) {
  const root = tempDir('aigentry-artifacts-');
  const artifacts = specs.map(({ pkg, version, extra }) => {
    const dir = makeTree(root, pkg, version, extra);
    return { pkg, version, path: basename(dir), digest: treeDigest(dir) };
  });
  writeFile(join(root, 'index.json'),
    JSON.stringify({ schema: 'aigentry.artifacts/v1', artifacts }, null, 2));
  return { root, artifacts, treeOf: (pkg, version) => join(root, slug(pkg, version)) };
}

const manifest = cliSkip ? null : readJson(MANIFEST_FILE);
/** Declared to npm with a range, but detection-only here: the offline installer never places it. */
const ARCHIVED_PKG = '@dmsdc-ai/aterm';
/** The components this installer manages: every declared one except the archived terminal. */
const declaredComponents = () => manifest.components
  .filter((c) => c.declared != null && c.pkg !== ARCHIVED_PKG);
const componentByPkg = (pkg) => manifest.components.find((c) => c.pkg === pkg);

/** '^0.2.14' → '0.2.14': the lowest version a caret/tilde range accepts. */
const lowestAccepted = (range) => String(range).replace(/^[\^~>=v\s]+/, '');
const EXACT_VERSION_RE = /^\d+\.\d+\.\d+$/;

/**
 * The upgrade matrix. `base` must stay the lowest version the declared range accepts, and
 * `next` is a higher version *inside the same declared range* — which, under npm's
 * zero-major caret rules, simply does not exist for `^0.0.x`. Those components are expected
 * to stay satisfied across an upgrade rather than move.
 *
 * The matrix is checked against the manifest below: if a declared range is ever bumped,
 * the matrix check fails and identifies the stale version.
 */
const UPGRADE_MATRIX = Object.freeze({
  '@dmsdc-ai/aigentry-telepty': { declared: '^0.8.5', base: '0.8.5', next: '0.8.9' },
  '@dmsdc-ai/aigentry-devkit': { declared: '^0.1.14', base: '0.1.14', next: '0.1.15' },
  '@dmsdc-ai/aigentry-brain': { declared: '^0.3.1', base: '0.3.1', next: '0.3.2' },
  '@dmsdc-ai/aigentry-deliberation': { declared: '^0.0.47', base: '0.0.47', next: '0.0.47' }
});

const baseSpecs = () => declaredComponents().map((c) => ({ pkg: c.pkg, version: lowestAccepted(c.declared) }));
const nextSpecs = () => declaredComponents().map((c) => ({ pkg: c.pkg, version: UPGRADE_MATRIX[c.pkg].next }));

const REQUIRED_COUNT = cliSkip ? 0 : declaredComponents().length;
const UPGRADABLE = cliSkip ? [] : declaredComponents()
  .filter((c) => UPGRADE_MATRIX[c.pkg] && UPGRADE_MATRIX[c.pkg].next !== lowestAccepted(c.declared))
  .map((c) => c.name);

/** Does the manifest still describe the ecosystem this file's version matrix was written for? */
const matrixDrift = cliSkip ? cliSkip : (() => {
  for (const c of declaredComponents()) {
    if (!EXACT_VERSION_RE.test(lowestAccepted(c.declared))) {
      return `the declared range of ${c.name} (${c.declared}) is not a caret/tilde range this `
        + 'file can derive a version from; update the version matrix';
    }
    const planned = UPGRADE_MATRIX[c.pkg];
    if (!planned) return `${c.pkg} is declared but missing from this file's version matrix; update it`;
    if (planned.declared !== c.declared) {
      return `${c.name} now declares ${c.declared} (matrix expects ${planned.declared}); `
        + 'update the version matrix before trusting an upgrade assertion';
    }
  }
  return false;
})();

test('the upgrade matrix covers exactly the four managed dependencies', () => {
  assert.equal(matrixDrift, false, String(matrixDrift));
  assert.deepEqual(declaredComponents().map((c) => c.pkg).sort(), Object.keys(UPGRADE_MATRIX).sort());
  assert.deepEqual([...UPGRADABLE].sort(), ['brain', 'devkit', 'telepty']);
});

// ── prefixes, data directories, plan helpers ────────────────────────────────

/** An existing, owner-only, real install prefix — the only kind the installer accepts. */
const makePrefix = () => tempDir('aigentry-prefix-');
const nodeModules = (prefix) => join(prefix, 'node_modules');
const targetOf = (prefix, pkg) => join(prefix, 'node_modules', ...pkg.split('/'));

const stepOf = (plan, name) => plan.steps.find((step) => step.name === name);
const stateOf = (plan, name) => {
  const step = stepOf(plan, name);
  assert.ok(step, `the plan has no step for ${name}`);
  return step.state;
};
const checkOf = (report, id) => report.checks.find((c) => c.id === id);

/** Plan-only `install`/`update` as JSON: the product's own read of what is on disk. */
const planJson = (args, options) => runJson(args, options).json.plan;

/** Transaction ids the CLI reports under a prefix. */
const transactionsOf = (prefix) => runJson(['rollback', '--prefix', prefix, '--list']).json.transactions;

const TX_ID_RE = /^tx-\d{8}T\d{6}Z-[0-9a-f]{12}$/;

/** Install the base artifact set into a fresh prefix and return the pieces. */
function installedPrefix(specs = baseSpecs()) {
  const prefix = makePrefix();
  const drop = makeArtifactRoot(specs);
  const applied = runJson(['install', '--prefix', prefix, '--artifacts', drop.root, '--apply']);
  assert.equal(applied.code, 0, `install --apply failed: ${applied.all}`);
  assert.equal(applied.json.applied, true, 'install --apply reported that it applied nothing');
  return { prefix, drop, receipt: applied.json.receipt };
}

// ════════════════════════════════════════════════════════════════════════════
// A. The shipped surface: what an operator can actually invoke
// ════════════════════════════════════════════════════════════════════════════

test('the shipped bin entry answers from a relocated installed copy', { skip: cliSkip }, () => {
  assert.equal(readJson(PKG_FILE).bin.aigentry, 'bin/aigentry.js',
    'package.json#bin.aigentry must stay the shipped entry point this file drives');
  for (const name of REQUIRED_ROOTS) {
    assert.ok(INSTALLED.present.includes(name), `the relocated copy is missing ${name}/`);
  }

  const version = run(['version'], { cli });
  assert.equal(version.code, 0, version.all);
  assert.equal(version.stdout.trim(), readJson(PKG_FILE).version,
    'the relocated copy reports a different version than the package it was copied from');

  const status = runJson(['status'], { cli });
  assert.equal(status.code, 0, status.all);
  assert.equal(status.json.schema, 'aigentry.status/v1');
  assert.equal(status.json.version, readJson(PKG_FILE).version);
});

test('help maps the whole install/upgrade/recovery surface', { skip: cliSkip }, () => {
  const help = run(['help'], { cli });
  assert.equal(help.code, 0, help.all);
  for (const verb of ['preflight', 'install', 'update', 'rollback', 'start', 'serve', 'status', 'version']) {
    assert.match(help.stdout, new RegExp(`\\baigentry ${verb}\\b`), `help does not document ${verb}`);
  }
  for (const option of ['--prefix', '--artifacts', '--apply', '--transaction', '--data', '--port', '--only']) {
    assert.ok(help.stdout.includes(option), `help does not document ${option}`);
  }
  assert.match(help.stdout, /Exit codes: 0 ok · 1 failed\/blocked · 2 usage · 7 inconclusive/);
});

test('an index.json built from the documented digest format is accepted as-is', { skip: cliSkip }, () => {
  const prefix = makePrefix();
  const drop = makeArtifactRoot(baseSpecs());
  const report = runJson(['preflight', '--prefix', prefix, '--artifacts', drop.root], { cli }).json;

  const artifacts = checkOf(report, 'installer.artifacts');
  assert.equal(artifacts.state, 'ok',
    `the shipped CLI refused this file's artifact index — ${artifacts.detail}`);
  const digests = checkOf(report, 'installer.artifact.digests');
  assert.equal(digests.state, 'ok',
    'the shipped tree digest format no longer matches treeDigest() in this file '
    + `(update it, and nothing else, to match modules/installer/artifacts.mjs) — ${digests.detail}`);
  assert.equal(digests.blocking, false);
});

test('every lifecycle verb reports a usage error instead of guessing', { skip: cliSkip }, () => {
  const prefix = makePrefix();
  const data = tempDir('aigentry-data-');
  const cases = [
    [['install'], /--prefix DIR is required/],
    [['update'], /--prefix DIR is required/],
    [['install', '--prefix'], /--prefix requires a value/],
    [['install', '--prefix', prefix, '--apply=yes'], /--apply takes no value/],
    [['install', '--prefix', prefix, '--bogus'], /unknown option --bogus/],
    [['update', '--prefix', prefix, '--artifacts'], /--artifacts requires a value/],
    [['rollback'], /--prefix DIR is required/],
    [['rollback', '--prefix', prefix], /--transaction ID is required/],
    [['serve'], /--data DIR and --port N are both required/],
    [['serve', '--data', data], /--data DIR and --port N are both required/],
    [['serve', '--data', data, '--port', '80'], /between 1024 and 65535/],
    [['serve', '--data', data, '--port', 'eighty'], /must be an integer between 1024 and 65535/],
    // `start` is the service verb: UI options are refused before any service is looked at.
    [['start', '--data', data, '--port', '65501'], /unknown option --data/],
    [['preflight', '--prefix'], /--prefix requires a value/]
  ];
  for (const [args, pattern] of cases) {
    const result = run(args, { cli });
    assert.equal(result.code, 2, `\`aigentry ${args.join(' ')}\` exited ${result.code}, expected 2`);
    assert.match(result.stderr, pattern);
  }
  assert.deepEqual(listing(prefix), [], 'a usage error wrote something into the prefix');

  const unknown = run(['instal', '--prefix', prefix], { cli });
  assert.equal(unknown.code, 1, 'an unknown command must fail, not be guessed at');
  assert.match(unknown.stderr, /Unknown command: instal/);
});

// ════════════════════════════════════════════════════════════════════════════
// B. Preflight: read-only, and inconclusive is never folded into ok
// ════════════════════════════════════════════════════════════════════════════

test('preflight with nothing to decide is inconclusive (exit 7), not a pass', { skip: cliSkip }, () => {
  const report = runJson(['preflight'], { cli });
  assert.equal(report.code, 7, report.all);
  assert.equal(report.json.verdict, 'inconclusive');
  assert.deepEqual(report.json.blocking, []);
  for (const id of ['installer.artifacts', 'installer.prefix']) {
    assert.equal(checkOf(report.json, id).state, 'unknown', `${id} should be undecided here`);
    assert.ok(report.json.inconclusive.includes(id));
  }
  assert.equal(report.json.prefix, null);
  assert.equal(report.json.artifactRoot, null);
});

test('preflight passes on a usable prefix while the running copy is still incomplete',
  { skip: cliSkip }, () => {
    const prefix = makePrefix();
    const drop = makeArtifactRoot(baseSpecs());
    const before = listing(prefix);
    const dropBefore = listing(drop.root);

    const report = runJson(['preflight', '--prefix', prefix, '--artifacts', drop.root], { cli });
    assert.equal(report.code, 0, report.all);
    assert.equal(report.json.verdict, 'pass');
    assert.equal(report.json.prefix, prefix);
    assert.equal(checkOf(report.json, 'installer.package').state, 'ok');
    assert.equal(checkOf(report.json, 'installer.prefix').state, 'ok');
    assert.equal(checkOf(report.json, 'installer.plan').state, 'ok');
    assert.equal(report.json.plan.writes, REQUIRED_COUNT);

    // The relocated copy has no node_modules of its own, so its *own* ecosystem is blocked.
    // That is advisory here on purpose: installing into a prefix is exactly what such a copy
    // needs, so it must not be what stops the install.
    assert.equal(report.json.compat.verdict, 'blocked',
      'expected the relocated copy to see none of its own components');
    assert.equal(checkOf(report.json, 'compat.components').blocking, false,
      'the running copy\'s own compatibility must stay advisory for an install into a prefix');
    assert.equal(checkOf(report.json, 'node.engine').state, 'ok',
      `this runtime does not satisfy engines.node — ${checkOf(report.json, 'node.engine').detail}`);

    assert.deepEqual(listing(prefix), before, 'preflight wrote into the prefix');
    assert.deepEqual(listing(drop.root), dropBefore, 'preflight wrote into the artifact root');
  });

test('preflight without artifacts blocks instead of reporting a ready install', { skip: cliSkip }, () => {
  const prefix = makePrefix();
  const report = runJson(['preflight', '--prefix', prefix], { cli });
  assert.equal(report.code, 1, report.all);
  assert.equal(report.json.verdict, 'blocked');
  assert.ok(report.json.blocking.includes('installer.plan'),
    `expected the plan to block without an artifact root: ${report.json.blocking.join(', ')}`);
  assert.equal(checkOf(report.json, 'installer.artifacts').state, 'unknown');
  assert.deepEqual(listing(prefix), [], 'a blocked preflight wrote into the prefix');
});

test('preflight refuses a prefix that does not exist and does not create it', { skip: cliSkip }, () => {
  const base = tempDir('aigentry-absent-');
  const absent = join(base, 'not-created');
  const drop = makeArtifactRoot(baseSpecs());
  const report = runJson(['preflight', '--prefix', absent, '--artifacts', drop.root], { cli });
  assert.equal(report.code, 1, report.all);
  assert.ok(report.json.blocking.includes('installer.prefix'));
  assert.match(checkOf(report.json, 'installer.prefix').detail, /does not exist/);
  assert.deepEqual(listing(absent), ['<absent>'], 'the preflight created the prefix it refused');
});

// ════════════════════════════════════════════════════════════════════════════
// C. Install: plan by default, write only with --apply, and only once
// ════════════════════════════════════════════════════════════════════════════

test('install plans by default and writes nothing without --apply', { skip: cliSkip }, () => {
  const prefix = makePrefix();
  const drop = makeArtifactRoot(baseSpecs());
  const before = listing(prefix);

  const planned = runJson(['install', '--prefix', prefix, '--artifacts', drop.root], { cli });
  assert.equal(planned.code, 0, planned.all);
  assert.equal(planned.json.applied, false);
  assert.equal(planned.json.receipt, null);
  assert.equal(planned.json.plan.schema, 'aigentry.installer.plan/v1');
  assert.equal(planned.json.plan.writes, REQUIRED_COUNT);
  for (const component of declaredComponents()) {
    assert.equal(stateOf(planned.json.plan, component.name), 'install',
      `${component.name} should be planned for install into an empty prefix`);
  }

  const text = run(['install', '--prefix', prefix, '--artifacts', drop.root], { cli });
  assert.equal(text.code, 0, text.all);
  assert.match(text.stdout, /plan only \(nothing was written\)/);
  assert.match(text.stdout, /Re-run with --apply to act on this plan/);

  assert.deepEqual(listing(prefix), before, 'a plan-only run wrote into the prefix');
  assert.deepEqual(listing(nodeModules(prefix)), ['<absent>'],
    'a plan-only run created node_modules');
  assert.deepEqual(transactionsOf(prefix), [], 'a plan-only run opened a transaction');
});

test('install --apply places every required component in one transaction', { skip: posixSkip }, () => {
  const prefix = makePrefix();
  const drop = makeArtifactRoot(baseSpecs());
  const applied = runJson(['install', '--prefix', prefix, '--artifacts', drop.root, '--apply'], { cli });

  assert.equal(applied.code, 0, applied.all);
  assert.equal(applied.json.applied, true);
  assert.equal(applied.json.schema, 'aigentry.installer.receipt/v1');
  const receipt = applied.json.receipt;
  assert.ok(receipt, 'an applied install reported no receipt');
  assert.match(receipt.id, TX_ID_RE, `unexpected transaction id form: ${receipt.id}`);
  assert.equal(receipt.committed, true);
  assert.equal(receipt.verified, true);
  assert.equal(receipt.placed.length, REQUIRED_COUNT);
  assert.equal(receipt.displaced.length, 0, 'a fresh prefix displaced something');

  for (const component of declaredComponents()) {
    const target = targetOf(prefix, component.pkg);
    const placed = receipt.placed.find((p) => p.pkg === component.pkg);
    assert.ok(placed, `${component.pkg} is missing from the receipt`);
    assert.equal(placed.target, target);
    assert.equal(placed.version, lowestAccepted(component.declared));
    assert.equal(readJson(join(target, 'package.json')).version, placed.version,
      `${component.pkg} on disk does not match the version the receipt claims`);
    assert.equal(treeDigest(target), placed.digest,
      `${component.pkg} on disk does not match the digest the receipt recorded`);
  }

  // Least privilege: an installed tree under an operator prefix is owner-only.
  assert.deepEqual(modesUnder(nodeModules(prefix)), ['600', '700'],
    'the installed trees are not owner-only');

  // Observed again through the product's own eyes: the planner now sees the install.
  const replan = planJson(['install', '--prefix', prefix, '--artifacts', drop.root], { cli });
  assert.equal(replan.writes, 0);
  for (const component of declaredComponents()) {
    assert.equal(stateOf(replan, component.name), 'satisfied');
    assert.equal(stepOf(replan, component.name).from, lowestAccepted(component.declared));
  }
  assert.deepEqual(transactionsOf(prefix), [receipt.id]);
});

test('a second install is a no-op and opens no second transaction', { skip: cliSkip }, () => {
  const { prefix, drop, receipt } = installedPrefix();
  const before = listing(nodeModules(prefix));

  const again = runJson(['install', '--prefix', prefix, '--artifacts', drop.root, '--apply'], { cli });
  assert.equal(again.code, 0, again.all);
  assert.equal(again.json.applied, false, 'a satisfied prefix was written again');
  assert.equal(again.json.receipt, null);
  assert.equal(again.json.plan.writes, 0);

  const text = run(['install', '--prefix', prefix, '--artifacts', drop.root, '--apply'], { cli });
  assert.equal(text.code, 0, text.all);
  assert.match(text.stdout, /Nothing to do: no component needed a change\./);

  assert.deepEqual(listing(nodeModules(prefix)), before, 'an idempotent install changed the trees');
  assert.deepEqual(transactionsOf(prefix), [receipt.id], 'an idempotent install opened a transaction');
});

test('install without an artifact root refuses rather than fetching anything', { skip: cliSkip }, () => {
  const prefix = makePrefix();
  const planned = runJson(['install', '--prefix', prefix], { cli });
  assert.equal(planned.code, 1, planned.all);
  assert.equal(planned.json.plan.verdict, 'blocked');
  assert.equal(planned.json.plan.artifactRoot, null);
  assert.equal(planned.json.plan.assertions.downloads, false);

  const applied = run(['install', '--prefix', prefix, '--apply'], { cli });
  assert.equal(applied.code, 1, applied.all);
  assert.match(applied.stderr, /blocked/);
  assert.deepEqual(listing(prefix), [], 'a refused install wrote into the prefix');
});

test('a required component with no in-range artifact blocks and nothing is written',
  { skip: cliSkip }, () => {
    const missing = declaredComponents()[0];
    const prefix = makePrefix();
    const drop = makeArtifactRoot(baseSpecs().filter((spec) => spec.pkg !== missing.pkg));

    const planned = runJson(['install', '--prefix', prefix, '--artifacts', drop.root], { cli });
    assert.equal(planned.code, 1, planned.all);
    assert.deepEqual(planned.json.plan.blocking, [missing.name]);
    assert.equal(stateOf(planned.json.plan, missing.name), 'unavailable');

    const applied = run(['install', '--prefix', prefix, '--artifacts', drop.root, '--apply'], { cli });
    assert.equal(applied.code, 1, applied.all);
    assert.match(applied.stderr, /blocked/);
    assert.match(applied.stderr, /nothing was written/);
    assert.deepEqual(listing(prefix), [], 'a blocked install wrote into the prefix');
  });

test('an optional component is installed only when --only asks for it', { skip: cliSkip }, () => {
  const optional = componentByPkg('@dmsdc-ai/aigentry-orchestrator');
  assert.equal(optional.name, 'orchestrator');
  assert.equal(optional.required, false);
  const prefix = makePrefix();
  const drop = makeArtifactRoot([...baseSpecs(), { pkg: optional.pkg, version: '1.0.0' }]);

  const wide = planJson(['install', '--prefix', prefix, '--artifacts', drop.root], { cli });
  assert.equal(stateOf(wide, optional.name), 'skipped',
    'an optional component was pulled into a plain install');
  assert.equal(wide.writes, REQUIRED_COUNT);

  const only = runJson(
    ['install', '--prefix', prefix, '--artifacts', drop.root, '--only', optional.name, '--apply'], { cli });
  assert.equal(only.code, 0, only.all);
  assert.equal(only.json.plan.steps.length, 1, '--only did not restrict the plan to one component');
  assert.equal(only.json.receipt.placed.length, 1);
  assert.equal(only.json.receipt.placed[0].pkg, optional.pkg);
  for (const component of declaredComponents()) {
    assert.deepEqual(listing(targetOf(prefix, component.pkg)), ['<absent>'],
      `--only ${optional.name} also installed ${component.pkg}`);
  }
});

test('aterm stays declared to npm, is never planned here, and an explicit install of it is refused',
  { skip: cliSkip }, () => {
    const aterm = componentByPkg(ARCHIVED_PKG);
    const ranges = manifest.components.filter((c) => c.declared != null).map((c) => [c.pkg, c.declared]);
    assert.equal(ranges.length, 5);
    assert.deepEqual(readJson(PKG_FILE).dependencies, Object.fromEntries(ranges),
      'package.json and the component contract declare different dependencies or ranges');
    assert.equal(aterm.kind, 'bundled');
    assert.equal(aterm.gate.blocking, false);
    const row = runJson(['status'], { cli }).json.components.find((c) => c.package === aterm.pkg);
    assert.equal(row.required, false, 'status reports the archived terminal as required');

    // A plain install neither plans the archived artifact nor counts it as a checked one.
    const prefix = makePrefix();
    const drop = makeArtifactRoot([...baseSpecs(),
      { pkg: aterm.pkg, version: lowestAccepted(aterm.declared) }]);
    const report = runJson(['preflight', '--prefix', prefix, '--artifacts', drop.root], { cli });
    assert.equal(report.code, 0, report.all);
    assert.equal(report.json.plan.writes, REQUIRED_COUNT);
    assert.equal(stepOf(report.json.plan, aterm.name), undefined);
    assert.match(checkOf(report.json, 'installer.artifact.digests').detail,
      new RegExp(`^${REQUIRED_COUNT} artifact tree`));

    // Asked for by name, by package or next to a managed component: refused as a whole.
    for (const only of [[aterm.name], [aterm.pkg], ['telepty', aterm.name]]) {
      const refused = run(['install', '--prefix', prefix, '--artifacts', drop.root,
        ...only.flatMap((name) => ['--only', name]), '--apply', '--force'], { cli });
      assert.equal(refused.code, 1, refused.all);
      assert.match(refused.stdout, /aterm is archived and detection-only/);
      assert.deepEqual(listing(prefix), [], `--only ${only.join(' --only ')} wrote into the prefix`);
    }
  });

test('installing into a prefix never changes what status claims about the running copy',
  { skip: cliSkip }, () => {
    const { prefix } = installedPrefix();
    const status = runJson(['status'], { cli });
    assert.equal(status.code, 0, status.all);
    for (const component of declaredComponents()) {
      const row = status.json.components.find((c) => c.package === component.pkg);
      assert.ok(row, `status does not report ${component.pkg}`);
      assert.equal(row.installed, false,
        'status claimed a component is installed because another prefix holds it');
    }
    assert.equal(status.json.compat.verdict, 'blocked');
    const compat = runJson(['compat'], { cli }).json;
    assert.deepEqual([...compat.blocking].sort(), declaredComponents().map((c) => c.name).sort());
    assert.deepEqual([...status.json.compat.blocking].sort(), [...compat.blocking].sort(),
      'status and compat disagree about what blocks the running copy');
    assert.equal(compat.assertions.installVerified, false);
    assert.doesNotMatch(status.stdout, /"installVerified":\s*true/);
    assert.ok(exists(targetOf(prefix, declaredComponents()[0].pkg)),
      'the prefix install disappeared while status was read');
  });

// ════════════════════════════════════════════════════════════════════════════
// D. Upgrade: update moves forward, install never does, nothing moves backwards
// ════════════════════════════════════════════════════════════════════════════

test('update on a prefix that holds nothing reports absent instead of installing',
  { skip: cliSkip }, () => {
    const prefix = makePrefix();
    const drop = makeArtifactRoot(baseSpecs());

    const planned = runJson(['update', '--prefix', prefix, '--artifacts', drop.root], { cli });
    assert.equal(planned.code, 0, planned.all);
    assert.equal(planned.json.plan.writes, 0);
    for (const component of declaredComponents()) {
      assert.equal(stateOf(planned.json.plan, component.name), 'absent');
      assert.match(stepOf(planned.json.plan, component.name).detail, /run install, not update/);
    }

    const applied = run(['update', '--prefix', prefix, '--artifacts', drop.root, '--apply'], { cli });
    assert.equal(applied.code, 0, applied.all);
    assert.match(applied.stdout, /Nothing to do: no component needed a change\./);
    assert.deepEqual(listing(nodeModules(prefix)), ['<absent>'], 'update created node_modules');
    assert.deepEqual(transactionsOf(prefix), []);
  });

test('install leaves an in-range copy alone while update moves it forward',
  { skip: posixSkip }, () => {
    const { prefix } = installedPrefix();
    const next = makeArtifactRoot(nextSpecs());

    // install: a copy inside the declared range is never silently upgraded.
    const sameInstall = runJson(['install', '--prefix', prefix, '--artifacts', next.root, '--apply'], { cli });
    assert.equal(sameInstall.code, 0, sameInstall.all);
    assert.equal(sameInstall.json.applied, false, 'install upgraded an in-range copy');
    for (const name of UPGRADABLE) {
      assert.equal(stateOf(sameInstall.json.plan, name), 'satisfied');
      assert.match(stepOf(sameInstall.json.plan, name).detail, /use update to move to/);
    }

    // update: exactly the components whose declared range admits a higher version move.
    const planned = planJson(['update', '--prefix', prefix, '--artifacts', next.root], { cli });
    assert.equal(planned.writes, UPGRADABLE.length);
    for (const component of declaredComponents()) {
      const matrix = UPGRADE_MATRIX[component.pkg];
      const expected = matrix.next === matrix.base ? 'satisfied' : 'update';
      assert.equal(stateOf(planned, component.name), expected,
        `${component.name} should be ${expected} under this artifact drop`);
    }

    const applied = runJson(['update', '--prefix', prefix, '--artifacts', next.root, '--apply'], { cli });
    assert.equal(applied.code, 0, applied.all);
    assert.equal(applied.json.action, 'update');
    assert.equal(applied.json.receipt.placed.length, UPGRADABLE.length);
    assert.equal(applied.json.receipt.displaced.length, UPGRADABLE.length,
      'an upgrade must keep every tree it displaced');

    for (const name of UPGRADABLE) {
      const component = manifest.components.find((c) => c.name === name);
      const placed = applied.json.receipt.placed.find((p) => p.pkg === component.pkg);
      assert.equal(placed.from, UPGRADE_MATRIX[component.pkg].base);
      assert.equal(placed.version, UPGRADE_MATRIX[component.pkg].next);
      assert.equal(readJson(join(targetOf(prefix, component.pkg), 'package.json')).version,
        UPGRADE_MATRIX[component.pkg].next, `${component.pkg} on disk was not moved forward`);
    }
    assert.equal(transactionsOf(prefix).length, 2, 'the upgrade did not open its own transaction');
  });

test('update never moves an installed copy backwards', { skip: cliSkip }, () => {
  const { prefix } = installedPrefix(nextSpecs());
  const older = makeArtifactRoot(baseSpecs());

  const planned = runJson(['update', '--prefix', prefix, '--artifacts', older.root, '--apply'], { cli });
  assert.equal(planned.code, 0, planned.all);
  assert.equal(planned.json.applied, false, 'update downgraded an installed copy');
  for (const name of UPGRADABLE) {
    assert.equal(stateOf(planned.json.plan, name), 'satisfied');
    assert.match(stepOf(planned.json.plan, name).detail, /is not older than/);
    const component = manifest.components.find((c) => c.name === name);
    assert.equal(readJson(join(targetOf(prefix, component.pkg), 'package.json')).version,
      UPGRADE_MATRIX[component.pkg].next, `${component.pkg} was moved backwards`);
  }
});

test('update replaces a copy that is outside the declared range and keeps the old tree',
  { skip: posixSkip }, () => {
    const component = declaredComponents()[0];
    const prefix = makePrefix();
    const stale = '0.0.1';   // below every declared range in this manifest
    const target = targetOf(prefix, component.pkg);
    writeFile(join(target, 'package.json'),
      JSON.stringify({ name: component.pkg, version: stale, main: 'index.js' }, null, 2));
    writeFile(join(target, 'index.js'), 'module.exports = "stale";\n');
    const drop = makeArtifactRoot([{ pkg: component.pkg, version: lowestAccepted(component.declared) }]);

    const planned = planJson(
      ['update', '--prefix', prefix, '--artifacts', drop.root, '--only', component.name], { cli });
    assert.equal(stateOf(planned, component.name), 'update');
    assert.match(stepOf(planned, component.name).detail, /is outside/);
    assert.equal(stepOf(planned, component.name).from, stale);

    const applied = runJson(
      ['update', '--prefix', prefix, '--artifacts', drop.root, '--only', component.name, '--apply'], { cli });
    assert.equal(applied.code, 0, applied.all);
    assert.equal(applied.json.receipt.displaced.length, 1);
    assert.equal(readJson(join(target, 'package.json')).version, lowestAccepted(component.declared));

    // The displaced tree is kept, not deleted: that is what makes the rollback below possible.
    const kept = applied.json.receipt.displaced[0].backup;
    assert.equal(readJson(join(kept, 'package.json')).version, stale,
      'the displaced tree was not kept verbatim under the transaction');

    const reverted = runJson(
      ['rollback', '--prefix', prefix, '--transaction', applied.json.receipt.id], { cli });
    assert.equal(reverted.code, 0, reverted.all);
    assert.equal(readJson(join(target, 'package.json')).version, stale,
      'rolling back an out-of-range replacement did not restore the previous tree');
  });

// ════════════════════════════════════════════════════════════════════════════
// E. Rollback: every committed transaction is revertible, exactly once
// ════════════════════════════════════════════════════════════════════════════

test('rollback --list reports the transactions a prefix actually has', { skip: cliSkip }, () => {
  const empty = makePrefix();
  const listed = runJson(['rollback', '--prefix', empty, '--list'], { cli });
  assert.equal(listed.code, 0, listed.all);
  assert.deepEqual(listed.json.transactions, []);
  assert.deepEqual(listing(empty), [], 'rollback --list created something under the prefix');

  const text = run(['rollback', '--prefix', empty, '--list'], { cli });
  assert.match(text.stdout, /0 transaction\(s\) under this prefix/);

  const { prefix, receipt } = installedPrefix();
  assert.deepEqual(transactionsOf(prefix), [receipt.id]);
});

test('rollback reverts a committed install and the planner sees the prefix empty again',
  { skip: posixSkip }, () => {
    const { prefix, drop, receipt } = installedPrefix();

    const reverted = runJson(['rollback', '--prefix', prefix, '--transaction', receipt.id], { cli });
    assert.equal(reverted.code, 0, reverted.all);
    assert.equal(reverted.json.reverted, true);
    assert.equal(reverted.json.removed.length, REQUIRED_COUNT);
    assert.deepEqual(reverted.json.restored, [], 'a reverted fresh install restored something');

    for (const component of declaredComponents()) {
      assert.deepEqual(listing(targetOf(prefix, component.pkg)), ['<absent>'],
        `${component.pkg} is still installed after the rollback`);
    }
    const replan = planJson(['install', '--prefix', prefix, '--artifacts', drop.root], { cli });
    assert.equal(replan.writes, REQUIRED_COUNT, 'the planner still believes the prefix is installed');

    // Nothing was deleted: the reverted trees are still under the transaction directory.
    assert.notDeepEqual(listing(join(prefix, '.aigentry-tx', receipt.id)), ['<absent>'],
      'the transaction directory was removed by the revert');
  });

test('a transaction is revertible once and an unknown id is refused', { skip: cliSkip }, () => {
  const { prefix, receipt } = installedPrefix();
  const first = run(['rollback', '--prefix', prefix, '--transaction', receipt.id], { cli });
  assert.equal(first.code, 0, first.all);

  const second = run(['rollback', '--prefix', prefix, '--transaction', receipt.id], { cli });
  assert.equal(second.code, 1, second.all);
  assert.match(second.stderr, /already been reverted/);

  const bogus = run(['rollback', '--prefix', prefix, '--transaction', 'tx-nope'], { cli });
  assert.equal(bogus.code, 1, bogus.all);
  assert.match(bogus.stderr, /unrecognized form/);

  const absent = run(
    ['rollback', '--prefix', prefix, '--transaction', 'tx-20200101T000000Z-0123456789ab'], { cli });
  assert.equal(absent.code, 1, absent.all);
  assert.match(absent.stderr, /no transaction with that id exists/);
});

test('a reverted prefix can be installed into again', { skip: posixSkip }, () => {
  const { prefix, drop, receipt } = installedPrefix();
  assert.equal(run(['rollback', '--prefix', prefix, '--transaction', receipt.id], { cli }).code, 0);

  const again = runJson(['install', '--prefix', prefix, '--artifacts', drop.root, '--apply'], { cli });
  assert.equal(again.code, 0, again.all);
  assert.equal(again.json.receipt.placed.length, REQUIRED_COUNT);
  assert.notEqual(again.json.receipt.id, receipt.id, 'the re-install reused the reverted transaction id');
  assert.deepEqual(transactionsOf(prefix).sort(), [receipt.id, again.json.receipt.id].sort());
  for (const component of declaredComponents()) {
    assert.equal(readJson(join(targetOf(prefix, component.pkg), 'package.json')).version,
      lowestAccepted(component.declared), `${component.pkg} was not re-installed`);
  }
});

// ════════════════════════════════════════════════════════════════════════════
// F. Recovery: a refused, tampered or externally changed install fails closed
// ════════════════════════════════════════════════════════════════════════════

test('install --apply refuses a prefix that does not exist and creates nothing',
  { skip: cliSkip }, () => {
    const base = tempDir('aigentry-absent-prefix-');
    const absent = join(base, 'not-created');
    const drop = makeArtifactRoot(baseSpecs());
    const applied = run(['install', '--prefix', absent, '--artifacts', drop.root, '--apply'], { cli });
    assert.equal(applied.code, 1, applied.all);
    assert.match(applied.stderr, /the install prefix does not exist|blocked/);
    assert.deepEqual(listing(absent), ['<absent>'], 'the installer created the prefix it refused');
    assert.deepEqual(listing(base), [], 'the installer wrote next to the prefix it refused');
  });

test('a tampered artifact is refused before anything is placed, even with --force',
  { skip: posixSkip }, () => {
    const attempts = declaredComponents().map((component) => {
      const prefix = makePrefix();
      const drop = makeArtifactRoot(baseSpecs());
      const tampered = drop.treeOf(component.pkg, lowestAccepted(component.declared));
      fs.appendFileSync(join(tampered, 'index.js'), '\n// injected after the index was written\n');

      const report = runJson(['preflight', '--prefix', prefix, '--artifacts', drop.root], { cli });
      assert.equal(report.code, 1, report.all);
      assert.ok(report.json.blocking.includes('installer.artifact.digests'));
      const { detail } = checkOf(report.json, 'installer.artifact.digests');
      assert.match(detail, /digest check/);
      assert.ok(detail.includes(component.pkg), `the refusal does not name ${component.pkg}`);

      const applied = run(['install', '--prefix', prefix, '--artifacts', drop.root, '--apply'], { cli });
      assert.equal(applied.code, 1, applied.all);
      assert.match(applied.stderr, /preflight is blocked|nothing was written/);
      assert.deepEqual(listing(prefix), [], 'a blocked apply wrote into the prefix');

      // --force gets past the preflight, and staging still refuses the tree. Because every
      // artifact is staged before the first rename, a staging refusal means nothing was
      // committed: node_modules is never even created.
      const forced = run(
        ['install', '--prefix', prefix, '--artifacts', drop.root, '--apply', '--force'], { cli });
      assert.equal(forced.code, 1, forced.all);
      assert.match(forced.stderr, /digest check|rolled back/);
      assert.deepEqual(listing(nodeModules(prefix)), ['<absent>'],
        'a refused staging left node_modules behind');
      const transactions = transactionsOf(prefix);
      assert.equal(transactions.length, 1, 'the forced attempt left no transaction record');
      return { prefix, id: transactions[0] };
    });
    assert.equal(attempts.length, REQUIRED_COUNT);

    // Each failed attempt is on the record and is not revertible: it never committed.
    for (const { prefix, id } of attempts) {
      const revert = run(['rollback', '--prefix', prefix, '--transaction', id], { cli });
      assert.equal(revert.code, 1, revert.all);
      assert.match(revert.stderr, /never committed/);
    }
  });

test('a target path that is not a directory blocks the plan and is left untouched',
  { skip: posixSkip }, () => {
    const component = declaredComponents()[0];
    const prefix = makePrefix();
    const drop = makeArtifactRoot(baseSpecs());
    const target = targetOf(prefix, component.pkg);
    writeFile(target, 'not a package tree\n');
    const before = listing(nodeModules(prefix));

    const planned = runJson(['install', '--prefix', prefix, '--artifacts', drop.root], { cli });
    assert.equal(planned.code, 1, planned.all);
    assert.equal(stateOf(planned.json.plan, component.name), 'blocked');
    assert.match(stepOf(planned.json.plan, component.name).detail, /not a directory/);

    const applied = run(['install', '--prefix', prefix, '--artifacts', drop.root, '--apply'], { cli });
    assert.equal(applied.code, 1, applied.all);
    assert.equal(fs.readFileSync(target, 'utf8'), 'not a package tree\n',
      'the blocked install overwrote the occupied target path');
    assert.deepEqual(listing(nodeModules(prefix)), before, 'the blocked install wrote into node_modules');
  });

test('rollback refuses a tree that changed after it was placed, and --force still recovers',
  { skip: posixSkip }, () => {
    const component = declaredComponents()[0];
    const { prefix, receipt } = installedPrefix();
    const target = targetOf(prefix, component.pkg);
    fs.appendFileSync(join(target, 'index.js'), '\n// changed by somebody else\n');

    const refused = run(['rollback', '--prefix', prefix, '--transaction', receipt.id], { cli });
    assert.equal(refused.code, 1, refused.all);
    assert.match(refused.stderr, /changed since this transaction placed it/);
    assert.ok(exists(target), 'the refused rollback moved the tree anyway');
    for (const other of declaredComponents()) {
      assert.ok(exists(targetOf(prefix, other.pkg)),
        `the refused rollback removed ${other.pkg} before failing`);
    }

    const forced = runJson(['rollback', '--prefix', prefix, '--transaction', receipt.id, '--force'], { cli });
    assert.equal(forced.code, 0, forced.all);
    assert.equal(forced.json.removed.length, REQUIRED_COUNT);
    for (const other of declaredComponents()) {
      assert.deepEqual(listing(targetOf(prefix, other.pkg)), ['<absent>'],
        `${other.pkg} survived the forced rollback`);
    }
  });

test('an independently installed component outside the prefix is reported and never touched',
  { skip: posixSkip }, () => {
    const telepty = componentByPkg('@dmsdc-ai/aigentry-telepty') || declaredComponents()[0];
    const version = lowestAccepted(telepty.declared);
    const outside = tempDir('aigentry-independent-');
    const outsideTarget = join(outside, 'node_modules', ...telepty.pkg.split('/'));
    writeFile(join(outsideTarget, 'package.json'),
      JSON.stringify({ name: telepty.pkg, version, main: 'index.js' }, null, 2));
    writeFile(join(outsideTarget, 'index.js'), 'module.exports = "independent";\n');
    const outsideBefore = listing(outside);

    const prefix = makePrefix();
    const drop = makeArtifactRoot(baseSpecs());
    const env = { NODE_PATH: join(outside, 'node_modules') };

    const planned = planJson(['install', '--prefix', prefix, '--artifacts', drop.root], { cli, env });
    assert.equal(stateOf(planned, telepty.name), 'independent',
      'an in-range copy outside the prefix did not keep the component out of the plan');
    assert.equal(stepOf(planned, telepty.name).independent.version, version);
    assert.equal(planned.writes, REQUIRED_COUNT - 1);

    const applied = runJson(['install', '--prefix', prefix, '--artifacts', drop.root, '--apply'],
      { cli, env });
    assert.equal(applied.code, 0, applied.all);
    assert.equal(applied.json.receipt.placed.length, REQUIRED_COUNT - 1);
    assert.ok(!applied.json.receipt.placed.some((p) => p.pkg === telepty.pkg),
      'the installer duplicated a component that was already installed elsewhere');
    assert.deepEqual(listing(targetOf(prefix, telepty.pkg)), ['<absent>'],
      'the installer placed a second copy next to an independent one');
    assert.deepEqual(listing(outside), outsideBefore,
      'the installer modified a copy it does not own');
  });

test('two private prefixes install from one artifact drop without touching each other',
  { skip: posixSkip }, () => {
    const drop = makeArtifactRoot(baseSpecs());
    const first = makePrefix();
    const second = makePrefix();

    const a = runJson(['install', '--prefix', first, '--artifacts', drop.root, '--apply'], { cli });
    const b = runJson(['install', '--prefix', second, '--artifacts', drop.root, '--apply'], { cli });
    assert.equal(a.code, 0, a.all);
    assert.equal(b.code, 0, b.all);
    assert.notEqual(a.json.receipt.id, b.json.receipt.id);
    assert.deepEqual(transactionsOf(first), [a.json.receipt.id],
      'one prefix can see another prefix\'s transactions');
    assert.deepEqual(transactionsOf(second), [b.json.receipt.id]);

    const secondBefore = listing(nodeModules(second));
    assert.equal(run(['rollback', '--prefix', first, '--transaction', a.json.receipt.id], { cli }).code, 0);
    assert.deepEqual(listing(nodeModules(second)), secondBefore,
      'rolling back one prefix changed another');
    assert.equal(planJson(['install', '--prefix', second, '--artifacts', drop.root], { cli }).writes, 0,
      'the second prefix lost its install when the first was rolled back');
  });

// ════════════════════════════════════════════════════════════════════════════
// G. Service activation: foreground only, argv only, nothing registered
// ════════════════════════════════════════════════════════════════════════════

/** A synthetic local UI runtime that records its own argv and exits. Binds no socket. */
const RECORDER = `import * as fs from 'node:fs';
import { join } from 'node:path';
const argv = process.argv.slice(2);
const data = argv[argv.indexOf('--data') + 1];
fs.writeFileSync(join(data, 'argv.json'), JSON.stringify(argv), { mode: 0o600 });
`;

/** A relocated copy whose apps/server/main.mjs is the recorder above. */
function relocateWithRecorder() {
  const copy = relocate();
  writeFile(join(copy.dest, ...RUNTIME_REL), RECORDER);
  return copy;
}

test('serve resolves the documented argv on a dry run and starts nothing', { skip: appsSkip }, () => {
  const data = tempDir('aigentry-data-');
  const before = listing(data);
  const dry = runJson(['serve', '--data', data, '--port', '65501', '--dry-run'], { cli });

  assert.equal(dry.code, 0, dry.all);
  assert.equal(dry.json.schema, 'aigentry.start/v1');
  assert.equal(dry.json.started, false);
  assert.equal(dry.json.data, '<dir>');
  assert.equal(dry.json.port, 65501);
  assert.equal(dry.json.entry, RUNTIME_REL.join('/'));
  assert.deepEqual(dry.json.argv, [RUNTIME_REL.join('/'), '--data', '<dir>', '--port', '65501'],
    'the runtime argv is not the documented --data DIR --port N');
  assert.deepEqual(listing(data), before, 'a dry-run serve wrote into the data directory');

  const text = run(['serve', '--data', data, '--port', '65501', '--dry-run'], { cli });
  assert.match(text.stdout, /No process was spawned, nothing was installed and no service was changed\./);
  for (const output of [dry.all, text.all]) {
    assert.ok(!output.includes(data), 'the output names the data directory');
    assert.ok(!output.includes(INSTALLED.dest), 'the output names the package directory');
  }
});

test('serve runs the local UI runtime in the foreground with an argv array, never a shell',
  { skip: appsSkip }, () => {
    const copy = relocateWithRecorder();
    const base = tempDir('aigentry-data-');
    // A directory name a shell would mangle: if any of this were interpolated into a command
    // string, `pwned` would appear and the recorded argv would not be one element.
    const data = join(base, "odd name; $(touch pwned) && 'quoted' | x");
    fs.mkdirSync(data, { mode: 0o700 });

    const started = runJson(['serve', '--data', data, '--port', '65502'], { cli: copy.cli });
    assert.equal(started.code, 0, started.all);
    assert.equal(started.json.started, true);
    assert.equal(started.json.exit.code, 0, 'the local UI runtime did not exit cleanly');
    assert.equal(started.json.exit.signal, null);

    const recorded = readJson(join(data, 'argv.json'));
    assert.deepEqual(recorded, ['--data', data, '--port', '65502'],
      'the runtime did not receive the data directory as one verbatim argv element');
    assert.deepEqual(listing(base).filter((line) => line.startsWith('pwned')), [],
      'a shell interpreted the data directory name');

    // Foreground only: the child is gone and nothing was registered anywhere.
    assert.deepEqual(listing(data).map((line) => line.split(' ')[0]), ['argv.json'],
      'the runtime left more than its own recording behind');
  });

test('a dry run does not spawn the local UI runtime at all', { skip: appsSkip }, () => {
  const copy = relocateWithRecorder();
  const data = tempDir('aigentry-data-');
  const dry = run(['serve', '--data', data, '--port', '65503', '--dry-run'], { cli: copy.cli });
  assert.equal(dry.code, 0, dry.all);
  assert.deepEqual(listing(data), [], 'the dry run spawned the runtime anyway');
});

test('serve refuses an absent data directory and never creates one', { skip: appsSkip }, () => {
  const base = tempDir('aigentry-data-absent-');
  const absent = join(base, 'not-created');
  const refused = run(['serve', '--data', absent, '--port', '65504'], { cli });
  assert.equal(refused.code, 1, refused.all);
  assert.match(refused.stderr, /does not exist \(it is never created for you\)/);
  assert.ok(!refused.all.includes(absent), 'the refusal names the data directory');
  assert.deepEqual(listing(absent), ['<absent>'], 'serve created the data directory it refused');
});

test('serve reports an absent local UI runtime instead of starting something else',
  { skip: cliSkip }, () => {
    const headless = relocate(REQUIRED_ROOTS);
    const data = tempDir('aigentry-data-');
    const refused = run(['serve', '--data', data, '--port', '65505'], { cli: headless.cli });
    assert.equal(refused.code, 1, refused.all);
    assert.match(refused.stderr, /the local UI runtime is unavailable/);
    assert.deepEqual(listing(data), [], 'a refused serve wrote into the data directory');

    // The same copy still preflights and still plans: the runtime is optional, the CLI is not.
    const report = runJson(['preflight'], { cli: headless.cli });
    assert.equal(checkOf(report.json, 'installer.runtime').state, 'unavailable');
    assert.equal(checkOf(report.json, 'installer.runtime').blocking, false);
    assert.equal(checkOf(report.json, 'installer.package').state, 'ok');
    assert.match(checkOf(report.json, 'installer.package').detail, /apps\/ absent/);
  });

// ════════════════════════════════════════════════════════════════════════════
// H. The product's own disclaimers — no step of this lifecycle claims more
// ════════════════════════════════════════════════════════════════════════════

test('no reporting verb claims an install was verified', { skip: cliSkip }, () => {
  const prefix = makePrefix();
  const drop = makeArtifactRoot(baseSpecs());

  const report = runJson(['preflight', '--prefix', prefix, '--artifacts', drop.root], { cli }).json;
  assert.deepEqual(report.assertions, {
    readOnly: true,
    network: false,
    downloads: false,
    spawnedProcesses: false,
    lifecycleActions: false,
    installVerified: false,
    statement: report.assertions.statement
  });
  assert.match(report.assertions.statement, /not evidence that an install succeeded/);

  const plan = report.plan;
  assert.equal(plan.assertions.network, false);
  assert.equal(plan.assertions.downloads, false);
  assert.equal(plan.assertions.shellInterpolation, false);
  assert.equal(plan.assertions.declaredRangesChanged, false);
  assert.equal(plan.assertions.appliedAnything, false);

  const compat = runJson(['compat'], { cli });
  assert.equal(compat.json.assertions.installVerified, false);
  assert.equal(compat.json.assertions.updateVerified, false);
  assert.equal(compat.json.assertions.network, false);
});

test('an applied install says in its own output that a placed tree is not a working component',
  { skip: posixSkip }, () => {
    const prefix = makePrefix();
    const drop = makeArtifactRoot(baseSpecs());
    const applied = run(['install', '--prefix', prefix, '--artifacts', drop.root, '--apply'], { cli });
    assert.equal(applied.code, 0, applied.all);
    assert.match(applied.stdout, /applied in one transaction/);
    assert.match(applied.stdout, /A placed tree is a verified copy of a local artifact\. It is not proof that the/);
    assert.match(applied.stdout, /Roll back with: aigentry rollback --prefix <dir> --transaction tx-/);
  });

test('the declared ranges in the shipped contract are never rewritten by a lifecycle verb',
  { skip: cliSkip }, () => {
    const before = fs.readFileSync(MANIFEST_FILE);
    const { prefix, drop, receipt } = installedPrefix();
    assert.equal(run(['update', '--prefix', prefix, '--artifacts', drop.root, '--apply'], { cli }).code, 0);
    assert.equal(run(['rollback', '--prefix', prefix, '--transaction', receipt.id], { cli }).code, 0);
    assert.ok(before.equals(fs.readFileSync(MANIFEST_FILE)),
      'a lifecycle verb modified shared/contracts/components.json');

    const planned = planJson(['install', '--prefix', prefix, '--artifacts', drop.root], { cli });
    for (const component of declaredComponents()) {
      assert.equal(stepOf(planned, component.name).accepts, component.gate.accepts,
        `${component.name}: the plan widened the declared range`);
      assert.equal(stepOf(planned, component.name).declared, component.declared);
    }
  });
