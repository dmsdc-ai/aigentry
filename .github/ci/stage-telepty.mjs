#!/usr/bin/env node
// Stage the compat fixture root for one CI job, with the telepty files the repository withholds.
//
// Usage: node .github/ci/stage-telepty.mjs <fixture-root> <destination>
//
// WHY. Three compat suites read files of the released telepty 0.11.4 package. Whether those
// bytes may be committed is an open question of their owner, so they are not in the tree and
// the suites could not run. The package is public, so CI reads it from the registry instead.
//
// WHAT IT GUARANTEES.
//   * One fixed address and one fixed SHA-512. The archive is checked before it is unpacked;
//     anything else is refused.
//   * Nothing is installed: no dependency is fetched and no package script can run.
//   * Only the files the suites read are kept.
//   * The destination must be outside the checkout, so the withheld bytes cannot be committed.
//     Folders are compared by what they are on disk, so a link or another spelling is found too.
//   * It is there whole or not at all, and nothing else is left beside it.
//   * It downloads in CI only. A local run points AIGENTRY_PTY_FIXTURE at a telepty root instead.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EXIT_OUTSIDE_REPO, repoRoot, resolveInRepo } from './repo-path.mjs';

// The checkout this script lies in, wherever it was started from.
const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export const PACKAGE = {
  name: '@dmsdc-ai/aigentry-telepty',
  version: '0.11.4',
  url: 'https://registry.npmjs.org/@dmsdc-ai/aigentry-telepty/-/aigentry-telepty-0.11.4.tgz',
  integrity: 'sha512-dFJqLjMAPoBP0Ymo9s9+1wpunBT9BbR/pzmvH5qIgvuza4flYF2BctNWOUMk4R1c5aXvthWEMW6JERIYkqwY7Q==',
};

// Two roots, because the suites read them as two: `pty` through its own variable, `ptymcp`
// beside the other surfaces. The MCP cases assert that the server cannot be loaded from here,
// so it is staged alone, without the sources and dependencies it would import.
export const FILES = {
  pty: ['package.json', 'src/bin-ownership.js', 'src/routes/coordination.js'],
  ptymcp: ['package.json', 'mcp-server/index.mjs'],
};

export const integrityOf = (bytes) => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

/** The archive's bytes. A dropped connection is retried; the check on the bytes is not here. */
export async function download(url, { attempts = 3, get = fetch } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await get(url, { redirect: 'error', signal: AbortSignal.timeout(60_000) });
      if (!response.ok) throw new Error(`the registry answered ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (attempt >= attempts) throw new Error(`${url}: ${error.message} (${attempt} attempts)`);
    }
  }
}

/**
 * Copy `source` to `dest` and add the withheld files out of `archive`. Offline. Everything is made
 * in one folder beside `dest`, and the finished tree gets its name last.
 */
export function stage({ source, dest, archive, integrity = PACKAGE.integrity }) {
  const found = integrityOf(archive);
  if (found !== integrity) {
    throw new Error(`the archive is not the pinned one: expected ${integrity}, found ${found}`);
  }
  const partial = fs.mkdtempSync(`${dest}.partial-`);
  const unpacked = path.join(partial, 'archive');
  const tree = path.join(partial, 'tree');
  try {
    fs.mkdirSync(unpacked);
    fs.writeFileSync(path.join(unpacked, 'package.tgz'), archive);
    const wanted = [...new Set(Object.values(FILES).flat())];
    // Relative names and a working directory, not an absolute archive path: GNU tar reads the
    // colon of a Windows drive letter as a remote host.
    const tar = spawnSync('tar', ['-xzf', 'package.tgz', ...wanted.map((f) => `package/${f}`)],
      { cwd: unpacked, encoding: 'utf8' });
    if (tar.error) throw new Error(`tar could not start: ${tar.error.message}`);
    if (tar.status !== 0) throw new Error(`the archive lacks a file the suites read: ${tar.stderr.trim()}`);

    const manifest = JSON.parse(fs.readFileSync(path.join(unpacked, 'package', 'package.json'), 'utf8'));
    if (manifest.name !== PACKAGE.name || manifest.version !== PACKAGE.version) {
      throw new Error(`the archive holds ${manifest.name} ${manifest.version}, not ${PACKAGE.name} ${PACKAGE.version}`);
    }
    for (const file of wanted) {
      if (!fs.lstatSync(path.join(unpacked, 'package', file)).isFile()) throw new Error(`${file} is not a regular file in the archive`);
    }
    fs.cpSync(source, tree, { recursive: true, errorOnExist: true, force: false });
    for (const [root, files] of Object.entries(FILES)) {
      for (const file of files) {
        const to = path.join(tree, root, file);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(path.join(unpacked, 'package', file), to);
      }
    }
    fs.renameSync(tree, dest);
  } finally {
    fs.rmSync(partial, { recursive: true, force: true });
  }
}

/**
 * The destination as a real path, or the sentence that refuses it. Outside means outside both: the
 * checkout this script lies in, and `root`, the one the caller names. Reads only.
 */
export function destination(arg, root = repoRoot()) {
  const wanted = path.resolve(arg);
  let parent;
  try {
    parent = fs.realpathSync.native(path.dirname(wanted));
  } catch {
    return { ok: false, reason: `the directory that would hold ${arg} does not exist` };
  }
  const at = path.join(parent, path.basename(wanted));
  // Not existsSync: it says no to a dead link, and a copy would then follow that link.
  if (fs.lstatSync(at, { throwIfNoEntry: false })) {
    return { ok: false, reason: `${arg} already exists: refusing to stage over it` };
  }
  const checkouts = [CHECKOUT, root].map((folder) => fs.statSync(folder, { bigint: true }));
  for (let folder = parent; ; folder = path.dirname(folder)) {
    const { dev, ino } = fs.statSync(folder, { bigint: true });
    if (checkouts.some((checkout) => checkout.dev === dev && checkout.ino === ino)) {
      return { ok: false, reason: `${arg} is inside the checkout: the withheld files must stay out of it` };
    }
    if (folder === path.dirname(folder)) return { ok: true, path: at };
  }
}

export async function cli(argv, { root = repoRoot(), get, inCi = process.env.CI === 'true' } = {}) {
  if (argv.length !== 2) {
    console.error('usage: stage-telepty.mjs <fixture-root> <destination>');
    return 2;
  }
  if (!inCi) {
    console.error('stage-telepty: downloads are for CI only (CI=true); point AIGENTRY_PTY_FIXTURE at a telepty root instead');
    return 1;
  }
  const source = resolveInRepo(argv[0], root, { kind: 'directory' });
  const dest = source.ok ? destination(argv[1], root) : source;
  if (!dest.ok) {
    console.error(`stage-telepty: ${dest.reason}`);
    return EXIT_OUTSIDE_REPO;
  }
  try {
    const archive = await download(PACKAGE.url, { get });
    // The download takes time, so the place is judged again right before the first write.
    const still = destination(argv[1], root);
    if (still.path !== dest.path) throw new Error(still.reason ?? `${argv[1]} moved during the download`);
    stage({ source: source.path, dest: dest.path, archive });
  } catch (error) {
    console.error(`::error::stage-telepty: ${error.message}`);
    return 1;
  }
  console.log(`staged ${dest.path} with ${PACKAGE.name} ${PACKAGE.version}, ${PACKAGE.integrity}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await cli(process.argv.slice(2));
}
