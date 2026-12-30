// An installed package starts the engine it carries; a checkout, the one it built.
//
// Every package root here is a temporary directory in the shape the release
// assembler writes. Its engines are scripts that answer any request. Windows
// starts no script as an `.exe`, so there these cases stop at the start itself;
// the release's install check asks the real engine on every host.
//
// The cases that use the running host need one that a package serves.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import {
  MANIFEST_FILE, MANIFEST_SCHEMA, PACKAGED_MARKER, SUPPORTED_TARGETS,
  locateEngineSync, parseEnginesManifest,
} from '../../modules/sync/engines-manifest.mjs';
import {
  ABSENT, PRESENT, UNUSABLE, engineArtifact, resolveEngine,
} from '../../modules/sync/engine-artifact.mjs';
import { assertUnlinkedPath, enginePath, runRuntimeVerb } from './cli.mjs';

const STARTS_SCRIPTS = process.platform !== 'win32';
const HOSTS = [
  { platform: 'darwin', arch: 'arm64' },
  { platform: 'linux', arch: 'x64', glibc: '2.39' },
  { platform: 'linux', arch: 'arm64', glibc: '2.39' },
  { platform: 'win32', arch: 'x64' },
];
const MANIFEST = `runtime/engines/${MANIFEST_FILE}`;
const nameFor = (platform) => (platform === 'win32' ? 'aigentry-runtime.exe' : 'aigentry-runtime');
const pathFor = ({ platform, arch }) => `${platform}-${arch}/${nameFor(platform)}`;
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

/** An engine that answers every request, with bytes of its own for each host. */
const engineFor = (host) => `#!${process.execPath}
let input = '';
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  for (const line of input.split('\\n').filter(Boolean)) {
    const { id } = JSON.parse(line);
    process.stdout.write(JSON.stringify({ version: 1, id, result: { answered: true } }) + '\\n');
  }
});
// ${pathFor(host)}
`;

function scratch(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'packaged-engine-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function put(root, name, text) {
  const file = path.join(root, ...name.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: 0o755 });
  return file;
}

/** The manifest as the assembler writes it, after `change` had its way with it. */
function manifestText(change = () => {}) {
  const index = {
    schema: MANIFEST_SCHEMA,
    pkg: '@dmsdc-ai/aigentry',
    version: '0.3.0-next.0',
    builtAt: '2026-01-01T00:00:00Z',
    engines: HOSTS.map((host) => ({
      platform: host.platform,
      arch: host.arch,
      path: pathFor(host),
      sha256: sha256(engineFor(host)),
      bytes: Buffer.byteLength(engineFor(host)),
      target: 'a-rust-target',
      toolchain: 'rustc',
      builtOn: 'a build image',
      // Older than any glibc this Node.js runs on, so a glibc host is served.
      ...(host.platform === 'linux' ? { libc: '2.17' } : {}),
      signed: false,
    })),
  };
  change(index);
  return `${JSON.stringify(index, null, 2)}\n`;
}

function packageRoot(t, change) {
  const root = scratch(t);
  for (const host of HOSTS) put(root, `runtime/engines/${pathFor(host)}`, engineFor(host));
  put(root, MANIFEST, manifestText(change));
  put(root, PACKAGED_MARKER, `${MANIFEST_SCHEMA} 0.3.0-next.0\n`);
  return root;
}

const developerBuild = (root) =>
  put(root, `runtime/target/release/${nameFor(process.platform)}`, engineFor(process));

/** Put a link where `name` was. A junction needs no privilege on Windows. */
function relink(t, root, name) {
  const at = path.join(root, ...name.split('/'));
  const elsewhere = path.join(scratch(t), 'moved');
  fs.renameSync(at, elsewhere);
  fs.symlinkSync(fs.statSync(elsewhere).isDirectory() ? elsewhere : path.dirname(elsewhere),
    at, 'junction');
}

/** No route may offer an engine for this root, and each names the reason. */
async function assertNoEngine(root, reason) {
  assert.throws(() => enginePath(root), { code: reason });
  await assert.rejects(assertUnlinkedPath(root), { code: reason });
  const answer = await resolveEngine(root);
  assert.deepEqual({ ...answer }, { state: UNUSABLE, artifact: null, reason });
}

test('a package holds an engine for each of its four hosts', (t) => {
  assert.deepEqual([...SUPPORTED_TARGETS], HOSTS.map((h) => `${h.platform}-${h.arch}`));
  const root = packageRoot(t);
  for (const host of HOSTS) {
    assert.deepEqual({ ...locateEngineSync(root, host) }, {
      layout: 'packaged',
      file: path.join(root, 'runtime', 'engines', ...pathFor(host).split('/')),
      sha256: sha256(engineFor(host)),
      bytes: Buffer.byteLength(engineFor(host)),
      reason: null,
      supported: null,
    });
  }
});

