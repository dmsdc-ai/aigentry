/**
 * Management surface of bin/aigentry.js (node --test, subprocess only).
 *
 * Every assertion here drives the real CLI as a child process (`node bin/aigentry.js ...`)
 * and checks its exit code and its stdout/stderr, so the compatibility of the existing
 * 0.1.1 verbs and the fail-closed behaviour of the new read-only verbs are observed the
 * way a user observes them, not through internal functions.
 *
 * Offline by construction: no network call, no daemon, no live queue. Journal fixtures are
 * built in a fresh temporary directory through ../modules/tasks/store.mjs itself, so a
 * fixture is a real, digest-checked store and never a hand-rolled imitation.
 *
 * Placement: this file expects to live at <package>/tests/management.test.mjs next to
 * <package>/bin/aigentry.js. Groups whose preconditions are absent (the package tree that
 * bin/aigentry.js requires, the task store module, the separately owned recovery module)
 * are skipped with a reason rather than reported as passes.
 *
 *   node --test tests/management.test.mjs
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const CLI = join(ROOT, 'bin', 'aigentry.js');
const PKG_FILE = join(ROOT, 'package.json');
const COMPAT_FILE = join(ROOT, 'shared', 'contracts', 'compat.cjs');
const COMPAT_VERB_FILE = join(ROOT, 'lib', 'compat.js');
const STORE_FILE = join(ROOT, 'modules', 'tasks', 'store.mjs');
const RECOVERY_FILE = join(ROOT, 'modules', 'recovery', 'backup.mjs');

const exists = (p) => fs.existsSync(p);

/** The CLI cannot even load without its own package tree; say so instead of failing blind. */
const cliSkip = !exists(CLI) ? `bin/aigentry.js is not at ${CLI}`
  : !exists(PKG_FILE) ? 'package.json is absent (CLI not installed in a package tree)'
    : !exists(COMPAT_FILE) ? 'shared/contracts/compat.cjs is absent' : false;
const storeSkip = !exists(STORE_FILE) ? 'modules/tasks/store.mjs is absent' : cliSkip;
const recoveryPresent = exists(RECOVERY_FILE);

/** No user file, no installed sibling and, because the port is invalid, no daemon probe. */
const PRIVATE_HOME = tempDir('aigentry-home-');
after(() => fs.rmSync(PRIVATE_HOME, { recursive: true, force: true }));
const ISOLATED = Object.freeze({
  HOME: PRIVATE_HOME, USERPROFILE: PRIVATE_HOME, PATH: '', NODE_PATH: '', TELEPTY_PORT: '0'
});

/** Run the CLI as a child process. Never inherits a shell; never touches the network. */
function run(args, options = {}) {
  const result = spawnSync(process.execPath, [options.cli || CLI, ...args], {
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, NO_COLOR: '1', ...ISOLATED, ...(options.env || {}) }
  });
  assert.equal(result.error, undefined, `spawn failed: ${result.error && result.error.message}`);
  assert.equal(result.signal, null, `CLI was killed by ${result.signal}`);
  return { code: result.status, stdout: result.stdout || '', stderr: result.stderr || '', all: (result.stdout || '') + (result.stderr || '') };
}

function tempDir(prefix) {
  const dir = fs.mkdtempSync(join(fs.realpathSync.native(os.tmpdir()), prefix));
  return fs.realpathSync.native(dir);
}

/** Recursive listing used to prove a read-only verb changed nothing on disk. */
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

const BODY_MARKER = 'DO-NOT-PRINT-THIS-BODY-MARKER';

/**
 * A real scoped journal directory: one reserved current/note/1 record whose body is the
 * journal adapter's { layout: 1, seq, doc } envelope over a v2 coordinator document.
 */
async function makeJournal(docOverrides = {}) {
  const { openStore } = await import(pathToFileURL(STORE_FILE).href);
  const dir = join(tempDir('aigentry-journal-'), 'store');
  const store = openStore(dir);
  const doc = {
    version: 2,
    seq: 3,
    entities: { 'current/task/n:12': { revision: 1, note: BODY_MARKER } },
    changes: { 'c:change-a': { seq: 1 }, 'c:change-b': { seq: 2 } },
    conflicts: [{ changeId: 'change-b' }],
    quarantine: [],
    refusalsDropped: 0,
    devices: {
      'd:laptop': { deviceId: 'laptop', source: 'current', status: 'approved', quarantined: false },
      'd:phone': { deviceId: 'phone', source: 'legacy', status: 'revoked', quarantined: true }
    },
    pending: [{ changeId: 'change-c', device: 'laptop' }],
    held: [],
    recoveries: [],
    ...docOverrides
  };
  store.apply({
    changeId: 'j1.3.test-fixture',
    source: 'current',
    kind: 'note',
    id: '1',
    base: 0,
    body: { layout: 1, seq: doc.seq, doc }
  });
  return { dir, doc };
}

