// Tests for the read-only compatibility contract.
// Node >= 18 builtins only (node:test, node:assert, node:fs, node:os, node:path).
// Every dependency used here is synthetic: package.json files written under a fresh temp
// directory. No real component is installed, resolved from the global prefix or executed,
// no network is used and no lifecycle verb is called.
//
// Run:  node --test tests/

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const compat = require(path.join(here, '..', 'shared', 'contracts', 'compat.cjs'));
const MANIFEST_FILE = path.join(here, '..', 'shared', 'contracts', 'components.json');

const TELEPTY = '@dmsdc-ai/aigentry-telepty';

/** A minimal manifest in the shape of components.json, for isolated gate tests. */
function manifestOf(components, policy) {
  return {
    schema: compat.MANIFEST_SCHEMA,
    manifestVersion: 'test',
    package: { name: '@dmsdc-ai/aigentry', version: '0.1.1', engines: { node: '>=18' } },
    policy: policy || { blockOn: ['missing', 'incompatible'] },
    components
  };
}

const teleptyComponent = {
  name: 'telepty', pkg: TELEPTY, bin: 'telepty', kind: 'bundled', required: true,
  declared: '^0.6.6', gate: { accepts: '^0.6.6', blocking: true },
  independent: { label: 'independent telepty', accepts: '^0.6.6', blocking: true }
};

function copy(version, root = '/synthetic/root') {
  return { version, root, source: 'bundled' };
}

function evaluateWith(components, observed, nodeVersion = '18.0.0') {
  return compat.evaluate({ manifest: manifestOf(components), observed, nodeVersion, platform: 'linux', arch: 'x64' });
}

// ── range subset ────────────────────────────────────────────────────────────

test('caret on a zero-major range accepts only the declared minor line', () => {
  for (const v of ['0.6.6', '0.6.7', '0.6.99']) assert.equal(compat.satisfies(v, '^0.6.6'), true, v);
  for (const v of ['0.6.5', '0.7.0', '0.8.5', '0.9.1', '0.11.4', '1.0.0']) {
    assert.equal(compat.satisfies(v, '^0.6.6'), false, v);
  }
});

test('caret on a non-zero major and tilde behave as npm defines them', () => {
  assert.equal(compat.satisfies('1.9.0', '^1.2.3'), true);
  assert.equal(compat.satisfies('2.0.0', '^1.2.3'), false);
  assert.equal(compat.satisfies('0.0.47', '^0.0.47'), true);
  assert.equal(compat.satisfies('0.0.48', '^0.0.47'), false);
  assert.equal(compat.satisfies('1.2.9', '~1.2.3'), true);
  assert.equal(compat.satisfies('1.3.0', '~1.2.3'), false);
});

test('comparators, alternation and wildcards', () => {
  assert.equal(compat.satisfies('20.11.0', '>=18'), null, 'a partial version is not inferred');
  assert.equal(compat.satisfies('20.11.0', '>=18.0.0'), true);
  assert.equal(compat.satisfies('16.20.2', '>=18.0.0'), false);
  assert.equal(compat.satisfies('0.9.1', '^0.6.6 || ^0.9.0'), true);
  assert.equal(compat.satisfies('0.8.5', '^0.6.6 || ^0.9.0'), false);
  assert.equal(compat.satisfies('0.6.6', '>=0.6.6 <0.7.0'), true);
  assert.equal(compat.satisfies('0.7.0', '>=0.6.6 <0.7.0'), false);
  assert.equal(compat.satisfies('99.0.0', '*'), true);
});

test('undecidable input is null, never a pass and never a fail', () => {
  assert.equal(compat.satisfies('not-a-version', '^0.6.6'), null);
  assert.equal(compat.satisfies('', '^0.6.6'), null);
  assert.equal(compat.satisfies(null, '^0.6.6'), null);
  assert.equal(compat.satisfies('0.6.7-beta.1', '^0.6.6'), null, 'a prerelease is not silently accepted');
  assert.equal(compat.satisfies('0.6.6', 'file:../telepty'), null, 'unsupported range syntax is undecidable');
  assert.equal(compat.parseVersion('0.11.4').minor, 11);
});

