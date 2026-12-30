// Regression cases for starting the MCP entry and the engine on every system.
// node --test, node built-ins only: no network, no engine, no account. Every
// path is a fresh temp root created here and removed afterwards.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { configuredRoots, mask, openUnlinked } from './mcp-stdio.mjs';
import { validateArtifact } from './runtime.mjs';

const ENTRY = fileURLToPath(new URL('./mcp-stdio.mjs', import.meta.url));
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'portable-entry-')));
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

/** A copy of the entry in its own directory; it imports node built-ins only. */
function stageEntry(directory) {
  const dir = path.join(ROOT, directory);
  fs.mkdirSync(dir);
  const file = path.join(dir, 'mcp-stdio.mjs');
  fs.copyFileSync(ENTRY, file);
  return file;
}

const run = (args, input = '') => spawnSync(process.execPath, args, {
  cwd: ROOT, input, encoding: 'utf8', timeout: 20000, env: { PATH: '', HOME: ROOT }
});

const INITIALIZE = `${JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'initialize', params: { capabilities: {} }
})}\n`;

function assertServes(program) {
  const got = run([program], INITIALIZE);
  assert.equal(got.status, 0, got.stderr);
  const lines = got.stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(lines.length, 1, 'the entry must answer the one request it was sent');
  assert.equal(lines[0].id, 1);
  assert.equal(lines[0].result.serverInfo.name, 'aigentry-mcp');
}

test('the entry serves from a plain path and from one a URL has to encode', () => {
  for (const name of ['plain', 'with space', 'hash#tag', 'percent%20sign']) {
    assertServes(stageEntry(name));
  }
});

test('the entry serves when it is started through a link', () => {
  const file = stageEntry('real');
  // A junction needs no privilege on Windows; the type is ignored elsewhere.
  const linked = path.join(ROOT, 'linked');
  fs.symlinkSync(path.dirname(file), linked, 'junction');
  assertServes(path.join(linked, 'mcp-stdio.mjs'));
  // npm links a command to its file on POSIX; on Windows it writes a shim instead.
  if (process.platform !== 'win32') {
    const command = path.join(ROOT, 'command');
    fs.symlinkSync(file, command);
    assertServes(command);
  }
});

test('importing the entry starts nothing, whatever the first argument is', () => {
  const code = `await import(${JSON.stringify(pathToFileURL(ENTRY).href)}); console.log('imported');`;
  const importer = path.join(ROOT, 'importer.mjs');
  fs.writeFileSync(importer, code);
  for (const args of [[importer], ['--input-type=module', '-e', code],
    ['--input-type=module', '-e', code, 'no-such-file']]) {
    const got = run(args, INITIALIZE);
    assert.equal(got.status, 0, got.stderr);
    assert.equal(got.stdout, 'imported\n', 'an import must not answer a request');
    assert.equal(got.stderr, '');
  }
});

/** A regular file with no execute bit, described as an engine for `platform`. */
function artifact(name, platform) {
  const file = path.join(ROOT, name);
  const bytes = Buffer.from(`inert ${name}`);
  fs.writeFileSync(file, bytes, { mode: 0o644 });
  return { path: file, platform, arch: 'x64', sha256: createHash('sha256').update(bytes).digest('hex') };
}
const WINDOWS = { platform: 'win32', arch: 'x64' };
const refusedAs = (code) => (error) => error.code === code;

test('a Windows engine is a regular .exe file with the declared digest', async () => {
  for (const name of ['engine.exe', 'upper.EXE']) {
    const good = artifact(name, 'win32');
    assert.equal(await validateArtifact(good, WINDOWS), good.path);
    await assert.rejects(validateArtifact({ ...good, sha256: '0'.repeat(64) }, WINDOWS),
      refusedAs('digest_mismatch'));
  }
  for (const name of ['engine', 'engine.cmd', 'engine.bat', 'engine.ps1', 'engine.js', 'engine.exe.txt']) {
    await assert.rejects(validateArtifact(artifact(name, 'win32'), WINDOWS),
      refusedAs('not_executable'), name);
  }
  const target = path.join(ROOT, 'target');
  fs.mkdirSync(target);
  const link = path.join(ROOT, 'link.exe');
  fs.symlinkSync(target, link, 'junction');
  await assert.rejects(validateArtifact({ ...artifact('spare.exe', 'win32'), path: link }, WINDOWS),
    refusedAs('not_regular_file'));
});

test('elsewhere the .exe name does not replace the execute bit', async () => {
  await assert.rejects(validateArtifact(artifact('posix.exe', 'linux'), { platform: 'linux', arch: 'x64' }),
    refusedAs('not_executable'));
});

test('a final link is refused with and without the no-follow flag', () => {
  const file = path.join(ROOT, 'context.json');
  fs.writeFileSync(file, '{}');
  const link = path.join(ROOT, 'context-link.json');
  // Creating a file link needs a privilege on Windows, a junction does not.
  fs.symlinkSync(process.platform === 'win32' ? ROOT : file, link, 'junction');
  for (const route of [[], [null]]) {
    const handle = openUnlinked(file, ...route);
    try { assert.equal(fs.readFileSync(handle, 'utf8'), '{}'); } finally { fs.closeSync(handle); }
    assert.throws(() => openUnlinked(link, ...route));
  }
});

test('configured roots are separated the way this system separates paths', () => {
  const two = [path.join(ROOT, 'one'), path.join(ROOT, 'two')];
  assert.deepEqual(configuredRoots({ AIGENTRY_MCP_PROJECT_ROOT: two[0] }), [two[0]]);
  assert.deepEqual(configuredRoots({ AIGENTRY_MCP_PROJECT_ROOTS: two.join(path.delimiter) }), two);
});

test('a diagnostic masks an absolute path of either shape', () => {
  for (const [shape, text] of [
    ['posix', "open '/srv/someone/data/journal.ndjson'"],
    ['drive', "open 'C:\\data\\someone\\journal.ndjson'"],
    ['share', "open '\\\\host\\someone\\journal.ndjson'"]
  ]) {
    const masked = mask(text, {});
    assert.ok(!masked.includes('someone') && !masked.includes('journal'), `${shape}: ${masked}`);
    assert.match(masked, /^open '/, shape);
  }
});