/**
 * What the operator states about a store whose only writer has returned: the offline window,
 * and the slots and bytes the store held when it opened. Never asked of the backup verb.
 */
async function heldWindow(dir) {
  const { openStore } = await import(pathToFileURL(STORE_FILE).href);
  const { slots, bytes } = openStore(dir, { openMode: 'existing' }).snapshot();
  return ['--window', 'the only writer has returned',
    '--source-slots', String(slots), '--source-bytes', String(bytes)];
}

/** A private copy of what `aigentry backup` loads, without a built engine, for a case to break. */
function copyBackupRoute(base) {
  const root = join(base, 'package');
  for (const name of ['package.json', 'bin', 'lib', 'shared', 'modules', join('runtime', 'adapter')]) {
    fs.mkdirSync(dirname(join(root, name)), { recursive: true, mode: 0o700 });
    fs.cpSync(join(ROOT, name), join(root, name), { recursive: true });
  }
  return root;
}

// ── compatibility: the 0.1.1 verbs and the preflight are unchanged ───────────

test('version prints the package version and exits 0', { skip: cliSkip }, () => {
  const r = run(['version']);
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), JSON.parse(fs.readFileSync(PKG_FILE, 'utf8')).version);
  for (const alias of ['-v', '--version']) {
    const a = run([alias]);
    assert.equal(a.code, 0);
    assert.equal(a.stdout.trim(), r.stdout.trim());
  }
});

test('help lists the legacy and the new verbs and exits 0', { skip: cliSkip }, () => {
  for (const alias of ['help', '-h', '--help']) {
    const r = run([alias]);
    assert.equal(r.code, 0);
    for (const needle of ['aigentry status', 'aigentry compat', 'aigentry doctor',
      'aigentry sync', 'aigentry devices', 'aigentry backup', 'Exit codes: 0 ok']) {
      assert.ok(r.stdout.includes(needle), `help is missing: ${needle}`);
    }
  }
});

test('status keeps its 0.1.1 table, exit code and `s` alias', { skip: cliSkip }, () => {
  const bare = run([]);
  const named = run(['status']);
  const alias = run(['s']);
  assert.equal(bare.code, 0);
  assert.equal(named.code, 0);
  assert.equal(alias.code, 0);
  assert.equal(named.stdout, bare.stdout);
  assert.equal(alias.stdout, bare.stdout);
  assert.ok(bare.stdout.includes('Module           Version     CLI'), 'status table header changed');
  assert.ok(/\d+\/\d+ modules installed/.test(bare.stdout), 'status install count line changed');
});

test('status --json is machine readable under the v1 schema', { skip: cliSkip }, () => {
  const r = run(['status', '--json']);
  assert.equal(r.code, 0);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.schema, 'aigentry.status/v1');
  assert.ok(Array.isArray(parsed.components));
  assert.ok(parsed.compat && typeof parsed.compat.verdict === 'string');
  assert.ok(Array.isArray(parsed.compat.blocking), 'the verdict came without its blocking set');
  assert.ok(!JSON.stringify(parsed.compat).includes(ROOT), 'the compatibility summary prints a local path');
});

test('compat and doctor stay read-only and use the documented exit codes', { skip: cliSkip }, () => {
  for (const cmd of ['compat', 'doctor']) {
    const text = run([cmd]);
    const json = run([cmd, '--json']);
    assert.ok([0, 1, 7].includes(text.code), `${cmd} returned ${text.code}`);
    assert.equal(json.code, text.code, `${cmd} --json disagrees with ${cmd}`);
    const parsed = JSON.parse(json.stdout);
    assert.ok(parsed && typeof parsed === 'object');
  }
  assert.ok(run(['doctor']).all.includes('meta.path'), 'doctor no longer reports meta.path');
});

test('unknown options are usage errors and unknown commands fail', { skip: cliSkip }, () => {
  assert.equal(run(['status', '--nope']).code, 2);
  assert.equal(run(['compat', '--nope']).code, 2);
  const unknown = run(['frobnicate']);
  assert.equal(unknown.code, 1);
  assert.ok(unknown.stderr.includes('Unknown command'));
});

