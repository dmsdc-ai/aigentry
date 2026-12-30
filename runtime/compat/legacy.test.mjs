// legacy.test.mjs — characterization of the EXISTING HUB pure-JS registry/CLI.
//
// Scope: pin the observable behaviour of the staged HUB commit as it is
// today, before any Rust opt-in adapter exists. Nothing here is a wish: every assertion is the
// value the current code actually produces. No production file is edited.
//
// Isolation contract:
//   * every runtime is built from the HUB's own `createRuntime()` with EVERY side-channel
//     overridden — dummy HOME, empty PATH, injected http/spawn/spawnSync/prompt doubles;
//   * no network: `rt.http` is an inert function, `telepty.httpGetJson` is never reached;
//   * no process is ever created: `rt.spawn` / `rt.spawnSync` only record their arguments;
//   * no service (telepty daemon, orchestrator boot) is started, probed or signalled.
//
// Portability: AIGENTRY_HUB_FIXTURE / AIGENTRY_WORK_FIXTURE must name the two staged
// package roots. There is no default - see compat/README.md for the fixture tree.
//
// Run:  node --test legacy.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);

/** A staged fixture root, named explicitly by environment - never guessed. */
function fixtureRoot(variable, marker) {
  const value = process.env[variable];
  assert.ok(value, `${variable} must point at the staged fixture root`);
  const root = path.resolve(value);
  assert.ok(fs.existsSync(path.join(root, marker)), `${variable} has no ${marker}`);
  return root;
}

const HUB = fixtureRoot('AIGENTRY_HUB_FIXTURE', path.join('lib', 'registry.js'));
const WORK = fixtureRoot('AIGENTRY_WORK_FIXTURE', 'package.json');

const registry = require_(path.join(HUB, 'lib', 'registry.js'));
const resolve = require_(path.join(HUB, 'lib', 'resolve.js'));
const commands = require_(path.join(HUB, 'lib', 'commands.js'));
const teleptyLib = require_(path.join(HUB, 'lib', 'telepty.js'));
const contextLib = require_(path.join(HUB, 'lib', 'context.js'));
const hubManifest = resolve.readPackageJson(HUB);

// ── sandbox fixtures (TMPDIR only) ──────────────────────────────────────────

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-ch-'));
const HOME = mkdir(path.join(SANDBOX, 'home'));          // dummy HOME: no ~/.telepty, no LaunchAgents
const EMPTY_ROOT = mkdir(path.join(SANDBOX, 'empty-root'));   // meta root with no node_modules
const FULL_ROOT = mkdir(path.join(SANDBOX, 'full-root'));     // meta root with all 5 bundled packages
const PATH_BIN = mkdir(path.join(SANDBOX, 'pathbin'));        // a PATH dir holding one telepty link

function mkdir(p) { fs.mkdirSync(p, { recursive: true }); return p; }

/** Plant `<root>/node_modules/<pkg>` with real, executable node bin files. */
function installPkg(root, name, version, bins) {
  const dir = path.join(root, 'node_modules', ...name.split('/'));
  mkdir(path.join(dir, 'bin'));
  const binMap = {};
  for (const b of bins) {
    const rel = path.join('bin', `${b}.js`);
    const file = path.join(dir, rel);
    fs.writeFileSync(file, '#!/usr/bin/env node\n// inert fixture bin: never executed by these tests\n');
    fs.chmodSync(file, 0o755);
    binMap[b] = rel;
  }
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version, bin: binMap }, null, 2));
  return dir;
}

// Versions chosen to sit inside the HUB's own declared ranges (hub package.json dependencies).
const ATERM_ROOT = installPkg(FULL_ROOT, '@dmsdc-ai/aterm', '0.2.14', ['aterm']);
const TELEPTY_ROOT = installPkg(FULL_ROOT, '@dmsdc-ai/aigentry-telepty', '0.8.5', ['telepty']);
installPkg(FULL_ROOT, '@dmsdc-ai/aigentry-devkit', '0.1.14', ['aigentry-devkit']);
installPkg(FULL_ROOT, '@dmsdc-ai/aigentry-brain', '0.3.1', ['aigentry-brain']);
installPkg(FULL_ROOT, '@dmsdc-ai/aigentry-deliberation', '0.0.47', ['deliberation-doctor', 'deliberation-install']);
// aterm's launcher precondition (lib/commands.js componentCheck): the native app bundle.
mkdir(path.join(ATERM_ROOT, 'dist', 'aterm.app', 'Contents', 'MacOS'));
fs.writeFileSync(path.join(ATERM_ROOT, 'dist', 'aterm.app', 'Contents', 'MacOS', 'aterm'), '');
// one PATH copy of telepty, so `onPath` can be observed as true somewhere, in the shape npm
// gives a global install on this host: a link to the bin file on POSIX, and on Windows a
// `.cmd` shim with the package beside it. The lookup reads the shim; nothing runs it.
const ON_WINDOWS = process.platform === 'win32';
if (ON_WINDOWS) {
  installPkg(PATH_BIN, '@dmsdc-ai/aigentry-telepty', '0.8.5', ['telepty']);
  fs.writeFileSync(path.join(PATH_BIN, 'telepty.cmd'), '@rem inert fixture shim: never executed by these tests\r\n');
} else {
  fs.symlinkSync(path.join(TELEPTY_ROOT, 'bin', 'telepty.js'), path.join(PATH_BIN, 'telepty'));
}
// A PATH lookup reads this host's real files, so it needs this host's rule: the POSIX rule
// splits a Windows path at its drive colon and wants an execute bit Windows does not report.
const HOST_LOOKUP = ON_WINDOWS ? { platform: 'win32' } : {};

// ── inert runtime ───────────────────────────────────────────────────────────

function fakeChild(code, signal = null) {
  const h = {};
  const child = { on(ev, fn) { h[ev] = fn; return child; } };
  setImmediate(() => { if (h.exit) h.exit(code, signal); });
  return child;
}

/**
 * @param {object} o  platform/arch/homedir/metaRoot/nodeVersion/env overrides, plus
 *                    `http(opts, n)` (default: connection refused) and `childExit`.
 */