// ── the shipped manifest ────────────────────────────────────────────────────

// Frozen 0.1.1 gate inputs, independent of the candidate manifest.
const legacy = manifestOf([
  {"name": "aterm", "pkg": "@dmsdc-ai/aterm", "bin": "aterm", "kind": "bundled", "required": true, "declared": "^0.2.14", "gate": {"accepts": "^0.2.14", "blocking": true}, "platforms": ["darwin-arm64"]},
  {"name": "telepty", "pkg": "@dmsdc-ai/aigentry-telepty", "bin": "telepty", "kind": "bundled", "required": true, "declared": "^0.6.6", "gate": {"accepts": "^0.6.6", "blocking": true}, "independent": {"label": "independent telepty (separately installed copy, e.g. on PATH or a sibling workspace)", "accepts": "^0.6.6", "blocking": true}},
  {"name": "devkit", "pkg": "@dmsdc-ai/aigentry-devkit", "bin": "aigentry-devkit", "kind": "bundled", "required": true, "declared": "^0.0.22", "gate": {"accepts": "^0.0.22", "blocking": true}},
  {"name": "brain", "pkg": "@dmsdc-ai/aigentry-brain", "bin": null, "kind": "bundled", "required": true, "declared": "^0.2.8", "gate": {"accepts": "^0.2.8", "blocking": true}},
  {"name": "deliberation", "pkg": "@dmsdc-ai/aigentry-deliberation", "bin": null, "kind": "bundled", "required": true, "declared": "^0.0.47", "gate": {"accepts": "^0.0.47", "blocking": true}},
  {"name": "orchestrator", "pkg": "@dmsdc-ai/aigentry-orchestrator", "bin": "aigentry-orchestrator", "kind": "optional", "required": false, "declared": null, "gate": {"accepts": "*", "blocking": false}},
  {"name": "logger", "pkg": "@dmsdc-ai/aigentry-logger", "bin": "aigentry-logger", "kind": "optional", "required": false, "declared": null, "gate": {"accepts": "*", "blocking": false}}
]);

test('legacy 0.1.1 requires a compatible aterm even on Linux', () => {
  assert.equal(legacy.package.version, '0.1.1');
  const terminal = legacy.components.find((c) => c.name === 'aterm');
  assert.equal(terminal.declared, '^0.2.14');
  const observed = Object.fromEntries(legacy.components.filter((c) => c.required)
    .map((c) => [c.pkg, { bundled: copy(c.declared.slice(1)), independent: null }]));
  for (const [version, state] of [[null, 'missing'], ['0.1.0', 'incompatible'], ['0.2.14', 'ok']]) {
    observed[terminal.pkg].bundled = version === null ? null : copy(version);
    const report = compat.evaluate({ manifest: legacy, observed, nodeVersion: '20.0.0', platform: 'linux', arch: 'x64' });
    const row = report.components.find((c) => c.name === 'aterm');
    const blocked = state !== 'ok';
    assert.equal(row.state, state);
    assert.equal(row.accepts, terminal.declared);
    assert.equal(row.blocking, blocked);
    if (blocked) assert.ok(row.remedy);
    assert.deepEqual(report.blocking, blocked ? ['aterm'] : []);
    assert.equal(report.verdict, blocked ? 'blocked' : 'pass');
    assert.equal(report.exitCode, blocked ? 1 : 0);
    assert.equal(report.assertions.installVerified, false);
  }
});