// ── sync / devices: read-only, counts only, fail closed ─────────────────────

test('sync and devices require --store DIR', { skip: cliSkip }, () => {
  for (const cmd of ['sync', 'devices']) {
    const missing = run([cmd]);
    assert.equal(missing.code, 2, `${cmd} without --store should be a usage error`);
    assert.ok(missing.stderr.includes('--store'));
    assert.equal(run([cmd, '--store']).code, 2, `${cmd} --store without a value should be a usage error`);
    assert.equal(run([cmd, '--store', 'x', '--bogus']).code, 2);
  }
});

test('an absent journal fails closed and is not created', { skip: cliSkip }, () => {
  const base = tempDir('aigentry-absent-');
  const target = join(base, 'never-created');
  for (const cmd of ['sync', 'devices']) {
    const r = run([cmd, '--store', target]);
    assert.equal(r.code, 1, `${cmd} on a missing store must fail closed`);
    assert.ok(r.stderr.includes('journal unavailable'), r.stderr);
    assert.equal(fs.existsSync(target), false, `${cmd} created the store directory`);
  }
  const json = run(['sync', '--store', target, '--json']);
  assert.equal(json.code, 1);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.state, 'unavailable');
  assert.equal(parsed.schema, 'aigentry.sync/v1');
  assert.equal(fs.existsSync(target), false);
  fs.rmSync(base, { recursive: true, force: true });
});

test('a file, a symlink and a world-readable directory all fail closed', { skip: cliSkip }, () => {
  const base = tempDir('aigentry-badstore-');
  const asFile = join(base, 'a-file');
  fs.writeFileSync(asFile, 'not a store', { mode: 0o600 });
  const loose = join(base, 'loose-dir');
  fs.mkdirSync(loose, { mode: 0o755 });
  fs.chmodSync(loose, 0o755);
  const link = join(base, 'a-link');
  fs.symlinkSync(loose, link);

  for (const target of [asFile, link, loose]) {
    for (const cmd of ['sync', 'devices']) {
      const r = run([cmd, '--store', target]);
      assert.equal(r.code, 1, `${cmd} accepted an unsafe store`);
      assert.ok(r.stderr.includes('journal unavailable'), r.stderr);
    }
  }
  fs.rmSync(base, { recursive: true, force: true });
});

test('an empty but valid store holds no journal record and fails closed', { skip: storeSkip }, async () => {
  const { openStore } = await import(pathToFileURL(STORE_FILE).href);
  const dir = join(tempDir('aigentry-empty-'), 'store');
  openStore(dir);
  for (const cmd of ['sync', 'devices']) {
    const r = run([cmd, '--store', dir]);
    assert.equal(r.code, 1);
    assert.ok(r.stderr.includes('no coordinator journal record'), r.stderr);
  }
});

test('a directory holding real task data is refused as not scoped', { skip: storeSkip }, async () => {
  const { openStore } = await import(pathToFileURL(STORE_FILE).href);
  const dir = join(tempDir('aigentry-shared-'), 'store');
  const store = openStore(dir);
  store.apply({ changeId: 'task-12', source: 'current', kind: 'task', id: '12', base: 0, body: { title: BODY_MARKER } });
  for (const cmd of ['sync', 'devices']) {
    const r = run([cmd, '--store', dir]);
    assert.equal(r.code, 1, `${cmd} read a directory shared with task data`);
    assert.ok(r.stderr.includes('not a scoped journal'), r.stderr);
    assert.ok(!r.all.includes(BODY_MARKER), 'a record body leaked into the refusal');
  }
});

test('an unrecognized document version fails closed', { skip: storeSkip }, async () => {
  const { dir } = await makeJournal({ version: 99 });
  for (const cmd of ['sync', 'devices']) {
    const r = run([cmd, '--store', dir]);
    assert.equal(r.code, 1);
    assert.ok(r.stderr.includes('unrecognized journal document version'), r.stderr);
  }
});