function makeRt(o = {}) {
  const outC = [];
  const errC = [];
  const calls = { http: [], spawn: [], spawnSync: [], sleep: 0, prompt: 0 };
  const rt = commands.createRuntime({
    env: { PATH: '', ...(o.env || {}) },
    platform: o.platform || 'darwin',
    arch: o.arch || 'arm64',
    homedir: o.homedir || HOME,
    cwd: o.cwd || HOME,
    execPath: '/dummy/bin/node',
    pid: 424242,
    ppid: 424241,
    argv: [],
    nodeVersion: o.nodeVersion || '20.11.0',
    metaRoot: o.metaRoot || EMPTY_ROOT,
    out: (s) => outC.push(s),
    err: (s) => errC.push(s),
    stdinIsTTY: false,
    stderrIsTTY: false,
    stdoutIsTTY: false,
    http: async (opts) => { calls.http.push(opts); return o.http ? o.http(opts, calls.http.length) : { kind: 'refused' }; },
    spawnSync: (...a) => { calls.spawnSync.push(a); return { status: 1, error: { code: 'ENOENT' } }; },
    spawn: (file, args, opts) => {
      calls.spawn.push({ file, args, opts });
      return fakeChild(o.childExit === undefined ? 0 : o.childExit, o.childSignal || null);
    },
    sleep: async () => { calls.sleep++; },
    now: o.now || (() => Date.now()),
    prompt: async () => { calls.prompt++; throw new Error('prompt() must not be reached by a read-only characterization test'); },
    getuid: () => 501,
    onSignal: () => {},
    offSignal: () => {}
  });
  return { rt, calls, out: () => outC.join(''), err: () => errC.join('') };
}

const HTTP = {
  refused: () => ({ kind: 'refused' }),                                        // daemon stopped
  timeout: () => ({ kind: 'timeout' }),                                        // daemon unknown
  healthy: () => ({ kind: 'ok', status: 200, body: { status: 'ok', version: '0.8.5' } })
};

async function statusJson(rtBox, argv = ['status', '--json']) {
  const code = await commands.run(argv, rtBox.rt);
  return { code, json: JSON.parse(rtBox.out()) };
}

// ════════════════════════════════════════════════════════════════════════════
// A01-CH — HUB manifest vs WORK manifest kept as two separate rows
// ════════════════════════════════════════════════════════════════════════════

test('A01-CH: HUB and WORK manifests are read as two distinct rows, never merged', () => {
  const hub = resolve.readPackageJson(HUB);
  const work = resolve.readPackageJson(WORK);
  assert.ok(hub && work, 'both manifests must be readable');

  assert.equal(hub.name, '@dmsdc-ai/aigentry');
  assert.equal(work.name, '@dmsdc-ai/aigentry');     // same package name …
  assert.equal(hub.version, '0.2.0');
  assert.equal(work.version, '0.1.2-dev.0');         // … different versions: two rows
  assert.notEqual(hub.version, work.version);

  assert.equal(hub.engines.node, '>=20.11.0');
  assert.equal(work.engines.node, '>=18');

  assert.deepEqual(Object.keys(hub.dependencies), [
    '@dmsdc-ai/aterm',
    '@dmsdc-ai/aigentry-telepty',
    '@dmsdc-ai/aigentry-devkit',
    '@dmsdc-ai/aigentry-brain',
    '@dmsdc-ai/aigentry-deliberation'
  ]);
  assert.deepEqual(Object.keys(work.dependencies), [
    '@dmsdc-ai/aigentry-telepty',
    '@dmsdc-ai/aigentry-devkit',
    '@dmsdc-ai/aigentry-brain',
    '@dmsdc-ai/aigentry-deliberation'
  ]);
  // aterm exists only in HUB; the three shared ranges differ in both major-line and floor.
  assert.equal(work.dependencies['@dmsdc-ai/aterm'], undefined);
  assert.equal(hub.dependencies['@dmsdc-ai/aigentry-telepty'], '^0.8.5');
  assert.equal(work.dependencies['@dmsdc-ai/aigentry-telepty'], '^0.6.6');
  assert.equal(hub.dependencies['@dmsdc-ai/aigentry-deliberation'],
    work.dependencies['@dmsdc-ai/aigentry-deliberation']); // ^0.0.47 on both
});

test('A01-CH: the WORK range is not satisfied by the HUB-pinned version (ranges are per-row)', () => {
  // resolve.satisfiesRange is the HUB's own ^ semantics; exercised, not re-implemented.
  assert.equal(resolve.satisfiesRange('0.8.5', '^0.8.5'), true);
  assert.equal(resolve.satisfiesRange('0.8.5', '^0.6.6'), false);
  assert.equal(resolve.satisfiesRange('0.0.47', '^0.0.47'), true);
  assert.equal(resolve.satisfiesRange('0.0.48', '^0.0.47'), false);  // ^0.0.Z is exact
  assert.equal(resolve.satisfiesRange('1.2.3-rc.1', '^1.2.3'), false); // prerelease never fits
  assert.equal(resolve.satisfiesRange('0.1.2-dev.0', '^0.1.2'), false);
  assert.equal(resolve.satisfiesRange('nope', '^1.0.0'), null);        // unparseable → null
  assert.equal(resolve.satisfiesRange('1.0.0', '>=1.0.0'), null);      // non-caret range → null
});

// ════════════════════════════════════════════════════════════════════════════
// A03-CH — status/v1 field structure as its own sample; WORK schemaVersion 1 gap
// ════════════════════════════════════════════════════════════════════════════

test('A03-CH: aigentry.status/v1 top-level, component and check field structure', async () => {
  const box = makeRt({ metaRoot: FULL_ROOT, http: HTTP.refused });
  const { code, json } = await statusJson(box);
  assert.equal(code, 0);

  assert.deepEqual(Object.keys(json),
    ['schema', 'version', 'platform', 'arch', 'port', 'components', 'checks']);
  assert.equal(json.schema, 'aigentry.status/v1');
  assert.equal(json.version, hubManifest.version);
  assert.equal(json.platform, 'darwin');
  assert.equal(json.arch, 'arm64');
  assert.equal(json.port, 3848);                     // default port, no --port / TELEPTY_PORT
  assert.equal('exitCode' in json, false);           // status/v1 carries NO exitCode

  for (const c of json.components) {
    assert.deepEqual(Object.keys(c), ['name', 'package', 'required', 'installed', 'version',
      'source', 'onPath', 'supported', 'range', 'platformNote']);
  }
  for (const ck of json.checks) {
    assert.deepEqual(Object.keys(ck), ['id', 'state', 'required', 'detail', 'remedy']);
  }
});