test('the development manifest retains four dependencies and archived terminal diagnostics', () => {
  const m = compat.loadManifest(MANIFEST_FILE);
  const pkg = require('../package.json');
  assert.equal(pkg.version, '0.3.0-next.0');
  assert.equal(m.package.version, pkg.version);
  assert.equal(m.package.name, pkg.name);
  assert.equal(m.package.engines.node, '>=20.11.0');
  const byName = Object.fromEntries(m.components.map((c) => [c.name, c]));
  assert.equal(byName.telepty.declared, '^0.8.5');
  const { aterm } = byName;
  assert.equal(aterm.pkg, '@dmsdc-ai/aterm');
  assert.equal(aterm.bin, 'aterm');
  assert.deepEqual(aterm.platforms, ['darwin-arm64']);
  assert.equal(aterm.kind, 'bundled');
  assert.equal(aterm.required, false);
  assert.equal(aterm.declared, '^0.2.14');
  assert.equal(aterm.gate.accepts, '^0.2.14');
  assert.equal(aterm.gate.blocking, false);
  assert.equal(byName.devkit.declared, '^0.1.14');
  assert.equal(byName.brain.declared, '^0.3.1');
  assert.equal(byName.deliberation.declared, '^0.0.47');
  assert.equal(byName.orchestrator.kind, 'optional');
  assert.equal(byName.logger.kind, 'optional');
  assert.ok(byName.telepty.independent, 'telepty declares an independent-copy gate');
  assert.equal(m.policy.network, false);
  assert.equal(m.policy.spawn, false);
  assert.equal(m.policy.mutatesDependencies, false);

  // The archived terminal is only detected. Absent, outdated or in range, it never asks for an install or upgrade.
  const observed = Object.fromEntries(m.components.filter((c) => c.required)
    .map((c) => [c.pkg, { bundled: copy(c.declared.slice(1)), independent: null }]));
  for (const [version, state] of [[null, 'unavailable'], ['0.1.0', 'incompatible'], ['0.2.14', 'ok']]) {
    observed[aterm.pkg] = { bundled: version === null ? null : copy(version), independent: null };
    const report = compat.evaluate({ manifest: m, observed, nodeVersion: '20.11.0', platform: 'linux', arch: 'x64' });
    const row = report.components.find((c) => c.name === 'aterm');
    assert.equal(row.state, state);
    assert.equal(row.accepts, aterm.declared);
    assert.equal(row.blocking, false);
    assert.equal(row.remedy, null);
    if (version !== null) assert.match(row.detail, /the historical range \^0\.2\.14$/);
    assert.deepEqual(report.blocking, []);
    assert.equal(report.verdict, 'pass');
    assert.equal(report.exitCode, 0);
  }
});

test('a manifest with a wrong schema or a gateless component is rejected (fail fast)', () => {
  assert.throws(() => compat.validateManifest({ schema: 'other/v9', components: [teleptyComponent] }), /schema/);
  assert.throws(() => compat.validateManifest(manifestOf([{ name: 'x', pkg: 'y' }])), /no gate/);
  assert.throws(() => compat.loadManifest(path.join(here, 'no-such-manifest.json')), /missing or not valid JSON/);
});

// ── gates ───────────────────────────────────────────────────────────────────

test('installed telepty outside the declared range blocks, for bundled and independent copies', () => {
  const report = evaluateWith([teleptyComponent], {
    [TELEPTY]: { bundled: copy('0.11.4'), independent: { version: '0.9.1', root: '/sibling', source: 'independent' } }
  });
  const t = report.components[0];
  assert.equal(t.state, 'incompatible');
  assert.equal(t.blocking, true);
  assert.equal(t.copies.bundled.state, 'incompatible');
  assert.equal(t.copies.independent.state, 'incompatible');
  assert.match(t.detail, /bundled v0\.11\.4 is outside the declared range \^0\.6\.6/);
  assert.match(t.detail, /independent v0\.9\.1 is outside the declared range \^0\.6\.6/);
  assert.equal(report.verdict, 'blocked');
  assert.equal(report.exitCode, compat.EXIT.BLOCKED);
  assert.deepEqual(report.blocking, ['telepty']);
  assert.equal(t.declared, '^0.6.6', 'the declared range is reported, never rewritten');
  assert.match(t.remedy, /does not change any declared range/);
});