test('sync summarises the journal as counts and prints no body, proof or path', { skip: storeSkip }, async () => {
  const { dir } = await makeJournal();
  const r = run(['sync', '--store', dir]);
  assert.equal(r.code, 0, r.all);
  assert.ok(r.stdout.includes('read-only'), r.stdout);
  assert.ok(!r.all.includes(BODY_MARKER), 'a record body leaked into sync output');
  assert.ok(!r.all.includes(dir), 'the store path leaked into sync output');

  const json = JSON.parse(run(['sync', '--store', dir, '--json']).stdout);
  assert.equal(json.schema, 'aigentry.sync/v1');
  assert.equal(json.readOnly, true);
  assert.deepEqual(json.journal, { layout: 1, documentVersion: 2, seq: 3, revision: 1, slots: 1 });
  assert.deepEqual(json.counts, {
    entities: 1, changes: 2, conflicts: 1, pending: 1, held: 0,
    quarantine: 0, recoveries: 0, refusalsDropped: 0
  });
  assert.ok(!JSON.stringify(json).includes(BODY_MARKER));
  assert.ok(!JSON.stringify(json).includes(dir));
});

test('devices summarises admission state as counts without device identifiers', { skip: storeSkip }, async () => {
  const { dir } = await makeJournal();
  const r = run(['devices', '--store', dir]);
  assert.equal(r.code, 0, r.all);
  assert.ok(!r.all.includes('laptop') && !r.all.includes('phone'), 'a device identifier leaked');
  assert.ok(!r.all.includes(dir), 'the store path leaked into devices output');

  const json = JSON.parse(run(['devices', '--store', dir, '--json']).stdout);
  assert.equal(json.schema, 'aigentry.devices/v1');
  assert.deepEqual(json.counts, { total: 2, approved: 1, revoked: 1, quarantined: 1, other: 0 });
  assert.deepEqual(json.bySource, { current: 1, legacy: 1, other: 0 });
  assert.deepEqual(json.queued, { pending: 1, held: 0 });
  const serialized = JSON.stringify(json);
  assert.ok(!serialized.includes('laptop') && !serialized.includes('phone'));
});

test('reading a journal mutates nothing on disk', { skip: storeSkip }, async () => {
  const { dir } = await makeJournal();
  const before = listing(dir);
  const beforeMode = fs.lstatSync(dir).mode & 0o7777;
  for (const args of [['sync'], ['devices'], ['sync', '--json'], ['devices', '--json']]) {
    assert.equal(run([...args, '--store', dir]).code, 0);
  }
  assert.deepEqual(listing(dir), before, 'a read-only verb changed the store contents');
  assert.equal(fs.lstatSync(dir).mode & 0o7777, beforeMode, 'a read-only verb changed the store mode');
});

// ── backup / restore: delegated, never claimed ──────────────────────────────

test('backup validates its two operands before importing anything', { skip: cliSkip }, () => {
  const base = tempDir('aigentry-backup-');
  const source = join(base, 'source');
  fs.mkdirSync(source, { mode: 0o700 });
  const dest = join(base, 'dest');

  assert.equal(run(['backup']).code, 2, 'backup without operands should be a usage error');
  assert.equal(run(['backup', source]).code, 2, 'backup with one operand should be a usage error');
  assert.equal(run(['backup', source, dest, 'extra']).code, 2);
  assert.equal(run(['backup', '--bogus', source, dest]).code, 2);

  const missingSource = run(['backup', join(base, 'absent'), dest]);
  assert.equal(missingSource.code, 1);
  assert.ok(missingSource.stderr.includes('SOURCE does not exist'));

  fs.mkdirSync(dest, { mode: 0o700 });
  const existingDest = run(['backup', source, dest]);
  assert.equal(existingDest.code, 1);
  assert.ok(existingDest.stderr.includes('already exists'));
  assert.equal(run(['backup', source, source]).code, 1);
  fs.rmSync(base, { recursive: true, force: true });
});

test('backup and restore refuse to claim success when the recovery module is absent',
  { skip: storeSkip }, async () => {
    const { dir: source } = await makeJournal();
    const stated = await heldWindow(source);
    const base = tempDir('aigentry-norecovery-');
    const root = copyBackupRoute(base);
    const cli = join(root, 'bin', 'aigentry.js');
    // The same copy and the same request work until the module is taken away.
    const kept = join(base, 'kept');
    const whole = run(['backup', source, kept, ...stated], { cli });
    assert.equal(whole.code, 0, whole.all);
    fs.rmSync(join(root, 'modules', 'recovery', 'backup.mjs'));

    const dest = join(base, 'dest');
    for (const args of [['backup', source, dest], ['backup', '--restore', kept, dest]]) {
      const r = run([...args, ...stated], { cli });
      assert.equal(r.code, 1, 'a missing recovery module must fail closed');
      assert.ok(r.stderr.includes('could not be loaded'), r.stderr);
      assert.ok(r.stderr.includes('nothing was copied'), r.stderr);
      assert.ok(!/complete/i.test(r.stdout), 'success was claimed without the recovery module');
      assert.equal(fs.existsSync(dest), false, 'the destination was created by the CLI itself');
    }
    fs.rmSync(base, { recursive: true, force: true });
  });

