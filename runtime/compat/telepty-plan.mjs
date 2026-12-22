// telepty-plan.mjs — the telepty plan surface, as the compat package sees it
//
// Offline transition planner: given a Telepty package manifest, describe what
// Aigentry would show for it. Pure and read-only — it never executes a command,
// renames a package or bin, touches a registry, a network or a daemon. The
// `actions` list is always empty in this phase; `blocked` carries display-only
// reasons.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PRODUCT = 'Telepty';
export const COMMAND = 'telepty';
export const PACKAGE_NAME = '@dmsdc-ai/aigentry-telepty';

// The exact bin map the planner supports. Anything missing, foreign or renamed
// (including the MCP entry and the two installer aliases) is refused.
export const EXPECTED_BINS = Object.freeze({
  'aigentry-telepty': 'install.js',
  telepty: 'cli.js',
  'telepty-install': 'install.js',
  'telepty-mcp': 'mcp-server/index.mjs'
});

function binReasons(bin) {
  if (!bin || typeof bin !== 'object' || Array.isArray(bin)) {
    return ['manifest declares no usable bin map; refusing to assume one'];
  }
  const reasons = [];
  for (const [name, target] of Object.entries(EXPECTED_BINS)) {
    if (!Object.hasOwn(bin, name)) reasons.push(`missing bin "${name}"`);
    else if (bin[name] !== target) {
      reasons.push(`bin "${name}" maps to "${bin[name]}" instead of "${target}"`);
    }
  }
  for (const name of Object.keys(bin)) {
    if (!Object.hasOwn(EXPECTED_BINS, name)) reasons.push(`unexpected bin "${name}"`);
  }
  return reasons;
}

/**
 * @param {object} manifest parsed package.json
 * @param {{requestRename?: boolean}} [options]
 * @returns {{product:string,command:string,packageName:string,bins:object,actions:[],blocked:string[]}}
 */
export function planTelepty(manifest, options = {}) {
  const source = manifest && typeof manifest === 'object' ? manifest : {};
  const packageName = typeof source.name === 'string' ? source.name : '';
  const bin = source.bin;
  const hasBinMap = Boolean(bin) && typeof bin === 'object' && !Array.isArray(bin);

  const blocked = [];
  if (packageName !== PACKAGE_NAME) {
    blocked.push(
      `unsupported package "${packageName || '(unnamed)'}": expected "${PACKAGE_NAME}"`
    );
  }
  blocked.push(...binReasons(bin));
  if (options && options.requestRename === true) {
    blocked.push('rename requested, but renaming the package or its bins is not supported');
  }

  return {
    product: PRODUCT,
    command: COMMAND,
    packageName,
    // Exact original bin object (a copy, so the plan cannot mutate the input),
    // never an invented fallback.
    bins: hasBinMap ? { ...bin } : {},
    actions: [],
    blocked
  };
}

export default planTelepty;

// --------------------------------------------------------------------------
// Read-only preview CLI: node telepty-plan.mjs /absolute/path/to/package.json
// Reads that one file, prints the plan as JSON. No other effect.
// --------------------------------------------------------------------------

const USAGE = 'usage: node telepty-plan.mjs /absolute/path/to/package.json\n';

// Diagnostics stay categorical: the caller's path, argument text and manifest
// content are never echoed back, so nothing private leaks into the output.
function fail(code, message) {
  process.stderr.write(message);
  return code;
}

function main(argv) {
  if (argv.length !== 1) return fail(2, `exactly one argument is required\n${USAGE}`);
  const [manifestPath] = argv;
  if (manifestPath.startsWith('-')) return fail(2, `unknown option\n${USAGE}`);
  if (!path.isAbsolute(manifestPath)) {
    return fail(2, `an absolute manifest path is required\n${USAGE}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    const category = err.code === 'ENOENT' ? 'cannot read manifest' : 'cannot parse manifest';
    return fail(1, `${category} (${err.code || 'invalid JSON'})\n`);
  }
  process.stdout.write(JSON.stringify(planTelepty(manifest), null, 2) + '\n');
  return 0;
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) process.exitCode = main(process.argv.slice(2));

