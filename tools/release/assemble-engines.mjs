#!/usr/bin/env node
// Puts the four built engines into the package tree, with the manifest that names them.
//
//   record <host> <binary> <image>    on a build leg: check the file, publish its digest
//   assemble <download-dir> <root>    once: place all four, write the manifest, then the marker
//
// The digest in the manifest is the one the BUILD leg published as a job output. The bytes
// that came back from artifact storage are compared with it; a digest computed here from
// the downloaded copy would agree with itself whatever had happened to the file.
//
// The manifest's schema, its file name, the marker's path and the parser belong to the
// engine reader that ships in the package. They are read from the tree being packed, and a
// tree without that reader is refused: its engines could be packed but never found.
import { createHash } from 'node:crypto';
import {
  appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { repoRoot, resolveInRepo } from '../../.github/ci/repo-path.mjs';

export const READER = 'modules/sync/engines-manifest.mjs';
export const GLIBC_FLOOR = '2.35';

export const TARGETS = Object.freeze([
  { platform: 'darwin', arch: 'arm64', target: 'aarch64-apple-darwin' },
  { platform: 'linux', arch: 'x64', target: 'x86_64-unknown-linux-gnu', libc: GLIBC_FLOOR },
  { platform: 'linux', arch: 'arm64', target: 'aarch64-unknown-linux-gnu', libc: GLIBC_FLOOR },
  { platform: 'win32', arch: 'x64', target: 'x86_64-pc-windows-msvc' },
].map((t) => Object.freeze({
  ...t,
  host: `${t.platform}-${t.arch}`,
  file: t.platform === 'win32' ? 'aigentry-runtime.exe' : 'aigentry-runtime',
})));

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** The host an executable is for, read from its own header; null when it is none of the four. */
export function hostOf(bytes) {
  if (bytes.length < 64) return null;
  if (bytes.readUInt32LE(0) === 0xfeedfacf) {
    return bytes.readUInt32LE(4) === 0x0100000c ? 'darwin-arm64' : null;
  }
  if (bytes.readUInt32BE(0) === 0x7f454c46) {
    if (bytes[4] !== 2 || bytes[5] !== 1) return null;
    return { 0x3e: 'linux-x64', 0xb7: 'linux-arm64' }[bytes.readUInt16LE(18)] ?? null;
  }
  if (bytes.readUInt16LE(0) === 0x5a4d) {
    const pe = bytes.readUInt32LE(0x3c);
    if (pe + 6 > bytes.length || bytes.readUInt32LE(pe) !== 0x4550) return null;
    return bytes.readUInt16LE(pe + 4) === 0x8664 ? 'win32-x64' : null;
  }
  return null;
}

/** A home directory names the person or the machine that built a file. */
export const HOME_DIRECTORY = /(\/Users\/|\/home\/|[A-Za-z]:\\+Users\\+)[\w.-]+/;

/** The folders of this machine that a build could have written into an engine, with / and with \. */
export function buildFolders(env) {
  return ['HOME', 'USERPROFILE', 'CARGO_HOME', 'GITHUB_WORKSPACE', 'RUNNER_TEMP']
    .map((name) => env[name] ?? '')
    .filter((folder) => folder.length > 3)
    .flatMap((folder) => [folder.replaceAll('\\', '/'), folder.replaceAll('/', '\\')]);
}

/** Why this file may not ship as the engine for `host`; an empty list when it may. */
export function engineProblems(host, bytes, folders = []) {
  const actual = hostOf(bytes);
  if (actual !== host) return [`the file is an executable for ${actual ?? 'no supported host'}, not for ${host}`];
  const text = bytes.toString('latin1');
  const problems = [];
  if (host.startsWith('linux-')) {
    const [major, minor] = GLIBC_FLOOR.split('.').map(Number);
    const newer = [...text.matchAll(/GLIBC_(\d+)\.(\d+)/g)]
      .filter((m) => Number(m[1]) > major || (Number(m[1]) === major && Number(m[2]) > minor));
    if (newer.length) problems.push(`the engine needs ${newer[0][0]}, above the declared floor ${GLIBC_FLOOR}`);
  }
  const cpp = host === 'win32-x64' && /(?:vcruntime|msvcp|concrt)\d+\w*\.dll/i.exec(text);
  if (cpp) problems.push(`the engine loads ${cpp[0]}, a Visual C++ library that a clean Windows does not have`);
  const folder = HOME_DIRECTORY.exec(text)?.[0] ?? folders.find((name) => text.includes(name));
  if (folder) problems.push(`the engine holds a folder of the machine that built it: ${folder}`);
  return problems;
}

/** The build legs' outputs: {"<host>": "<sha256> <build image>"}, all four or a refusal. */
export function readBuilds(json) {
  const raw = JSON.parse(json);
  return new Map(TARGETS.map(({ host }) => {
    const m = /^([0-9a-f]{64}) ([a-z0-9.-]+)$/.exec(raw[host] ?? '');
    if (!m) throw new Error(`the ${host} build published no digest; the package carries all four engines or is not built`);
    return [host, { sha256: m[1], image: m[2] }];
  }));
}

export async function loadReader(root) {
  const file = path.join(root, READER);
  if (!existsSync(file)) {
    throw new Error(`${READER} is not in the tree: the engines would be packed and never found by the product`);
  }
  const reader = await import(pathToFileURL(file).href);
  if (!/^[\w.-]+$/.test(reader.MANIFEST_FILE ?? '')
    || !/^runtime\/[\w.-]+$/.test(reader.PACKAGED_MARKER ?? '')
    || typeof reader.MANIFEST_SCHEMA !== 'string'
    || typeof reader.parseEnginesManifest !== 'function') {
    throw new Error(`${READER} must export MANIFEST_SCHEMA, MANIFEST_FILE, PACKAGED_MARKER and parseEnginesManifest`);
  }
  return reader;
}

/** Check every engine before the first write, so a refusal leaves the tree as it was. */
export async function assemble({ downloads, root, builds, toolchain, builtAt }) {
  const reader = await loadReader(root);
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const enginesDir = path.join(root, 'runtime', 'engines');

  const checked = TARGETS.map((t) => {
    const from = path.join(downloads, `release-engine-${t.host}`, t.file);
    const bytes = readFileSync(from);
    const { sha256: declared, image } = builds.get(t.host);
    if (sha256(bytes) !== declared) {
      throw new Error(`${t.host}: the downloaded engine is not the file its build leg digested`);
    }
    const problems = engineProblems(t.host, bytes);
    if (problems.length) throw new Error(`${t.host}: ${problems.join('; ')}`);
    return {
      from,
      to: path.join(enginesDir, t.host, t.file),
      entry: {
        platform: t.platform,
        arch: t.arch,
        path: `${t.host}/${t.file}`,
        sha256: declared,
        bytes: bytes.length,
        target: t.target,
        toolchain,
        builtOn: image,
        ...(t.libc ? { libc: t.libc } : {}),
        // A matching digest says "the same file", never "from this publisher".
        signed: false,
      },
    };
  });

  const manifest = {
    schema: reader.MANIFEST_SCHEMA,
    pkg: pkg.name,
    version: pkg.version,
    builtAt,
    engines: checked.map((c) => c.entry),
  };
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  const parsed = reader.parseEnginesManifest(text);
  if (parsed?.status !== 'ok') {
    throw new Error(`the shipped reader refuses this manifest: ${parsed?.status} ${parsed?.reason ?? ''}`);
  }

  for (const { from, to } of checked) {
    mkdirSync(path.dirname(to), { recursive: true });
    copyFileSync(from, to);
    chmodSync(to, 0o755); // artifact storage drops the executable bit
  }
  // The marker goes last: it claims the engines are there, so it must never exist without them.
  writeFileSync(path.join(enginesDir, reader.MANIFEST_FILE), text);
  writeFileSync(path.join(root, reader.PACKAGED_MARKER), `${reader.MANIFEST_SCHEMA} ${pkg.version}\n`);
  return manifest;
}

function existing(arg, kind) {
  const found = resolveInRepo(arg, repoRoot(), { kind, alsoAllow: process.env.RUNNER_TEMP });
  if (!found.ok) throw new Error(found.reason);
  return found.path;
}

async function main([mode, ...args]) {
  if (mode === 'record' && args.length === 3) {
    const [host, file, image] = args;
    const bytes = readFileSync(existing(file, 'file'));
    const problems = engineProblems(host, bytes, buildFolders(process.env));
    if (problems.length) throw new Error(`${host}: ${problems.join('; ')}`);
    const line = `${host}=${sha256(bytes)} ${image}\n`;
    process.stdout.write(line);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, line);
    return;
  }
  if (mode === 'assemble' && args.length === 2) {
    const seconds = Number(process.env.SOURCE_COMMIT_SECONDS);
    if (!Number.isSafeInteger(seconds) || seconds <= 0) throw new Error('SOURCE_COMMIT_SECONDS must be the commit time');
    const manifest = await assemble({
      downloads: existing(args[0], 'directory'),
      root: existing(args[1], 'directory'),
      builds: readBuilds(process.env.ENGINE_BUILDS ?? '{}'),
      toolchain: process.env.RUST_TOOLCHAIN,
      builtAt: new Date(seconds * 1000).toISOString().replace('.000Z', 'Z'),
    });
    process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
    return;
  }
  throw new Error('usage: assemble-engines.mjs record <host> <binary> <image> | assemble <download-dir> <root>');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`::error::assemble-engines: ${error.message}`);
    process.exitCode = 1;
  });
}