test('backup delegates to modules/recovery/backup.mjs when it is present',
  { skip: cliSkip || (!recoveryPresent && 'modules/recovery/backup.mjs is not available yet') }, async () => {
    const recovery = await import(pathToFileURL(RECOVERY_FILE).href);
    assert.equal(typeof recovery.backup, 'function', 'recovery module must export backup()');
    assert.equal(typeof recovery.restore, 'function', 'recovery module must export restore()');
    const base = tempDir('aigentry-recovery-');
    const { dir: source } = await makeJournal();
    const before = listing(source);
    const dest = join(base, 'copy');
    const unstated = run(['backup', source, dest]);
    assert.equal(unstated.code, 1, 'a backup without an offline window must be refused');
    assert.ok(unstated.stderr.includes('--window, --source-slots, --source-bytes required'), unstated.stderr);
    assert.equal(fs.existsSync(dest), false, 'a refused backup left a copy');

    const r = run(['backup', source, dest, ...await heldWindow(source)]);
    assert.equal(r.code, 0, r.all);
    assert.ok(r.stdout.includes('reported backup complete'));
    assert.equal(fs.existsSync(dest), true, 'exit 0 was reported without a destination');
    assert.deepEqual(listing(source), before, 'the source changed inside the window');
    fs.rmSync(base, { recursive: true, force: true });
  });

// ── regressions for two blocking defects (F1, F2) ────────────────────────────
//
// Each test below fails on
// the reviewed baseline and passes after the corresponding correction:
//   F1 — `@dmsdc-ai/aterm` was a declared 0.1.1 dependency gated as optional, so an
//        absent or out-of-range copy could pass. Brain exercises this gate on the candidate.
//   F2 — `META_ROOT.startsWith(dir)` discards every ancestor of the meta package, which is
//        exactly `<prefix>/lib` under a global install (lib/compat.js, independentRoots).
// All of it is offline: pure evaluation of the shipped manifest, plus the CLI driven as a
// child process against fixtures in a fresh temporary directory.

const MANIFEST_FILE = join(ROOT, 'shared', 'contracts', 'components.json');
const manifestSkip = cliSkip || (!exists(MANIFEST_FILE) ? 'shared/contracts/components.json is absent' : false);

/** Required and blocking. aterm is declared and bundled too, but only detected. */
const REQUIRED = ['telepty', 'devkit', 'brain', 'deliberation'];

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
/** '^0.2.14' → '0.2.14': the lowest version the declared range accepts. */
const lowestAccepted = (range) => String(range).replace(/^[\^~>=v\s]+/, '');

async function requireCjs(file) {
  const { createRequire } = await import('node:module');
  return createRequire(import.meta.url)(file);
}

/** Evaluate the real shipped manifest against in-memory observations. Touches no disk copy. */
async function evaluateManifest(versionFor, nodeVersion = '20.11.0') {
  const compat = await requireCjs(COMPAT_FILE);
  const manifest = compat.loadManifest(MANIFEST_FILE);
  const observed = {};
  for (const c of manifest.components) {
    const version = versionFor(c);
    observed[c.pkg] = {
      bundled: version === null ? null
        : { version, root: join('/synthetic/node_modules', c.pkg), source: 'bundled' },
      independent: null
    };
  }
  return compat.evaluate({
    manifest,
    origin: MANIFEST_FILE,
    observed,
    nodeVersion,                    // by default the declared floor, which the node gate accepts
    platform: 'linux',
    arch: 'x64'
  });
}

/** Every component in range, except the one named, which is absent or at `version`. */
const allInRangeExcept = (name, version) => (c) =>
  c.name === name ? version : (c.declared == null ? null : lowestAccepted(c.declared));