test('A03-CH: null, absent and empty are not collapsed into one default', async () => {
  const box = makeRt({ metaRoot: FULL_ROOT, http: HTTP.refused });
  const { json } = await statusJson(box);
  const by = Object.fromEntries(json.components.map((c) => [c.name, c]));

  // three distinct "nothing here" shapes survive the JSON projection separately
  assert.equal(by.telepty.platformNote, null);        // no note for darwin (win32-only map)
  assert.equal(by.logger.range, null);                // not a dependency of this package
  assert.equal(by.orchestrator.version, null);        // not installed → null, not '' and not '0.0.0'
  assert.equal(by.orchestrator.installed, false);
  assert.equal(by.orchestrator.source, null);
  // and a check with no remedy keeps the key with an explicit null
  const okCheck = json.checks.find((c) => c.state === 'ok');
  assert.equal(okCheck.remedy, null);
  assert.ok('remedy' in okCheck);
});

test('A03-CH: WORK schemaVersion-1 sample is NOT present in the staged fixture (evidence gap)', () => {
  // Honest record: the WORK side of A03-CH cannot be pinned from what is staged.
  // The staging carries module sources and their own tests, but no on-disk store
  // sample, so no schemaVersion-1 payload can be read back from the fixture.
  // Fixture limitation, not a behavioural failure - see compat/README.md.
  const storeSamples = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (/^(change-\d+|checkpoint-\d+)$/.test(entry.name)) storeSamples.push(full);
        else walk(full);
      } else if (entry.name === 'entry') storeSamples.push(full);
    }
  };
  walk(WORK);
  assert.deepEqual(storeSamples, [], 'no staged on-disk store sample to characterize');
});

// ════════════════════════════════════════════════════════════════════════════
// A06-CH — bundled five vs separately-installed orchestrator/logger
// ════════════════════════════════════════════════════════════════════════════

test('A06-CH: the component table, not a constant, decides bundled vs separate', () => {
  const bundled = registry.COMPONENTS.filter((c) => c.bundled).map((c) => c.name);
  const separate = registry.COMPONENTS.filter((c) => !c.bundled).map((c) => c.name);
  assert.deepEqual(bundled, ['aterm', 'telepty', 'devkit', 'brain', 'deliberation']);
  assert.deepEqual(separate, ['orchestrator', 'logger']);
  assert.equal(registry.COMPONENTS.length, bundled.length + separate.length);

  // cross-check against the manifest: bundled ⇔ declared dependency
  const deps = hubManifest.dependencies;
  for (const c of registry.COMPONENTS) {
    assert.equal(Object.prototype.hasOwnProperty.call(deps, c.pkg), c.bundled,
      `${c.name}: bundled flag must match the manifest dependency list`);
  }
  // no frozen "5" anywhere in the exported registry surface
  assert.equal(Object.values(registry).some((v) => v === 5), false);
  assert.deepEqual(registry.COMPONENTS.filter((c) => c.required).map((c) => c.name),
    ['telepty', 'devkit', 'brain', 'deliberation']);
});

test('A06-CH: the "N/M modules installed" line is derived from the table at render time', async () => {
  const m = registry.COMPONENTS.filter((c) => c.bundled).length;
  const full = makeRt({ metaRoot: FULL_ROOT, http: HTTP.refused });
  assert.equal(await commands.run(['status'], full.rt), 0);
  assert.match(full.out(), new RegExp(`\\n  ${m}/${m} modules installed\\n`));

  const empty = makeRt({ metaRoot: EMPTY_ROOT, http: HTTP.refused });
  assert.equal(await commands.run(['status'], empty.rt), 0);
  assert.match(empty.out(), new RegExp(`\\n  0/${m} modules installed\\n`));
  assert.match(empty.out(), /Run: npm i -g @dmsdc-ai\/aigentry {2}\(to reinstall missing\)/);
});

test('A06-CH: installed, onPath and supported are three independent observations', async () => {
  // bundled-only install, nothing on PATH: installed yes, onPath no, supported yes  (A06-N shape)
  const bundledOnly = makeRt({ metaRoot: FULL_ROOT, http: HTTP.refused, ...HOST_LOOKUP });
  const a = (await statusJson(bundledOnly)).json.components.find((c) => c.name === 'telepty');
  assert.deepEqual([a.installed, a.onPath, a.supported, a.source], [true, false, true, 'bundled']);

  // same install plus a PATH copy: onPath flips alone
  const onPath = makeRt({ metaRoot: FULL_ROOT, http: HTTP.refused, env: { PATH: PATH_BIN }, ...HOST_LOOKUP });
  const b = (await statusJson(onPath)).json.components.find((c) => c.name === 'telepty');
  assert.deepEqual([b.installed, b.onPath, b.supported, b.source], [true, true, true, 'path']);

  // A06-B: package present, platform unsupported — both facts shown at once
  const linux = makeRt({ metaRoot: FULL_ROOT, http: HTTP.refused, platform: 'linux', arch: 'arm64' });
  const sj = await statusJson(linux);
  const c = sj.json.components.find((x) => x.name === 'aterm');
  assert.deepEqual([c.installed, c.onPath, c.supported], [true, false, false]);
  assert.equal(c.version, '0.2.14');                 // version still reported while unsupported
  const ck = sj.json.checks.find((x) => x.id === 'component.aterm.install');
  assert.equal(ck.state, 'unsupported-os');
  assert.match(ck.detail, /aterm supports darwin-arm64; this is linux-arm64 \(v0\.2\.14 installed\)/);
});

test('A06-CH: a component with no independent CLI is distinguished from a missing CLI', async () => {
  const box = makeRt({ metaRoot: FULL_ROOT, http: HTTP.refused });
  const { json } = await statusJson(box);
  const delib = json.components.find((c) => c.name === 'deliberation');
  assert.equal(registry.getComponent('deliberation').bin, null);
  assert.equal(delib.installed, true);
  assert.equal(delib.onPath, false);                 // bin===null can never set onPath
  assert.deepEqual(registry.passthroughForms(registry.getComponent('deliberation'))
    .map((f) => f.runs), ['deliberation-doctor <args…>', 'deliberation-install <args…>']);
});

// ════════════════════════════════════════════════════════════════════════════
// PRE-IMPLEMENTATION BASELINE for the Rust opt-in status adapter
//   measured field loss of "expose `installed` alone" vs "keep installed/onPath/supported"
// ════════════════════════════════════════════════════════════════════════════

