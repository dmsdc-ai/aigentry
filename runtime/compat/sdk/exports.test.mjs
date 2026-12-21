// B05-CH / B05-X — independent characterization of the staged JavaScript SDK.
//
// Source: the CACHED CANDIDATE ARCHIVE staged at `in/sdk` (ORC 0.2.9
// `rl1304gitbuild` + a cached local `@dmsdc-ai/aigentry-logger` and its
// dependencies), selected `package.json` / `dist` JS and declarations only.
// This is NOT a published package and NOT an installed one: nothing here proves
// anything about what npm would serve, and no test below may be read as such.
//
// Boundaries: pure imports of modules whose top level was read first and found
// to be declarations only (no I/O, no spawn, no network, no process mutation at
// module scope). No install, no package script, no network, no credential, no
// host call, no user state. Every path is under this test's own fixture root.
//
// The fixture root comes from AIGENTRY_SDK_FIXTURE; the two consumer projects
// under it hold the packages as ordinary `node_modules` entries, so resolution
// is the real Node resolver on real `exports` maps, not a stub.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const FIXTURE = process.env.AIGENTRY_SDK_FIXTURE;
assert.ok(FIXTURE, 'AIGENTRY_SDK_FIXTURE must name the staged fixture root');

const ORC = '@dmsdc-ai/aigentry-orchestrator';
const P1 = join(FIXTURE, 'projects', 'p1');
const P2 = join(FIXTURE, 'projects', 'p2');

/// Import `spec` as the project at `projectDir` would resolve it.
///
/// It goes through an `anchor.mjs` that lives *inside* that project and does the
/// `import()` itself, so Node starts its `node_modules` lookup there. An earlier
/// version of this helper passed the anchor URL as the second argument to
/// `import.meta.resolve`; on Node v26 that argument is ignored, so every
/// specifier resolved from this test file's own directory and eight cases failed
/// with `ERR_MODULE_NOT_FOUND`. That was the harness, not the package — the
/// failing run is kept at `out/logs/sdk/01-exports.log`.
async function importFrom(projectDir, spec) {
  const { load } = await import(pathToFileURL(join(projectDir, 'anchor.mjs')).href);
  return load(spec);
}

function manifest(pkgDir) {
  return JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
}

const ORC_DIR = join(P1, 'node_modules', '@dmsdc-ai', 'aigentry-orchestrator');
const LOGGER_DIR = join(P1, 'node_modules', '@dmsdc-ai', 'aigentry-logger');

// ── B05-CH: the three subpaths ──────────────────────────────────────────────

test('B05-CH the manifest declares exactly three public subpaths and no root', () => {
  const m = manifest(ORC_DIR);
  assert.equal(m.name, ORC);
  assert.equal(m.version, '0.2.9');
  assert.equal(m.type, 'module');
  assert.deepEqual(Object.keys(m.exports).sort(), [
    './gate',
    './session/boot-adapter',
    './session/persistence',
  ]);
  assert.equal(
    Object.prototype.hasOwnProperty.call(m.exports, '.'),
    false,
    'there is no root export, so `main` is not reachable by the package name',
  );
  assert.equal(m.main, './dist/src/session/persistence/index.js');
});

test('B05-CH the bare package root is refused even though `main` is set', async () => {
  // The distinction the spec asks for: `main` names a file, `exports` decides
  // what a specifier may reach. With no "." key the bare name is not a public
  // entry point, and the refusal is a module error, not a silent fallback.
  await assert.rejects(() => importFrom(P1, ORC), (e) => {
    assert.equal(e.code, 'ERR_PACKAGE_PATH_NOT_EXPORTED');
    return true;
  });
});

test('B05-CH `main` is reachable directly and is the persistence subpath', async () => {
  const m = manifest(ORC_DIR);
  const direct = await import(pathToFileURL(join(ORC_DIR, m.main)).href);
  const viaSubpath = await importFrom(P1, `${ORC}/session/persistence`);
  // Same file, so the same module instance: `main` and `./session/persistence`
  // are not two surfaces to keep in step, they are one.
  assert.equal(direct, viaSubpath, 'main and ./session/persistence are one module');
});

test('B05-CH each subpath exports the symbols its declaration file names', async () => {
  const m = manifest(ORC_DIR);
  const expected = {
    './gate': [
      'MCP_GATED_TOOLS',
      'gateMcpToolCall',
      'gatedCliDirectSpawn',
      'gatedCmuxSpawn',
      'gatedTeleptyInject',
      'persistAgentRecord',
      'validateAgentPrompt',
    ],
    './session/persistence': [
      'atomicWrite',
      'canonicalBytes',
      'canonicalTimestamp',
      'sha256Hex',
      'sweepIncompleteWrites',
      'withIndexLock',
    ],
  };
  for (const [subpath, names] of Object.entries(expected)) {
    const mod = await importFrom(P1, `${ORC}/${subpath.slice(2)}`);
    assert.deepEqual(
      Object.keys(mod).sort(),
      names,
      `runtime exports of ${subpath}`,
    );
    for (const n of names) {
      assert.equal(typeof mod[n], n === 'MCP_GATED_TOOLS' ? 'object' : 'function', `${subpath}#${n}`);
    }
    // The declarations are compared alongside the runtime exports, as the
    // spec's 경계와 호환 clause requires: every runtime name must appear in the
    // .d.ts for the same subpath.
    const dts = readFileSync(
      join(ORC_DIR, m.exports[subpath].replace(/\.js$/, '.d.ts')),
      'utf8',
    );
    for (const n of names) {
      assert.ok(dts.includes(n), `${subpath} declaration must name ${n}`);
    }
  }
});