test('F1 — every required production dependency is declared, gated and blocking, and aterm is optional',
  { skip: manifestSkip }, () => {
    const pkg = readJson(PKG_FILE);
    const manifest = readJson(MANIFEST_FILE);
    const deps = pkg.dependencies || {};
    const declared = manifest.components.filter((c) => c.declared != null);
    assert.equal(declared.length, 5);
    assert.deepEqual(Object.fromEntries(declared.map((c) => [c.pkg, c.declared])), deps);
    const gated = declared.filter((c) => c.name !== 'aterm');
    assert.deepEqual(gated.map((c) => c.name), REQUIRED);

    for (const c of gated) {
      assert.equal(deps[c.pkg], c.declared,
        `${c.pkg}: manifest declares ${c.declared} but package.json declares ${deps[c.pkg]}`);
      assert.equal(c.required, true,
        `${c.pkg} is a declared production dependency but the manifest marks it required:false`);
      assert.equal(c.gate.blocking, true,
        `${c.pkg} is a declared production dependency but its gate is non-blocking, so a missing or out-of-range copy would still report PASS`);
      assert.equal(c.gate.accepts, c.declared,
        `${c.pkg}: gate.accepts must equal the declared range (no widening in this task)`);
    }
    const aterm = declared.find((c) => c.name === 'aterm');
    assert.equal(aterm.kind, 'bundled');
    assert.equal(aterm.gate.accepts, aterm.declared);
    assert.equal(aterm.gate.blocking, false, 'aterm is only detected, so it must not block');
    assert.equal(aterm.required, false, 'aterm is optional but the manifest marks it required');
    // The optional components stay optional: absence must never be a failure.
    for (const c of manifest.components.filter((x) => x.declared == null)) {
      assert.equal(c.required, false, `${c.pkg} has no declared range but is marked required`);
      assert.equal(Boolean(c.gate.blocking), false, `${c.pkg} has no declared range but blocks`);
      assert.ok(!Object.prototype.hasOwnProperty.call(deps, c.pkg),
        `${c.pkg} is a dependency of this package and must therefore declare a range`);
    }
  });

test('F1 — an absent brain blocks the preflight instead of reporting PASS',
  { skip: manifestSkip }, async () => {
    const report = await evaluateManifest(allInRangeExcept('brain', null));
    const brain = report.components.find((r) => r.name === 'brain');
    assert.ok(brain, 'brain is no longer in the manifest');
    assert.equal(brain.state, 'missing', `absent brain reported as '${brain.state}'`);
    assert.equal(brain.blocking, true, 'an absent declared dependency did not block');
    assert.ok(brain.remedy, 'a blocking state must carry a remedy for the operator');
    assert.ok(report.blocking.includes('brain'), `blocking=[${report.blocking}]`);
    assert.equal(report.verdict, 'blocked', `verdict=${report.verdict}`);
    assert.equal(report.exitCode, 1, `exitCode=${report.exitCode}`);
    assert.equal(report.assertions.installVerified, false, 'no report may claim an install');
  });

test('F1 — an out-of-range brain blocks the preflight instead of reporting PASS',
  { skip: manifestSkip }, async () => {
    const report = await evaluateManifest(allInRangeExcept('brain', '0.1.0'));
    const brain = report.components.find((r) => r.name === 'brain');
    assert.equal(brain.state, 'incompatible', `0.1.0 against ^0.2.8 reported as '${brain.state}'`);
    assert.equal(brain.blocking, true, 'an out-of-range declared dependency did not block');
    assert.ok(report.blocking.includes('brain'), `blocking=[${report.blocking}]`);
    assert.equal(report.verdict, 'blocked', `verdict=${report.verdict}`);
    assert.equal(report.exitCode, 1, `exitCode=${report.exitCode}`);
    // The fix must not widen anything: the declared range is still what is gated against.
    assert.equal(brain.accepts, brain.declared);
  });

test('F1 — with every declared copy in range the preflight still passes',
  { skip: manifestSkip }, async () => {
    const report = await evaluateManifest(allInRangeExcept('__none__', null));
    assert.deepEqual(report.blocking, [], `in-range tree blocked on [${report.blocking}]`);
    assert.equal(report.verdict, 'pass', `verdict=${report.verdict}`);
    assert.equal(report.exitCode, 0);
    const optional = report.components.filter((r) => r.declared === null);
    assert.ok(optional.length === 2 && optional.every((r) => r.state === 'unavailable' && !r.blocking),
      'an absent optional component must stay non-blocking');
  });