test('an in-range install passes and a differing second copy is advisory skew', () => {
  const inRange = evaluateWith([teleptyComponent], { [TELEPTY]: { bundled: copy('0.6.9'), independent: null } });
  assert.equal(inRange.components[0].state, 'ok');
  assert.equal(inRange.verdict, 'pass');
  assert.equal(inRange.exitCode, compat.EXIT.OK);

  const skew = evaluateWith([teleptyComponent], {
    [TELEPTY]: { bundled: copy('0.6.6'), independent: { version: '0.6.9', root: '/sibling', source: 'independent' } }
  });
  assert.equal(skew.components[0].state, 'skew');
  assert.equal(skew.components[0].blocking, false);
  assert.equal(skew.verdict, 'pass');
  assert.match(skew.components[0].detail, /differ \(advisory, not a failure\)/);
});

test('a missing required component blocks; a missing optional one does not', () => {
  const optional = {
    name: 'orchestrator', pkg: '@dmsdc-ai/aigentry-orchestrator', bin: 'aigentry-orchestrator',
    kind: 'optional', required: false, declared: null, gate: { accepts: '*', blocking: false }
  };
  const report = evaluateWith([teleptyComponent, optional], {
    [TELEPTY]: { bundled: null, independent: null },
    '@dmsdc-ai/aigentry-orchestrator': { bundled: null, independent: null }
  });
  const [t, o] = report.components;
  assert.equal(t.state, 'missing');
  assert.equal(t.blocking, true);
  assert.equal(o.state, 'unavailable');
  assert.equal(o.blocking, false);
  assert.equal(report.summary.missing, 1);
  assert.equal(report.summary.unavailable, 1);
  assert.equal(report.verdict, 'blocked');
});

test('an uncomparable installed version is inconclusive, not a pass and not a block', () => {
  const report = evaluateWith([teleptyComponent], { [TELEPTY]: { bundled: copy('0.6.7-rc.1'), independent: null } });
  assert.equal(report.components[0].state, 'unknown');
  assert.equal(report.components[0].blocking, false);
  assert.equal(report.verdict, 'inconclusive');
  assert.equal(report.exitCode, compat.EXIT.INCONCLUSIVE);
  assert.deepEqual(report.inconclusive, ['telepty']);

  const noVersion = evaluateWith([teleptyComponent], {
    [TELEPTY]: { bundled: { version: null, root: '/synthetic/root', source: 'bundled' }, independent: null }
  });
  assert.equal(noVersion.components[0].state, 'unknown');
  assert.match(noVersion.components[0].detail, /declares no version/);
});

test('the node engine gate blocks an old runtime and stays honest about partial ranges', () => {
  const old = evaluateWith([teleptyComponent], { [TELEPTY]: { bundled: copy('0.6.6'), independent: null } }, '16.20.2');
  assert.equal(old.node.state, 'incompatible');
  assert.equal(old.node.blocking, true);
  assert.equal(old.verdict, 'blocked');
  assert.ok(old.blocking.includes('node.engine'));

  const ok = evaluateWith([teleptyComponent], { [TELEPTY]: { bundled: copy('0.6.6'), independent: null } }, '18.0.0');
  assert.equal(ok.node.state, 'ok');
  assert.equal(ok.verdict, 'pass');
});

// ── claims, shape and disk observation ──────────────────────────────────────

test('no report ever claims an install, update or verification', () => {
  const report = evaluateWith([teleptyComponent], { [TELEPTY]: { bundled: copy('0.6.6'), independent: null } });
  assert.equal(report.schema, compat.REPORT_SCHEMA);
  assert.deepEqual(report.assertions, {
    readOnly: true,
    network: false,
    spawnedProcesses: false,
    lifecycleActions: false,
    dependencyRangesChanged: false,
    installVerified: false,
    updateVerified: false,
    statement: report.assertions.statement
  });
  assert.match(report.assertions.statement, /not proof/);
  const text = compat.render(report) + JSON.stringify(report);
  assert.doesNotMatch(text, /successfully|verified install|install verified|is working/i);
  assert.match(compat.render(report), /Nothing was installed, updated, started or restarted/);
});