test('BASELINE: HUB status fields lost if the adapter exposes `installed` alone', async () => {
  const scenarios = [
    ['darwin-arm64/bundled-only', { metaRoot: FULL_ROOT, http: HTTP.refused }],
    [`${HOST_LOOKUP.platform || 'darwin'}-arm64/telepty-on-PATH`,
      { metaRoot: FULL_ROOT, http: HTTP.refused, env: { PATH: PATH_BIN }, ...HOST_LOOKUP }],
    ['linux-x64/bundled-only', { metaRoot: FULL_ROOT, http: HTTP.refused, platform: 'linux', arch: 'x64' }]
  ];
  const PRESERVED = ['installed', 'onPath', 'supported'];
  const triples = new Set();
  const installedOnly = new Set();
  let observations = 0;

  for (const [, opts] of scenarios) {
    const { json } = await statusJson(makeRt(opts));
    for (const c of json.components) {
      observations++;
      triples.add(PRESERVED.map((k) => (c[k] ? 1 : 0)).join(''));
      installedOnly.add(c.installed ? 1 : 0);
    }
  }

  const denominator = observations * PRESERVED.length;   // field values if all three are kept
  const exposed = observations;                          // field values if only `installed` is kept
  const lost = denominator - exposed;

  assert.equal(observations, 21);          // 7 components × 3 scenarios
  assert.equal(denominator, 63);
  assert.equal(exposed, 21);
  assert.equal(lost, 42);                  // 42/63 = 66.67 % of observed field values lost
  assert.equal(triples.size, 4);           // 111, 101, 001, 100  (installed,onPath,supported)
  assert.deepEqual([...triples].sort(), ['001', '100', '101', '111']);
  assert.equal(installedOnly.size, 2);     // collapses 4 distinguishable states into 2
  console.log(`BASELINE lost=${lost}/${denominator} (${(100 * lost / denominator).toFixed(2)}%) `
    + `states ${triples.size}->${installedOnly.size} over ${observations} observations`);
});

// ════════════════════════════════════════════════════════════════════════════
// A08-CH — one "not installed" configuration, exit code per command
// ════════════════════════════════════════════════════════════════════════════

test('A08-CH: exit codes of the same not-installed configuration, per command', async () => {
  const base = { metaRoot: EMPTY_ROOT, http: HTTP.refused };
  const observed = {};
  const runOne = async (key, argv, opts = {}) => {
    const box = makeRt({ ...base, ...opts });
    observed[key] = await commands.run(argv, box.rt);
    assert.equal(box.calls.spawn.length, 0, `${key} must create no process`);
    return box;
  };

  await runOne('(no argv) → status', []);
  await runOne('status --json', ['status', '--json']);
  await runOne('s', ['s']);
  const doc = await runOne('doctor', ['doctor']);
  const pass = await runOne('telepty --help', ['telepty', '--help']);
  const summary = await runOne('deliberation (no args)', ['deliberation']);
  await runOne('deliberation doctor', ['deliberation', 'doctor']);
  const nosub = await runOne('deliberation bogus', ['deliberation', 'bogus']);
  const unknown = await runOne('bogusverb', ['bogusverb']);
  const notopic = await runOne('help bogus', ['help', 'bogus']);
  const unsupported = await runOne('aterm --version on linux', ['aterm', '--version'],
    { platform: 'linux', arch: 'x64' });

  assert.deepEqual(observed, {
    '(no argv) → status': 0,            // EXIT.OK            status is always 0
    'status --json': 0,
    s: 0,
    doctor: 1,                          // EXIT.FAILED        required components missing
    'telepty --help': 3,                // EXIT.NOT_INSTALLED
    'deliberation (no args)': 0,        // EXIT.OK            prints a summary, runs nothing
    'deliberation doctor': 3,           // EXIT.NOT_INSTALLED
    'deliberation bogus': 2,            // EXIT.USAGE         no independent CLI ≠ missing CLI
    bogusverb: 1,                       // EXIT.FAILED        unknown command (not 2)
    'help bogus': 2,                    // EXIT.USAGE
    'aterm --version on linux': 6       // EXIT.UNSUPPORTED_OS
  });

  assert.match(pass.err(), /^NOT_INSTALLED: telepty \(@dmsdc-ai\/aigentry-telepty\) was not found on PATH or in the bundled packages\n {2}Install: npm i -g @dmsdc-ai\/aigentry\n$/);
  assert.match(nosub.err(), /^aigentry deliberation: use one of: doctor, install\n$/);
  assert.match(unknown.err(), /^ {2}Unknown command: bogusverb\n {2}Run: aigentry help\n$/);
  assert.match(notopic.err(), /^aigentry help: no topic 'bogus'\n {2}Run: aigentry help\n$/);
  assert.match(unsupported.err(), /^aterm supports darwin-arm64 only; this is linux-x64\.\n$/);
  // `deliberation` alone prints its sub-bin forms (it has no own `bin`, but it does have `sub`),
  // its state, and an explicit statement that nothing ran.
  assert.match(summary.out(), /aigentry deliberation doctor <args…> {2}→ deliberation-doctor <args…>/);
  assert.match(summary.out(), /aigentry deliberation install <args…> {2}→ deliberation-install <args…>/);
  assert.match(summary.out(), /state: not installed\n {2}Nothing was run/);
  assert.equal(summary.out().includes('no passthrough command'), false); // reserved for bin+sub both empty
  assert.match(doc.out(), /FAILED \(exit 1\)/);
});

test('A08-CH: the same not-installed case yields one distinct reason per surface', async () => {
  const box = makeRt({ metaRoot: EMPTY_ROOT, http: HTTP.refused });
  const { json } = await statusJson(box);
  const byId = Object.fromEntries(json.checks.map((c) => [c.id, c]));
  assert.equal(byId['component.telepty.install'].state, 'missing');          // required
  assert.equal(byId['component.telepty.install'].remedy, 'Run: npm i -g @dmsdc-ai/aigentry');
  assert.equal(byId['component.telepty.version'].state, 'skipped');
  assert.equal(byId['component.telepty.version'].detail, 'not installed');
  assert.equal(byId['component.logger.install'].state, 'unavailable');       // optional
  assert.equal(byId['component.logger.install'].required, false);
  assert.equal(byId['orchestrator.workspace'].state, 'unavailable');
  assert.equal(byId['meta.path'].state, 'unavailable');
  assert.equal(byId['meta.path'].detail, "no 'aigentry' on PATH (running from a path or npx)");
});