test('F1 — an absent aterm is reported as optional and never blocks',
  { skip: manifestSkip }, async () => {
    const report = await evaluateManifest(allInRangeExcept('aterm', null));
    const aterm = report.components.find((r) => r.name === 'aterm');
    assert.equal(aterm.blocking, false);
    assert.equal(report.verdict, 'pass', `verdict=${report.verdict}`);
    assert.equal(report.exitCode, 0);
    assert.deepEqual([aterm.kind, aterm.required, aterm.declared, aterm.state],
      ['bundled', false, '^0.2.14', 'unavailable']);
  });

test('F1 — a Node below the declared floor is refused with every component in range',
  { skip: manifestSkip }, async () => {
    assert.equal(readJson(PKG_FILE).engines.node, '>=20.11.0');
    for (const old of ['20.0.0', '20.10.0']) {
      const report = await evaluateManifest(allInRangeExcept('__none__', null), old);
      assert.deepEqual(report.blocking, ['node.engine'], `Node ${old}: blocking=[${report.blocking}]`);
      assert.equal(report.verdict, 'blocked');
      assert.equal(report.exitCode, 1);
    }
  });

test('F1 — status and compat never contradict each other about a bundled module',
  { skip: manifestSkip }, () => {
    const status = JSON.parse(run(['status', '--json']).stdout);
    const compatRun = run(['compat', '--json']);
    const report = JSON.parse(compatRun.stdout);
    assert.equal(compatRun.code, report.exitCode, 'compat exit code disagrees with its report');
    assert.equal(status.compat.verdict, report.verdict, 'status and compat give different verdicts');
    assert.deepEqual(status.compat.blocking, report.blocking, 'status and compat block on different components');
    assert.deepEqual(status.components.filter((r) => r.required).map((r) => r.name), REQUIRED);

    for (const row of status.components) {
      const inReport = report.components.find((r) => r.pkg === row.package);
      assert.ok(inReport, `${row.package} is in status but not in the compat report`);
      assert.equal(row.state, inReport.state, `${row.package}: status/compat state disagree`);
      assert.equal(row.kind, inReport.kind, `${row.package}: status/compat kind disagree`);
      assert.equal(row.declared, inReport.declared, `${row.package}: status/compat range disagree`);
      if (row.name === 'aterm') {
        assert.deepEqual([row.kind, row.required, row.declared], ['bundled', false, '^0.2.14']);
        assert.equal(inReport.blocking, false, 'aterm is only detected, so it must not block');
      }
      if (row.kind === 'bundled' && row.required && row.installed === false) {
        // status prints '✗ missing' for this module; the gate must not call that a PASS.
        assert.equal(inReport.state, 'missing', `${row.package}: not installed but state=${inReport.state}`);
        assert.equal(inReport.blocking, true,
          `${row.package}: status shows it missing while the preflight does not block`);
        assert.notEqual(report.verdict, 'pass',
          `a module status prints as missing left the preflight verdict at '${report.verdict}'`);
        assert.notEqual(compatRun.code, 0, 'compat exited 0 with a missing bundled module');
      }
    }
  });

test('F2 — a global install prefix on PATH yields the roots that hold a sibling copy',
  { skip: cliSkip }, async () => {
    const cli = await requireCjs(COMPAT_VERB_FILE);
    assert.equal(typeof cli.independentRoots, 'function', 'independentRoots is no longer exported');

    // Global layout: META_ROOT is <prefix>/lib/node_modules/@dmsdc-ai/aigentry and <prefix>/bin
    // is on PATH, so <prefix>/lib and <prefix> are ancestors of this package — and are exactly
    // the roots a separately installed copy lives under. They must not be filtered out.
    const prefix = dirname(ROOT);
    const roots = cli.independentRoots({ PATH: join(prefix, 'bin'), NODE_PATH: '' });
    assert.ok(roots.includes(join(prefix, 'lib')),
      `<prefix>/lib was dropped from the independent roots: [${roots}]`);
    assert.ok(roots.includes(prefix), `<prefix> was dropped from the independent roots: [${roots}]`);

    // The old test was also unanchored: a *different* directory that merely shares a string
    // prefix with META_ROOT (…/full1 vs …/full) must still be inspected.
    const sharedPrefix = ROOT.slice(0, -1);
    const siblingRoots = cli.independentRoots({ PATH: join(sharedPrefix, 'bin'), NODE_PATH: '' });
    assert.ok(siblingRoots.includes(sharedPrefix),
      `a path-prefix sibling was excluded as if it were this package: [${siblingRoots}]`);

    // NODE_PATH entries contribute their parent, and nothing is duplicated.
    const viaNodePath = cli.independentRoots({ PATH: '', NODE_PATH: join(prefix, 'lib', 'node_modules') });
    assert.deepEqual(viaNodePath, [join(prefix, 'lib')]);
    assert.deepEqual(cli.independentRoots({ PATH: '', NODE_PATH: '' }), []);
    const twice = cli.independentRoots({
      PATH: [join(prefix, 'bin'), join(prefix, 'bin')].join(':'), NODE_PATH: ''
    });
    assert.equal(new Set(twice).size, twice.length, `duplicate roots: [${twice}]`);
  });