test('observeFromDisk reads synthetic package roots and separates bundled from independent', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigentry-compat-'));
  try {
    const write = (base, version) => {
      const dir = path.join(base, 'node_modules', ...TELEPTY.split('/'));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: TELEPTY, version }));
    };
    const bundledRoot = path.join(tmp, 'meta');
    const siblingRoot = path.join(tmp, 'sibling');
    write(bundledRoot, '0.11.4');
    write(siblingRoot, '0.9.1');

    const manifest = manifestOf([teleptyComponent]);
    const observed = compat.observeFromDisk(manifest, {
      bundledRoots: [bundledRoot],
      independentRoots: [siblingRoot, path.join(tmp, 'absent')]
    });
    assert.equal(observed[TELEPTY].bundled.version, '0.11.4');
    assert.equal(observed[TELEPTY].independent.version, '0.9.1');

    const report = compat.evaluate({ manifest, observed, nodeVersion: '18.0.0' });
    assert.equal(report.verdict, 'blocked');
    assert.equal(report.components[0].state, 'incompatible');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a package root without a readable package.json is simply absent', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigentry-compat-'));
  try {
    const dir = path.join(tmp, 'node_modules', ...TELEPTY.split('/'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), '{ this is not json');
    assert.equal(compat.findInRoots(TELEPTY, [tmp], 'bundled'), null);
    assert.equal(compat.readInstalled(path.join(tmp, 'nowhere'), 'bundled'), null);
    assert.equal(compat.readJsonFile(path.join(dir, 'package.json')), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── regression: engines.node minimum written as a bare major ────────────────
// `engines: { node: '>=18' }` is an illustrative test input here. The live minimum is 20.11.0,
// from package.json. The engine gate must still decide a bare major, while the general range
// subset keeps treating a partial version as undecidable. Both halves are pinned here so
// neither can drift back.

test('the engine gate decides a bare-major minimum, zero-filling minor and patch', () => {
  assert.equal(compat.satisfiesEngine('18.0.0', '>=18'), true);
  assert.equal(compat.satisfiesEngine('20.11.0', '>=18'), true);
  assert.equal(compat.satisfiesEngine('22.1.3', '>=18'), true);
  assert.equal(compat.satisfiesEngine('17.9.9', '>=18'), false);
  assert.equal(compat.satisfiesEngine('16.20.2', '>=18'), false);
  assert.equal(compat.satisfiesEngine('0.0.0', '>=0'), true, 'zero is a valid nonnegative minimum');
  assert.equal(compat.satisfiesEngine('18.0.0', '>= 18'), true, 'whitespace after the operator');
  assert.equal(compat.satisfiesEngine('18.0.0', '>=v18'), true, "a leading 'v' on the minimum");
  assert.equal(compat.satisfiesEngine('20.11.0', '>=18 <21.0.0'), true);
  assert.equal(compat.satisfiesEngine('21.0.0', '>=18 <21.0.0'), false);
  assert.equal(compat.satisfiesEngine('0.6.6', '^0.6.6'), true, 'the rest of the subset still works');
  assert.equal(compat.satisfiesEngine('99.0.0', '*'), true);
});

test('expandEngineRange rewrites only bare-major minimums', () => {
  assert.equal(compat.expandEngineRange('>=18'), '>=18.0.0');
  assert.equal(compat.expandEngineRange('>=0'), '>=0.0.0');
  assert.equal(compat.expandEngineRange('>=18 <21.0.0'), '>=18.0.0 <21.0.0');
  assert.equal(compat.expandEngineRange('^0.6.6 || >=18'), '^0.6.6 || >=18.0.0');
  assert.equal(compat.expandEngineRange('^0.2.14'), '^0.2.14', 'other comparators are untouched');
  assert.equal(compat.expandEngineRange('>=18.0.0'), '>=18.0.0', 'a full version is already exact');
  assert.equal(compat.expandEngineRange('*'), '*');
  assert.equal(compat.expandEngineRange(null), null, 'an absent range is passed through');
});

test('only an exact nonnegative integer minimum is accepted; anything else stays unknown', () => {
  for (const range of ['>=18.', '>=018', '>=18.x', '>=18.1', '>=-1', '>=+18', '>=1_8', '>=eighteen', '>18']) {
    assert.equal(compat.satisfiesEngine('20.11.0', range), null, range);
    assert.equal(compat.expandEngineRange(range), range, `${range} is not rewritten`);
  }
});

test('only a valid stable runtime version is decided by the engine gate', () => {
  for (const running of ['18.0.0-rc.1', '20.0.0-nightly', '22.0.0-pre+build.5']) {
    assert.equal(compat.satisfiesEngine(running, '>=18'), null, running);
  }
  assert.equal(compat.satisfiesEngine('18.0', '>=18'), null, 'a partial runtime version is not inferred');
  assert.equal(compat.satisfiesEngine('not-a-version', '>=18'), null);
  assert.equal(compat.satisfiesEngine('', '>=18'), null);
  assert.equal(compat.satisfiesEngine(null, '>=18'), null);
  assert.equal(compat.satisfiesEngine(undefined, '>=18'), null);
});

test('the general range subset is unchanged: a partial version stays undecidable there', () => {
  assert.equal(compat.satisfies('20.11.0', '>=18'), null);
  assert.equal(compat.satisfies('18.0.0', '>=18'), null);
  assert.equal(compat.satisfies('16.20.2', '>=18'), null);
  assert.equal(compat.satisfies('0.6.6', '^0.6'), null);

  // component gates go through `satisfies`, so a partial accepts range is still unknown there
  const partial = evaluateWith([{ ...teleptyComponent, gate: { accepts: '>=0.6', blocking: true }, independent: null }], {
    [TELEPTY]: { bundled: copy('0.6.9'), independent: null }
  });
  assert.equal(partial.components[0].state, 'unknown');
  assert.equal(partial.components[0].blocking, false);
  assert.equal(partial.verdict, 'inconclusive');
});

test("node.engine reports engines.node '>=18' as declared and decides it in the report", () => {
  const observed = { [TELEPTY]: { bundled: copy('0.6.9'), independent: null } };

  const current = evaluateWith([teleptyComponent], observed, '22.1.0');
  assert.equal(current.node.required, '>=18', 'the declared engines range is reported, never rewritten');
  assert.equal(current.node.running, '22.1.0');
  assert.equal(current.node.state, 'ok');
  assert.equal(current.node.blocking, false);
  assert.match(current.node.detail, /node 22\.1\.0 satisfies engines\.node >=18/);
  assert.deepEqual(current.inconclusive, [], 'a supported runtime is never inconclusive');
  assert.equal(current.verdict, 'pass');
  assert.equal(current.exitCode, compat.EXIT.OK);

  const old = evaluateWith([teleptyComponent], observed, 'v16.20.2');
  assert.equal(old.node.state, 'incompatible');
  assert.equal(old.node.blocking, true);
  assert.ok(old.blocking.includes('node.engine'));
  assert.equal(old.verdict, 'blocked');
  assert.equal(old.exitCode, compat.EXIT.BLOCKED);
  assert.match(old.node.detail, /node 16\.20\.2 does not satisfy engines\.node >=18/);

  const prerelease = evaluateWith([teleptyComponent], observed, '18.0.0-nightly');
  assert.equal(prerelease.node.state, 'unknown');
  assert.equal(prerelease.node.blocking, false, 'undecidable is never a block');
  assert.deepEqual(prerelease.inconclusive, ['node.engine']);
  assert.equal(prerelease.verdict, 'inconclusive');
  assert.equal(prerelease.exitCode, compat.EXIT.INCONCLUSIVE);
  assert.match(prerelease.node.detail, /could not be compared with engines\.node >=18/);
});