test('A08-CH: EXIT.REFUSED (4) — restart telepty from an agent context, nothing spawned', async () => {
  const box = makeRt({ metaRoot: FULL_ROOT, http: HTTP.healthy, env: { PATH: '', AIGENTRY_WORKER_SESSION: '1' } });
  const code = await commands.run(['restart', 'telepty'], box.rt);
  assert.equal(code, registry.EXIT.REFUSED);
  assert.equal(code, 4);
  assert.match(box.err(), /Refusing 'restart telepty' from an agent context \(AIGENTRY_WORKER_SESSION is set\)/);
  assert.equal(box.calls.spawn.length, 0);           // no daemon touched
  assert.equal(box.calls.http.length, 0);            // refused before any probe
  assert.deepEqual(box.calls.spawnSync.map((a) => a[0]), ['/bin/ps', '/usr/bin/ps']); // doubles only
});

test('A08-CH: the exit-code table is the registry\'s, and 0-7 are fully enumerated there', () => {
  assert.deepEqual(registry.EXIT, {
    OK: 0, FAILED: 1, USAGE: 2, NOT_INSTALLED: 3, REFUSED: 4, OWNER_ACTION: 5, UNSUPPORTED_OS: 6, INCONCLUSIVE: 7
  });
  assert.equal(Object.isFrozen(registry.EXIT), true);
});

// ════════════════════════════════════════════════════════════════════════════
// B02-CH — router: start default target, restart with no target, `--` passthrough
// ════════════════════════════════════════════════════════════════════════════

test('B02-CH: `start` with no component resolves to the single default service', async () => {
  assert.equal(registry.DEFAULT_SERVICE, 'telepty');
  assert.deepEqual(registry.lifecycleComponents('start'), ['telepty', 'orchestrator']);
  assert.deepEqual(registry.lifecycleComponents('restart'), ['telepty', 'orchestrator']);
  assert.equal(commands.parseArgs(['start']).component, null);   // the default is applied later

  // observed through the real route, with the daemon double already "running": no process created
  const box = makeRt({ metaRoot: FULL_ROOT, http: HTTP.healthy });
  const code = await commands.run(['start'], box.rt);
  assert.equal(code, 0);
  assert.equal(box.out(), 'telepty daemon already running (v0.8.5) on 127.0.0.1:3848\n');
  assert.equal(box.calls.spawn.length, 0);
  assert.deepEqual(box.calls.http.map((h) => h.path), ['/api/health']);
});

test('B02-CH: `restart` with no target is usage error 2 and changes nothing', async () => {
  const box = makeRt({ metaRoot: FULL_ROOT, http: HTTP.healthy });
  assert.equal(await commands.run(['restart'], box.rt), 2);
  assert.equal(box.err(), 'aigentry restart: name a component (telepty|orchestrator); there is no --all\n');
  assert.equal(box.calls.http.length, 0);
  assert.equal(box.calls.spawn.length, 0);
  assert.equal(box.calls.spawnSync.length, 0);
});

test('B02-CH: flag scoping and unknown routes are refused before any service work', async () => {
  const cases = [
    [['restart', 'telepty', '--workspace', '/tmp/x'], 2, /--workspace applies to orchestrator only/],
    [['start', 'telepty', '--workspace', '/tmp/x'], 2, /--workspace applies to orchestrator only/],
    [['restart', 'orchestrator', '--yes'], 2, /--yes applies to telepty only/],
    [['start', 'logger'], 2, /'logger' has no start \(supported: telepty, orchestrator\)/],
    [['start', 'telepty', '--port', '0'], 2, /invalid --port '0' \(expected 1-65535\)/],
    [['status', '--bogus'], 2, /unknown option --bogus/],
    [['status', 'extra'], 2, /unexpected argument extra/],
    [['doctor', '--json=1'], 2, /--json takes no value/],
    [['doctor', '--timeout'], 2, /--timeout needs a value/]
  ];
  for (const [argv, want, re] of cases) {
    const box = makeRt({ metaRoot: FULL_ROOT, http: HTTP.healthy });
    assert.equal(await commands.run(argv, box.rt), want, argv.join(' '));
    assert.match(box.err(), re, argv.join(' '));
    assert.equal(box.calls.http.length, 0, `${argv.join(' ')} must not probe`);
    assert.equal(box.calls.spawn.length, 0, `${argv.join(' ')} must not spawn`);
  }
  // an unknown module is NOT folded into `start`
  const box = makeRt({ metaRoot: FULL_ROOT, http: HTTP.healthy });
  assert.equal(await commands.run(['bogusmod', '--port', '1'], box.rt), 1);
  assert.match(box.err(), /Unknown command: bogusmod/);
});

test('B02-CH: passthrough delivers argv after `--` unchanged and returns the child exit code', async () => {
  const box = makeRt({ metaRoot: FULL_ROOT, http: HTTP.refused, childExit: 42 });
  const code = await commands.run(['telepty', 'daemon', 'status', '--', '--json', 'a b'], box.rt);
  assert.equal(code, 42);                              // child status passed through verbatim
  assert.equal(box.calls.spawn.length, 1);
  const s = box.calls.spawn[0];
  assert.equal(s.file, '/dummy/bin/node');             // rt.execPath <binFile> …, never a shell
  assert.deepEqual(s.args, [
    path.join(TELEPTY_ROOT, 'bin', 'telepty.js'), 'daemon', 'status', '--', '--json', 'a b'
  ]);
  assert.equal(s.opts.shell, false);
  assert.equal(s.opts.stdio, 'inherit');
  assert.equal(s.opts.env, box.rt.env);
  assert.equal(box.calls.http.length, 0);              // passthrough probes nothing
});

test('B02-CH: a sub-bin route strips only the sub word; a signalled child becomes 128+signo', async () => {
  const sub = makeRt({ metaRoot: FULL_ROOT, http: HTTP.refused, childExit: 0 });
  assert.equal(await commands.run(['deliberation', 'install', '--dry-run'], sub.rt), 0);
  assert.deepEqual(sub.calls.spawn[0].args, [
    path.join(FULL_ROOT, 'node_modules', '@dmsdc-ai', 'aigentry-deliberation', 'bin', 'deliberation-install.js'),
    '--dry-run'
  ]);

  const sig = makeRt({ metaRoot: FULL_ROOT, http: HTTP.refused, childExit: null, childSignal: 'SIGINT' });
  assert.equal(await commands.run(['telepty', 'x'], sig.rt), 128 + os.constants.signals.SIGINT);
});