test('F2 — a sibling copy under a global prefix is reported as independent',
  { skip: manifestSkip }, () => {
    const pkgName = '@dmsdc-ai/aigentry-telepty';
    const version = lowestAccepted(readJson(MANIFEST_FILE).components
      .find((c) => c.pkg === pkgName).declared);
    const base = tempDir('aigentry-global-');
    const prefixBin = join(base, 'prefix', 'bin');
    const siblingRoot = join(base, 'prefix', 'lib', 'node_modules', '@dmsdc-ai', 'aigentry-telepty');
    fs.mkdirSync(prefixBin, { recursive: true, mode: 0o700 });
    fs.mkdirSync(siblingRoot, { recursive: true, mode: 0o700 });
    fs.writeFileSync(join(siblingRoot, 'package.json'),
      JSON.stringify({ name: pkgName, version }), { mode: 0o600 });

    const withPrefix = run(['compat', '--json'], { env: { PATH: prefixBin, NODE_PATH: '' } });
    assert.ok([0, 1, 7].includes(withPrefix.code), `compat returned ${withPrefix.code}`);
    const report = JSON.parse(withPrefix.stdout);
    assert.equal(withPrefix.code, report.exitCode);
    const telepty = report.components.find((r) => r.pkg === pkgName);
    assert.ok(telepty.copies.independent,
      'a sibling global copy was not reported as independent (copies.independent is null)');
    assert.equal(telepty.copies.independent.root, siblingRoot);
    assert.equal(telepty.copies.independent.version, version);
    assert.equal(telepty.copies.independent.state, 'ok',
      `the sibling copy was gated as '${telepty.copies.independent.state}' against its declared range`);
    assert.ok(['ok', 'skew'].includes(telepty.state), `telepty state=${telepty.state}`);

    // Control: without that prefix on PATH there is no sibling root to find.
    const without = JSON.parse(run(['compat', '--json'], { env: { PATH: '', NODE_PATH: '' } }).stdout);
    assert.equal(without.components.find((r) => r.pkg === pkgName).copies.independent, null,
      'an independent copy was reported from a prefix that is not on PATH');

    // Still read-only: the inspected prefix is untouched.
    assert.deepEqual(fs.readdirSync(siblingRoot), ['package.json']);
    fs.rmSync(base, { recursive: true, force: true });
  });

test('sync and devices never forward a store path out of the task store module',
  {
    skip: storeSkip
      || (process.platform === 'win32' && 'POSIX directory permissions are required')
      || (typeof process.getuid === 'function' && process.getuid() === 0
        && 'running as root: permissions are not enforced')
  }, async () => {
    const { dir } = await makeJournal();
    fs.chmodSync(dir, 0o000);                  // force the store module to fail while reading
    try {
      for (const cmd of ['sync', 'devices']) {
        const r = run([cmd, '--store', dir]);
        assert.equal(r.code, 1, `${cmd} did not fail closed on an unreadable store`);
        assert.ok(r.all.includes('journal unavailable'), r.all);
        assert.ok(!r.all.includes(dir), `${cmd} printed the store path: ${r.all}`);
        assert.ok(!r.all.includes(os.tmpdir()), `${cmd} printed a path from the store: ${r.all}`);
        assert.ok(!r.all.includes(BODY_MARKER), 'a record body leaked into the refusal');

        const json = run([cmd, '--store', dir, '--json']);
        assert.equal(json.code, 1);
        const parsed = JSON.parse(json.stdout);
        assert.equal(parsed.state, 'unavailable');
        assert.ok(!parsed.reason.includes(dir) && !parsed.reason.includes(os.tmpdir()),
          `the refusal reason carries a path: ${parsed.reason}`);
      }
    } finally {
      fs.chmodSync(dir, 0o700);
      fs.rmSync(resolve(dir, '..'), { recursive: true, force: true });
    }
  });