test('B05-CH boot-adapter exports its registry surface and errors by throwing', async () => {
  const mod = await importFrom(P1, `${ORC}/session/boot-adapter`);
  for (const n of ['getBootAdapter', 'isCliKind', 'semverGte', 'memoryBootFs', 'mockSpawner']) {
    assert.equal(typeof mod[n], 'function', `boot-adapter#${n}`);
  }
  assert.ok(Array.isArray(mod.CLI_KINDS) && mod.CLI_KINDS.length > 0);
  assert.equal(typeof mod.BootAdapterError, 'function');

  // Error *method*, pinned: an unknown kind throws synchronously rather than
  // returning undefined or a rejected promise.
  assert.equal(mod.isCliKind('definitely-not-a-cli'), false);
  assert.throws(
    () => mod.getBootAdapter('definitely-not-a-cli'),
    (e) => {
      assert.ok(e instanceof mod.BootAdapterError, `expected BootAdapterError, got ${e}`);
      return true;
    },
  );
  // And a declared kind resolves without any process being started: this calls
  // the registry only, never a spawner.
  const known = mod.CLI_KINDS[0];
  assert.equal(typeof mod.getBootAdapter(known), 'object');
});

// ── B05-CH: the Logger's three functions ────────────────────────────────────

test('B05-CH the logger exposes emit, receive and query with fixed call styles', async () => {
  const m = manifest(LOGGER_DIR);
  assert.deepEqual(Object.keys(m.exports).sort(), ['.', './emit', './query', './receive']);

  const root = await importFrom(P1, '@dmsdc-ai/aigentry-logger');
  assert.equal(typeof root.emit, 'function');
  assert.equal(typeof root.receive, 'function');
  assert.equal(typeof root.query, 'function');

  // The call style is the contract here: emit and query are synchronous, and
  // receive is the only asynchronous one. A later "just make it all async"
  // change breaks exactly this assertion.
  assert.equal(root.emit.constructor.name, 'Function', 'emit is synchronous');
  assert.equal(root.query.constructor.name, 'Function', 'query is synchronous');
  assert.equal(root.receive.constructor.name, 'AsyncFunction', 'receive is async');

  // Each subpath yields the same function object as the root re-export.
  for (const n of ['emit', 'receive', 'query']) {
    const sub = await importFrom(P1, `@dmsdc-ai/aigentry-logger/${n}`);
    assert.equal(sub[n], root[n], `./${n} and the root must be one function`);
    const dts = readFileSync(join(LOGGER_DIR, m.exports[`./${n}`].types), 'utf8');
    assert.ok(dts.includes(n), `./${n} declaration must name ${n}`);
  }
});

test('B05-CH the logger reports two different versions of itself', async () => {
  // Characterization, not a complaint about either value: the manifest says
  // 0.2.0 while the built module says 0.1.0, so a caller asking "which logger
  // is this" gets a different answer depending on which it asks. Pinned so a
  // later alignment is a visible change.
  const m = manifest(LOGGER_DIR);
  const root = await importFrom(P1, '@dmsdc-ai/aigentry-logger');
  assert.equal(m.version, '0.2.0', 'manifest version');
  assert.equal(root.PACKAGE_VERSION, '0.1.0', 'built-in version constant');
  assert.equal(root.VERSION, '0.1.0', 'cli version constant');
  assert.notEqual(
    m.version,
    root.PACKAGE_VERSION,
    'manifest and runtime disagree about the package version',
  );
});

// ── B05-X: a public path that does not exist ────────────────────────────────

test('B05-X importing a non-existent public subpath fails as a module error', async () => {
  const before = manifest(ORC_DIR);
  for (const bad of [
    `${ORC}/session`,
    `${ORC}/gate/class-a/telepty.js`,
    `${ORC}/not-a-subpath`,
    '@dmsdc-ai/aigentry-logger/not-a-subpath',
  ]) {
    await assert.rejects(
      () => importFrom(P1, bad),
      (e) => {
        assert.match(
          e.code ?? '',
          /^ERR_(PACKAGE_PATH_NOT_EXPORTED|MODULE_NOT_FOUND|UNSUPPORTED_DIR_IMPORT)$/,
          `${bad} failed with ${e.code}: ${e.message}`,
        );
        return true;
      },
      `${bad} must not resolve`,
    );
  }
  // Nothing was fetched and nothing was rewritten: the manifest is byte-equal
  // after the failures, and no package directory was added.
  assert.deepEqual(manifest(ORC_DIR), before, 'the manifest must be untouched');
  assert.equal(
    readFileSync(join(P1, 'package.json'), 'utf8').includes('dependencies'),
    false,
    'a failed import must not write a dependency into the consumer project',
  );
});

test('B05-X an unresolvable package name is a plain resolution failure', async () => {
  await assert.rejects(
    () => importFrom(P2, '@dmsdc-ai/aigentry-does-not-exist'),
    (e) => {
      assert.match(e.code ?? '', /^ERR_MODULE_NOT_FOUND$/);
      return true;
    },
  );
});