test('B02-CH: help and version keep their aliases, channels and content', async () => {
  for (const argv of [['help'], ['-h'], ['--help']]) {
    const box = makeRt({ metaRoot: FULL_ROOT, http: HTTP.refused });
    assert.equal(await commands.run(argv, box.rt), 0, argv[0]);
    assert.equal(box.err(), '', 'help never writes to stderr');
    assert.equal(box.out(), registry.helpText());
    assert.equal(box.calls.spawn.length, 0);
    assert.equal(box.calls.http.length, 0);            // no installer, no GUI, no probe
  }
  for (const argv of [['version'], ['-v'], ['--version']]) {
    const box = makeRt({ metaRoot: FULL_ROOT, http: HTTP.refused });
    assert.equal(await commands.run(argv, box.rt), 0, argv[0]);
    assert.equal(box.out(), `${hubManifest.version}\n`);
    assert.equal(box.err(), '');
  }
  // `-h`/`-v` route through findVerb, not through the leading-dash → status fallback
  assert.equal(commands.parseArgs(['-h']).verb, 'help');
  assert.equal(commands.parseArgs(['-v']).verb, 'version');
  assert.equal(commands.parseArgs(['--json']).verb, 'status');   // leading dash → status
  assert.equal(registry.helpText().includes('Not available in this version: stop, repair, --all.'), true);
  assert.equal(registry.topicHelp('nope'), null);
});

test('B02-CH: `aigentry <component>` with no args reports state and runs nothing', async () => {
  const box = makeRt({ metaRoot: FULL_ROOT, http: HTTP.refused });
  assert.equal(await commands.run(['telepty'], box.rt), 0);
  assert.match(box.out(), /telepty — Session transport \+ IPC daemon/);
  assert.match(box.out(), /state: installed v0\.8\.5 \(bundled\)/);
  assert.match(box.out(), /Nothing was run: pass arguments to call the component\./);
  assert.equal(box.calls.spawn.length, 0);
});

// ════════════════════════════════════════════════════════════════════════════
// B03-CH — status vs doctor: two schemas, exitCode presence, timeout, precedence
// ════════════════════════════════════════════════════════════════════════════

test('B03-CH: the same configuration yields two different schemas; only doctor carries exitCode', async () => {
  const opts = { metaRoot: FULL_ROOT, http: HTTP.refused };
  const s = await statusJson(makeRt(opts), ['status', '--json']);
  const d = await statusJson(makeRt(opts), ['doctor', '--json']);

  assert.equal(s.json.schema, 'aigentry.status/v1');
  assert.equal(d.json.schema, 'aigentry.doctor/v1');
  assert.deepEqual(Object.keys(s.json), ['schema', 'version', 'platform', 'arch', 'port', 'components', 'checks']);
  assert.deepEqual(Object.keys(d.json), ['schema', 'version', 'platform', 'arch', 'port', 'exitCode', 'checks']);
  assert.equal('exitCode' in s.json, false);
  assert.equal('components' in d.json, false);        // doctor/v1 has no components array
  assert.equal(d.json.exitCode, d.code);              // the JSON field equals the process exit code
  assert.equal(s.code, 0);
});

test('B03-CH: check ids and order are identical for status and doctor at the same observation', async () => {
  const opts = { metaRoot: FULL_ROOT, http: HTTP.refused };
  const s = await statusJson(makeRt(opts), ['status', '--json']);
  const d = await statusJson(makeRt(opts), ['doctor', '--json']);
  const ids = [
    'node.engine', 'meta.path',
    'component.aterm.install', 'component.aterm.version',
    'component.telepty.install', 'component.telepty.version',
    'component.devkit.install', 'component.devkit.version',
    'component.brain.install', 'component.brain.version',
    'component.deliberation.install', 'component.deliberation.version',
    'component.orchestrator.install', 'component.logger.install',
    'telepty.daemon', 'telepty.auth', 'telepty.daemon.version',
    'telepty.supervisor', 'telepty.client-restart',
    'orchestrator.workspace', 'orchestrator.session', 'lifecycle.agent-context'
  ];
  assert.deepEqual(s.json.checks.map((c) => c.id), ids);
  assert.deepEqual(d.json.checks.map((c) => c.id), ids);
  assert.equal(ids.length, 22);
  // the ONLY difference is the authenticated probes doctor is allowed to make
  const sAuth = s.json.checks.find((c) => c.id === 'telepty.auth');
  const dAuth = d.json.checks.find((c) => c.id === 'telepty.auth');
  assert.equal(sAuth.state, 'skipped');
  assert.equal(dAuth.state, 'skipped');               // daemon stopped here, so both skip
  assert.deepEqual(s.json.checks.filter((c) => c.required).map((c) => c.id), [
    'node.engine',
    'component.telepty.install', 'component.telepty.version',
    'component.devkit.install', 'component.devkit.version',
    'component.brain.install', 'component.brain.version',
    'component.deliberation.install', 'component.deliberation.version',
    'telepty.daemon', 'telepty.auth'
  ]);
});

test('B03-CH: status sends no token; doctor is the one that may', async () => {
  const stopped = makeRt({ metaRoot: FULL_ROOT, http: HTTP.refused });
  await commands.run(['status', '--json'], stopped.rt);
  const sAuth = JSON.parse(stopped.out()).checks.find((c) => c.id === 'telepty.auth');
  assert.equal(sAuth.detail, 'daemon not confirmed running');

  const running = makeRt({ metaRoot: FULL_ROOT, http: HTTP.healthy });
  await commands.run(['status', '--json'], running.rt);
  const sAuth2 = JSON.parse(running.out()).checks.find((c) => c.id === 'telepty.auth');
  assert.equal(sAuth2.state, 'skipped');
  assert.equal(sAuth2.detail, 'not measured: status sends no token');
  assert.equal(sAuth2.remedy, 'Run: aigentry doctor');
  assert.deepEqual(running.calls.http.map((h) => h.path), ['/api/health']);
  assert.equal(running.calls.http.every((h) => h.token === undefined), true);

  // doctor, same configuration, dummy HOME with no ~/.telepty/config.json
  const doc = makeRt({ metaRoot: FULL_ROOT, http: HTTP.healthy });
  const code = await commands.run(['doctor', '--json'], doc.rt);
  const dAuth = JSON.parse(doc.out()).checks.find((c) => c.id === 'telepty.auth');
  assert.equal(dAuth.state, 'broken');
  assert.equal(dAuth.detail, 'the daemon is running but no telepty token is available (no-config)');
  assert.equal(code, 1);                               // required broken → 1
  assert.deepEqual(doc.calls.http.map((h) => h.path), ['/api/health']); // no token ⇒ /api/meta not called
});