test('a checkout keeps its own build, and none is an ordinary absence', async (t) => {
  const root = scratch(t);
  assert.equal((await resolveEngine(root)).state, ABSENT);
  put(root, 'runtime/engines/README.md', 'no engine here\n');
  assert.equal((await resolveEngine(root)).state, ABSENT);
  for (const { platform, arch } of HOSTS) {
    const file = path.join(root, 'runtime', 'target', 'release', nameFor(platform));
    const located = locateEngineSync(root, { platform, arch });
    assert.deepEqual([located.layout, located.file, located.sha256], ['development', file, null]);
    assert.equal(enginePath(root, platform), file);
  }
  const built = developerBuild(root);
  assert.equal(await assertUnlinkedPath(root), built);
  assert.equal((await engineArtifact(root)).sha256, sha256(engineFor(process)));
});

test('a broken package is refused, never replaced by a build beside it', async (t) => {
  const cases = [
    ['packaged_without_manifest', (root) => fs.rmSync(path.join(root, 'runtime', 'engines'), { recursive: true })],
    ['packaged_without_manifest', (root) => fs.rmSync(path.join(root, ...MANIFEST.split('/')))],
    ['manifest_without_marker', (root) => fs.rmSync(path.join(root, ...PACKAGED_MARKER.split('/')))],
    ['engines_dir_is_not_a_directory', (root) => {
      fs.rmSync(path.join(root, 'runtime', 'engines'), { recursive: true });
      put(root, 'runtime/engines', 'a file\n');
    }],
    ['manifest_is_not_a_regular_file', (root) => {
      fs.rmSync(path.join(root, ...MANIFEST.split('/')));
      fs.mkdirSync(path.join(root, ...MANIFEST.split('/')));
    }],
    ['manifest_not_json', (root) => put(root, MANIFEST, '{')],
    ['manifest_too_large', (root) => put(root, MANIFEST, ' '.repeat(64 * 1024 + 1))],
  ];
  for (const [reason, damage] of cases) {
    const root = packageRoot(t);
    developerBuild(root);
    damage(root);
    await assertNoEngine(root, reason);
  }
});

test('one wrong field refuses the whole manifest', () => {
  assert.equal(parseEnginesManifest(manifestText()).status, 'ok');
  const engine = (change) => (index) => change(index.engines[0]);
  const linux = (change) => (index) => change(index.engines[1]);
  const windows = (change) => (index) => change(index.engines[3]);
  const cases = [
    ['manifest_schema_unknown', (m) => { m.schema = 'aigentry.engines/v2'; }],
    ['manifest_no_pkg', (m) => { m.pkg = ''; }],
    ['manifest_no_version', (m) => { delete m.version; }],
    ['manifest_declares_no_engines', (m) => { m.engines = []; }],
    ['manifest_declares_too_many_engines', (m) => { m.engines.push(m.engines[0]); }],
    ['manifest_missing_host', (m) => { m.engines.pop(); }],
    ['manifest_duplicate_host', (m) => { m.engines[3] = m.engines[0]; }],
    ['manifest_entry_not_an_object', (m) => { m.engines[0] = null; }],
    ['manifest_invalid_host', engine((e) => { e.arch = 'x64'; })],
    ['manifest_invalid_host', engine((e) => { delete e.platform; })],
    ['manifest_unsafe_path', engine((e) => { e.path = '../aigentry-runtime'; })],
    ['manifest_unsafe_path', engine((e) => { e.path = '/darwin-arm64/aigentry-runtime'; })],
    ['manifest_unsafe_path', engine((e) => { e.path = 'darwin-arm64\\aigentry-runtime'; })],
    ['manifest_unsafe_path', engine((e) => { e.path = 'linux-x64/aigentry-runtime'; })],
    ['manifest_unsafe_path', windows((e) => { e.path = 'win32-x64/aigentry-runtime'; })],
    ['manifest_invalid_digest', engine((e) => { e.sha256 = e.sha256.toUpperCase().replace(/^./, 'A'); })],
    ['manifest_invalid_digest', engine((e) => { e.sha256 = e.sha256.slice(1); })],
    ...[0, -1, 1.5, '10', undefined].map((bytes) =>
      ['manifest_invalid_bytes', engine((e) => { e.bytes = bytes; })]),
    ...['2', 'musl', undefined].map((libc) =>
      ['manifest_missing_libc_floor', linux((e) => { e.libc = libc; })]),
  ];
  for (const [reason, change] of cases) {
    const judged = parseEnginesManifest(manifestText(change));
    assert.deepEqual([judged.status, judged.reason], ['refused', reason]);
  }
  assert.equal(parseEnginesManifest('[]').reason, 'manifest_not_an_object');
});

