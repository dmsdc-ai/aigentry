'use strict';

// `aigentry compat [--json]`: the read-only compatibility report on the installed components.
// Ranges and verdicts belong to shared/contracts; this file only says where to look. It reads
// package.json files, runs nothing and writes nothing.

const path = require('path');

const { EXIT } = require('./registry');
const { reasonOf } = require('./reason');

const PACKAGE_ROOT = path.resolve(__dirname, '..');

/** Loaded on use: requiring lib/ must not depend on shared/. */
function contracts() {
  return require('../shared/contracts/compat.cjs');
}

/** This package and every directory above it, nearest first: Node's own lookup order. */
function bundledRoots() {
  const roots = [];
  for (let dir = PACKAGE_ROOT; ; dir = path.dirname(dir)) {
    roots.push(dir);
    if (dir === path.dirname(dir)) return roots;
  }
}

/**
 * Directories that may hold a separately installed copy, taken from NODE_PATH and from the
 * `bin` directories on PATH. An ancestor of this package is kept on purpose: in a global
 * install it is the one that holds the sibling packages.
 * @param {Object<string,string|undefined>} env
 * @returns {string[]}
 */
function independentRoots(env) {
  const entries = (value) => String(value || '').split(path.delimiter)
    .filter((dir) => path.isAbsolute(dir)).map((dir) => path.resolve(dir));
  const roots = new Set(entries(env.NODE_PATH).map((dir) => path.dirname(dir)));
  for (const dir of entries(env.PATH)) {
    if (path.basename(dir) !== 'bin') continue;
    roots.add(path.join(path.dirname(dir), 'lib'));
    roots.add(path.dirname(dir));
  }
  return [...roots];
}

/** Read the manifest and the installed copies, then evaluate. Throws when the manifest is unusable. */
function buildReport(rt) {
  const compat = contracts();
  const manifest = compat.loadManifest();
  const observed = compat.observeFromDisk(manifest, {
    bundledRoots: bundledRoots(),
    independentRoots: independentRoots(rt.env)
  });
  for (const copies of Object.values(observed)) {
    // One directory found both ways is one copy.
    if (copies.bundled && copies.independent && copies.bundled.root === copies.independent.root) {
      copies.independent = null;
    }
  }
  return compat.evaluate({ manifest, observed, nodeVersion: rt.nodeVersion, platform: rt.platform, arch: rt.arch });
}

/** The report for the installer, or null. The installer reports null as an undecided check. */
function buildReportOrNull(rt) {
  try {
    return buildReport(rt);
  } catch {
    return null;
  }
}

/** @returns {Promise<number>} 0 pass · 1 blocked or unusable manifest · 7 inconclusive */
async function run(rt, parsed) {
  let report;
  try {
    report = buildReport(rt);
  } catch (error) {
    rt.err(`aigentry compat: ${reasonOf(error, 'the component manifest could not be used')}\n`);
    return EXIT.FAILED;
  }
  rt.out(parsed.flags.json ? `${JSON.stringify(report, null, 2)}\n` : contracts().render(report));
  return report.exitCode;
}

module.exports = { PACKAGE_ROOT, buildReport, buildReportOrNull, independentRoots, run };