test('B03-CH: --timeout boundaries 1 and 60000 parse; 0 and 60001 exit 2 without checking', async () => {
  for (const t of ['1', '60000', '1000']) {
    const box = makeRt({ metaRoot: FULL_ROOT, http: HTTP.refused });
    const code = await commands.run(['doctor', '--timeout', t, '--json'], box.rt);
    assert.notEqual(code, 2, `--timeout ${t} must parse`);
    assert.equal(JSON.parse(box.out()).schema, 'aigentry.doctor/v1');
  }
  for (const t of ['0', '60001', '-1', '1.5', '', 'abc', ' 1']) {
    const box = makeRt({ metaRoot: FULL_ROOT, http: HTTP.refused });
    const code = await commands.run(['doctor', '--timeout', t, '--json'], box.rt);
    assert.equal(code, 2, `--timeout '${t}' must be a usage error`);
    assert.equal(box.out(), '', 'no document is produced');
    assert.equal(box.calls.http.length, 0, 'nothing is checked');
    assert.equal(box.calls.spawn.length, 0);
    // '' is rejected earlier (by the parser) with a different message than the range check
    assert.match(box.err(), t === '' ? /--timeout needs a value/ : /--timeout must be 1-60000 \(ms\)/);
  }
  // status has no --timeout at all
  const s = makeRt({ metaRoot: FULL_ROOT, http: HTTP.refused });
  assert.equal(await commands.run(['status', '--timeout', '100'], s.rt), 2);
  assert.match(s.err(), /aigentry status: unknown option --timeout/);
});

test('B03-CH: an exhausted budget leaves unknown, not stopped (exit 7)', async () => {
  // Deterministic clock: `gather` fixes budgetEnd = now()+budget, then each probe gets
  // min(1500, budgetEnd-now()). A clock that jumps past the deadline forces the exhausted path
  // without any sleeping. (With the wall clock, `--timeout 1` is a race — see the test below.)
  let t = 1_000_000;
  const box = makeRt({ metaRoot: FULL_ROOT, http: HTTP.refused, now: () => { t += 5000; return t; } });
  const code = await commands.run(['doctor', '--timeout', '1000', '--json'], box.rt);
  const json = JSON.parse(box.out());
  const daemon = json.checks.find((c) => c.id === 'telepty.daemon');
  assert.equal(daemon.state, 'unknown');
  assert.equal(daemon.detail, '127.0.0.1:3848: the time budget (--timeout) was used up before this probe');
  assert.equal(daemon.remedy, 'Retry with a larger --timeout; do not assume it is down');
  assert.equal(code, 7);
  assert.equal(json.exitCode, 7);
  assert.equal(box.calls.http.length, 0);              // the budget was gone before the probe
});

test('B03-CH: `--timeout 1` is accepted, and whether its one probe runs is clock-dependent', async () => {
  // Characterized, not asserted away: at the first probe the elapsed wall time may be 0 ms
  // (probeMs() === 1, probe runs → 'stopped', exit 0) or ≥1 ms (exhausted → 'unknown', exit 7).
  // Both are current behaviour; the only invariant is that it is never a usage error.
  const seen = new Set();
  for (let i = 0; i < 25; i++) {
    const box = makeRt({ metaRoot: FULL_ROOT, http: HTTP.refused });
    const code = await commands.run(['doctor', '--timeout', '1', '--json'], box.rt);
    assert.notEqual(code, 2);
    const state = JSON.parse(box.out()).checks.find((c) => c.id === 'telepty.daemon').state;
    assert.ok(['stopped', 'unknown'].includes(state), `unexpected state ${state}`);
    assert.equal(code, state === 'stopped' ? 0 : 7);
    seen.add(`${state}/${code}`);
  }
  assert.ok(seen.size >= 1);
  console.log(`--timeout 1 observed outcomes: ${[...seen].sort().join(', ')}`);
});

test('B03-CH: doctor exit precedence — failed(1) over inconclusive(7) over ok(0)', async () => {
  // all required ok, daemon refused (= stopped, not a failure state) → 0
  const ok = makeRt({ metaRoot: FULL_ROOT, http: HTTP.refused });
  assert.equal(await commands.run(['doctor', '--json'], ok.rt), 0);
  const okJson = JSON.parse(ok.out());
  assert.equal(okJson.checks.find((c) => c.id === 'telepty.daemon').state, 'stopped');
  assert.equal(okJson.exitCode, 0);

  // required unknown only → 7
  const unknown = makeRt({ metaRoot: FULL_ROOT, http: HTTP.timeout });
  assert.equal(await commands.run(['doctor', '--json'], unknown.rt), 7);
  const uJson = JSON.parse(unknown.out());
  assert.equal(uJson.checks.find((c) => c.id === 'telepty.daemon').state, 'unknown');
  assert.equal(uJson.checks.find((c) => c.id === 'telepty.daemon').detail,
    '127.0.0.1:3848: no answer before the timeout');
  assert.equal(uJson.checks.some((c) => c.required && ['missing', 'broken'].includes(c.state)), false);

  // required missing AND required unknown together → 1 wins  (B03-N)
  const failed = makeRt({ metaRoot: EMPTY_ROOT, http: HTTP.timeout });
  assert.equal(await commands.run(['doctor', '--json'], failed.rt), 1);
  const fJson = JSON.parse(failed.out());
  assert.equal(fJson.checks.some((c) => c.required && c.state === 'missing'), true);
  assert.equal(fJson.checks.some((c) => c.required && c.state === 'unknown'), true);

  // the same configuration read by status is still 0  (B03-N second half)
  const st = makeRt({ metaRoot: EMPTY_ROOT, http: HTTP.timeout });
  assert.equal(await commands.run(['status', '--json'], st.rt), 0);

  // an optional unsupported component alone is never a required failure  (B03-X)
  const linux = makeRt({ metaRoot: FULL_ROOT, http: HTTP.refused, platform: 'linux', arch: 'x64' });
  assert.equal(await commands.run(['doctor', '--json'], linux.rt), 0);
  assert.equal(JSON.parse(linux.out()).checks
    .find((c) => c.id === 'component.aterm.install').state, 'unsupported-os');

  // doctorExitCode is the exported decision function; same precedence on synthetic input
  assert.equal(commands.doctorExitCode([{ required: true, state: 'missing' }, { required: true, state: 'unknown' }]), 1);
  assert.equal(commands.doctorExitCode([{ required: true, state: 'unknown' }, { required: false, state: 'broken' }]), 7);
  assert.equal(commands.doctorExitCode([{ required: true, state: 'stopped' }, { required: true, state: 'skipped' }]), 0);
});

