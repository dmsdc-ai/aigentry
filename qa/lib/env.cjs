'use strict';
/**
 * Preflight: everything the harness needs before it is allowed to claim it
 * observed anything. Each failure names what is missing and what would fix it,
 * and nothing here installs, downloads or relaxes a restriction.
 */
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { PreflightError } = require('./errors.cjs');

/**
 * Load the injected Playwright. The harness never installs it: either it is
 * resolvable from this file, from --playwright <dir>, or from NODE_PATH.
 * @returns {{playwright: object, from: string, version: string|null}}
 */
function loadPlaywright(playwrightDir) {
  const attempts = [];
  const bases = [];
  if (playwrightDir) bases.push(path.join(playwrightDir, 'noop.cjs'));
  bases.push(__filename);
  bases.push(path.join(process.cwd(), 'noop.cjs'));

  for (const base of bases) {
    try {
      const requireFrom = createRequire(base);
      const resolved = requireFrom.resolve('playwright');
      return { playwright: requireFrom('playwright'), from: resolved, version: packageVersion(resolved) };
    } catch (error) {
      attempts.push(`${path.dirname(base)}: ${error.code || error.name} ${error.message.split('\n')[0]}`);
    }
  }
  throw new PreflightError('Playwright is not resolvable: require(\'playwright\') failed', [
    'Playwright is expected to be injected by the runner, not installed by this harness',
    'Point the harness at an existing install with --playwright <dir containing node_modules>',
    'or export NODE_PATH=<dir containing node_modules>',
    ...attempts.map(line => `tried ${line}`),
  ]);
}

function packageVersion(resolvedEntry) {
  let dir = path.dirname(resolvedEntry);
  for (let depth = 0; depth < 5; depth++) {
    const manifest = path.join(dir, 'package.json');
    if (fs.existsSync(manifest)) {
      try {
        return JSON.parse(fs.readFileSync(manifest, 'utf8')).version || null;
      } catch (error) {
        return null;
      }
    }
    dir = path.dirname(dir);
  }
  return null;
}

/**
 * The browser executable. The contract is explicit: the Chrome binary comes
 * from process.env.CHROME, so a missing or non-executable path is a blocked
 * preflight, never a silently downloaded browser.
 */
function resolveBrowserExecutable(chromePath, source) {
  if (!chromePath) {
    throw new PreflightError('No browser executable: $CHROME is not set', [
      'export CHROME=/absolute/path/to/Chromium-or-Chrome binary',
      'or pass --chrome /absolute/path',
      'This harness never downloads a browser',
    ]);
  }
  if (!path.isAbsolute(chromePath)) {
    throw new PreflightError(`Browser executable from ${source} must be an absolute path, got '${chromePath}'`);
  }
  const stat = fs.statSync(chromePath, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) {
    throw new PreflightError(`Browser executable from ${source} is not a file: ${chromePath}`, [
      'On macOS point at the binary inside the bundle, e.g. .../Google Chrome.app/Contents/MacOS/Google Chrome',
    ]);
  }
  try {
    fs.accessSync(chromePath, fs.constants.X_OK);
  } catch (error) {
    throw new PreflightError(`Browser executable from ${source} is not executable: ${chromePath}`);
  }
  return chromePath;
}

/**
 * Inspect the target app. An absent backend is the expected case on a machine
 * where only the design snapshot is staged, so it is reported as a blocked
 * preflight with the exact paths that were looked for.
 */
function inspectTarget(appDir, serverRel, webRel) {
  const serverEntry = path.resolve(appDir, serverRel);
  const webEntry = path.resolve(appDir, webRel);
  const missing = [];
  if (!isFile(serverEntry)) missing.push(serverEntry);
  if (!isFile(webEntry)) missing.push(webEntry);
  return { appDir, serverEntry, webEntry, missing };
}

function isFile(target) {
  const stat = fs.statSync(target, { throwIfNoEntry: false });
  return Boolean(stat && stat.isFile());
}

/**
 * Create the ephemeral private data root for one run: owner-only 0700, empty,
 * and reachable without crossing a symlink, which is what the task store
 * demands of its root's parent chain.
 */
function createDataRoot(dataDir) {
  const parent = path.dirname(dataDir);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const realParent = fs.realpathSync.native(parent);
  if (realParent !== parent) {
    throw new PreflightError(`Data root parent is reached through a symlink: ${parent} -> ${realParent}`, [
      `Pass --data ${path.join(realParent, path.basename(dataDir))}`,
      'The task store refuses a root whose parent chain is not its own realpath',
    ]);
  }
  if (fs.existsSync(dataDir)) {
    throw new PreflightError(`Data root already exists: ${dataDir}`, [
      'Each run needs an isolated, empty data root so no earlier state can be mistaken for a result',
      'Pass --data <fresh absolute path>',
    ]);
  }
  fs.mkdirSync(dataDir, { mode: 0o700 });
  fs.chmodSync(dataDir, 0o700);
  return dataDir;
}

function removeDataRoot(dataDir) {
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
    return true;
  } catch (error) {
    return false;
  }
}

module.exports = { loadPlaywright, resolveBrowserExecutable, inspectTarget, createDataRoot, removeDataRoot };