test('a link anywhere on the way to a packaged engine is refused', async (t) => {
  const cases = [
    ['runtime', 'runtime_dir_is_a_symlink'],
    ['runtime/engines', 'engines_dir_is_a_symlink'],
    [MANIFEST, 'manifest_is_a_symlink'],
  ];
  for (const [name, reason] of cases) {
    const root = packageRoot(t);
    relink(t, root, name);
    await assertNoEngine(root, reason);
  }
  const root = packageRoot(t);
  relink(t, root, `runtime/engines/${process.platform}-${process.arch}`);
  await assert.rejects(assertUnlinkedPath(root), { code: 'engine_unavailable' });
  assert.equal((await resolveEngine(root)).state, UNUSABLE);
});

test('a Linux host needs glibc, at least the version the engine was built for', (t) => {
  const root = packageRoot(t, (m) => { for (const e of m.engines) if (e.libc) e.libc = '2.35'; });
  const ask = (arch, glibc) => locateEngineSync(root, { platform: 'linux', arch, glibc });
  for (const arch of ['x64', 'arm64']) {
    for (const glibc of ['2.35', '2.36', '2.100', '3.0']) {
      assert.equal(ask(arch, glibc).layout, 'packaged', glibc);
    }
    for (const [glibc, reason] of [['2.34', 'glibc_too_old'], ['2.4', 'glibc_too_old'],
      ['1.99', 'glibc_too_old'], [null, 'glibc_not_found']]) {
      const located = ask(arch, glibc);
      assert.deepEqual([located.layout, located.file, located.reason], ['unsupported', null, reason]);
    }
  }
});

test('a host without an engine is unsupported, which is not a broken package', (t) => {
  const root = packageRoot(t);
  for (const [platform, arch] of [['darwin', 'x64'], ['win32', 'arm64'], ['linux', 'arm']]) {
    const located = locateEngineSync(root, { platform, arch });
    assert.deepEqual([located.layout, located.file, located.reason],
      ['unsupported', null, 'no_engine_for_host']);
    assert.deepEqual([...located.supported], [...SUPPORTED_TARGETS]);
  }
  assert.throws(() => enginePath(root, 'freebsd'), { code: 'unsupported' });
});

test('the installed product resolves and starts its packaged engine', async (t) => {
  const root = packageRoot(t);
  developerBuild(root);
  const file = path.join(root, 'runtime', 'engines', ...pathFor(process).split('/'));
  const declared = sha256(engineFor(process));

  assert.equal(await assertUnlinkedPath(root), file);
  const artifact = await engineArtifact(root);
  assert.deepEqual([artifact.path, artifact.sha256], [file, declared]);
  const answer = await resolveEngine(root);
  assert.equal(answer.state, STARTS_SCRIPTS ? PRESENT : UNUSABLE, answer.reason ?? '');
  if (STARTS_SCRIPTS) assert.deepEqual(answer.artifact, artifact);

  const run = await verb(root, declared);
  if (STARTS_SCRIPTS) assert.deepEqual(run, { code: 0, out: '{"answered":true}\n', err: '' });
  const other = await verb(root, 'b'.repeat(64));
  assert.equal(other.code, 1);
  assert.match(other.err, /digest_mismatch/);
});

test('an engine other than the declared one never starts, whoever hashed it', async (t) => {
  const own = engineFor(process);
  const cases = [
    ['engine_size_mismatch', `${own}\n`],
    ['digest_mismatch', own.replace('true', 'null')],
  ];
  for (const [reason, bytes] of cases) {
    const root = packageRoot(t);
    put(root, `runtime/engines/${pathFor(process)}`, bytes);
    await assert.rejects(assertUnlinkedPath(root), { code: reason });
    assert.equal((await resolveEngine(root)).reason, reason);
    // The caller's digest matches the file. The package's does not.
    const run = await verb(root, sha256(bytes));
    assert.deepEqual([run.code, run.out], [1, '']);
    assert.match(run.err, new RegExp(reason));
  }
});

test('a packaged engine that is gone is a broken installation, not an absence', async (t) => {
  const root = packageRoot(t);
  developerBuild(root);
  fs.rmSync(path.join(root, 'runtime', 'engines', ...pathFor(process).split('/')));
  await assert.rejects(assertUnlinkedPath(root), { code: 'engine_unavailable' });
  assert.deepEqual({ ...await resolveEngine(root) },
    { state: UNUSABLE, artifact: null, reason: 'engine_file_missing' });
});

/** The CLI verb itself, with its output caught. */
async function verb(metaRoot, digest) {
  const seen = { out: '', err: '' };
  const code = await runRuntimeVerb({
    args: ['ready', '--sha256', digest],
    metaRoot,
    stdin: Readable.from([Buffer.from('{}')]),
    stdout: { write: (text) => { seen.out += text; } },
    stderr: { write: (text) => { seen.err += text; } },
  });
  return { code, ...seen };
}