test('B03-CH: port precedence --port > TELEPTY_PORT > 3848, and an invalid value is never a guess', async () => {
  assert.deepEqual(teleptyLib.resolvePort(null, {}), { ok: true, port: 3848, source: 'default' });
  assert.deepEqual(teleptyLib.resolvePort(null, { TELEPTY_PORT: '9999' }), { ok: true, port: 9999, source: 'TELEPTY_PORT' });
  assert.deepEqual(teleptyLib.resolvePort('1234', { TELEPTY_PORT: '9999' }), { ok: true, port: 1234, source: '--port' });
  assert.equal(teleptyLib.resolvePort('65536', {}).ok, false);
  assert.equal(teleptyLib.resolvePort(null, { TELEPTY_PORT: 'x' }).error, 'invalid TELEPTY_PORT (expected 1-65535)');

  const env = makeRt({ metaRoot: FULL_ROOT, http: HTTP.refused, env: { PATH: '', TELEPTY_PORT: '9999' } });
  assert.equal((await statusJson(env)).json.port, 9999);
  const flag = makeRt({ metaRoot: FULL_ROOT, http: HTTP.refused, env: { PATH: '', TELEPTY_PORT: '9999' } });
  assert.equal((await statusJson(flag, ['status', '--json', '--port', '1234'])).json.port, 1234);
  assert.deepEqual(flag.calls.http.map((h) => h.port), [1234]);

  // status never fails on a bad TELEPTY_PORT: it reports port null and keeps exit 0
  const bad = makeRt({ metaRoot: FULL_ROOT, http: HTTP.refused, env: { PATH: '', TELEPTY_PORT: 'x' } });
  const r = await statusJson(bad);
  assert.equal(r.code, 0);
  assert.equal(r.json.port, null);
  assert.equal(r.json.checks.find((c) => c.id === 'telepty.daemon').state, 'unknown');
  assert.equal(bad.calls.http.length, 0);
  assert.equal(r.json.checks.some((c) => c.id === 'telepty.daemon.version'), false); // omitted entirely
});

test('B03-CH: the human table and the JSON come from one observation', async () => {
  const opts = { metaRoot: FULL_ROOT, http: HTTP.refused, platform: 'win32', arch: 'x64' };
  const j = await statusJson(makeRt(opts));
  const t = makeRt(opts);
  await commands.run(['status'], t.rt);
  const text = t.out();
  for (const c of j.json.components) {
    assert.match(text, new RegExp(`\\s${c.name}\\s`), `${c.name} must appear in the table`);
    if (c.platformNote) assert.ok(text.includes(`(win32: ${c.platformNote})`), `${c.name} note`);
  }
  // win32 platform notes are per-component values, not one blanket label
  assert.deepEqual(j.json.components.map((c) => [c.name, c.platformNote]), [
    ['aterm', null], ['telepty', 'beta'], ['devkit', 'unmeasured'],
    ['brain', 'known-defect'], ['deliberation', 'unmeasured'],
    ['orchestrator', null], ['logger', null]
  ]);
  // Characterized collision (B03 "화면의 x를 곧바로 미설치로 설명하지 않는다"): the row icon '–'
  // is shared by unsupported-os, optional-not-installed and skipped. The CLI column '✗' is shown
  // for aterm even though the component is INSTALLED and merely unsupported here — the '✗' in the
  // CLI column means "not on PATH", never "not installed".
  assert.match(text, /^ {2}– aterm {12}v0\.2\.14 {5}✗ {2}\(unsupported on this OS\)$/m);
  assert.match(text, /^ {2}– orchestrator {5}– optional {2}✗$/m);
  assert.match(text, /^ {2}✓ deliberation {5}v0\.0\.47 {5}—/m);   // no own bin → '—', not '✗'
  assert.match(text, /^ {2}– orchestrator {5}skipped: unsupported OS$/m);
  assert.equal(j.json.components.find((c) => c.name === 'aterm').installed, true);
});

// ════════════════════════════════════════════════════════════════════════════
// Boundary guards for this suite itself
// ════════════════════════════════════════════════════════════════════════════

test('guard: node.engine floor is 20.11.0 and is read from the injected runtime', async () => {
  const old = makeRt({ metaRoot: FULL_ROOT, http: HTTP.refused, nodeVersion: '20.10.9' });
  const j = (await statusJson(old)).json.checks.find((c) => c.id === 'node.engine');
  assert.equal(j.state, 'broken');
  assert.equal(j.detail, 'node 20.10.9 is older than 20.11.0');
  const nw = makeRt({ metaRoot: FULL_ROOT, http: HTTP.refused, nodeVersion: '20.11.0' });
  assert.equal((await statusJson(nw)).json.checks.find((c) => c.id === 'node.engine').state, 'ok');
  assert.equal(hubManifest.engines.node, '>=20.11.0');
});

test('guard: exported symbol inventory of the staged HUB modules', () => {
  assert.deepEqual(Object.keys(registry).sort(), [
    'COMPONENTS', 'DEFAULT_SERVICE', 'EXIT', 'VERBS', 'describePlatforms', 'findVerb',
    'getComponent', 'helpText', 'lifecycleComponents', 'passthroughForms', 'platformNote',
    'platformSupported', 'topicHelp'
  ]);
  assert.deepEqual(Object.keys(commands).sort(), [
    'collectChecks', 'createRuntime', 'doctor', 'doctorExitCode', 'gather', 'parseArgs',
    'passthrough', 'run', 'status'
  ]);
  assert.deepEqual(Object.keys(resolve).sort(), [
    'META_PACKAGE', 'binMap', 'findInstalledPackage', 'findOnPath', 'inspectComponent',
    'inspectSelfOnPath', 'isNodeScript', 'packageOfPathHit', 'readPackageJson', 'readSmallFile',
    'resolveBin', 'satisfiesRange'
  ]);
  assert.deepEqual(Object.keys(contextLib).sort(), [
    'ancestorsOf', 'detectAgentContext', 'isTeleptyAllowArgv', 'parsePs', 'processSnapshot'
  ]);
  assert.deepEqual(registry.VERBS.map((v) => v.name),
    ['status', 'doctor', 'start', 'restart', 'version', 'help']);
  assert.deepEqual(registry.VERBS.flatMap((v) => v.aliases), ['s', '-v', '--version', '-h', '--help']);
});

test('guard: the suite itself touched no network and no real HOME', () => {
  // ~/.telepty is never created by a read-only command run against the dummy HOME
  assert.equal(fs.existsSync(path.join(HOME, '.telepty')), false);
  assert.deepEqual(fs.readdirSync(HOME), []);
  assert.deepEqual(fs.readdirSync(EMPTY_ROOT), []);    // read-only commands create no directory
});
