'use strict';

// `aigentry runtime <op> --sha256 HEX`: the one opt-in route to the local engine.
//
// All of the behaviour lives in runtime/adapter/cli.mjs: the list of allowed operations, the
// single JSON payload on stdin, the fixed package-local engine path and the mandatory digest.
// This file hands over the arguments and the package root and adds no detail of its own. The
// adapter is an ESM unit owned elsewhere, so it is imported only when the verb runs: requiring
// this module must start nothing.

const path = require('path');
const { pathToFileURL } = require('url');

const { EXIT } = require('./registry');
const { reasonOf } = require('./reason');

/**
 * This package's own root. Deliberately not `rt.metaRoot`: the engine path is fixed and
 * package-local by construction, and no flag, environment variable, PATH lookup or injected
 * runtime may redirect it.
 */
const PACKAGE_ROOT = path.resolve(__dirname, '..');

/** The adapter route as a file URL, so Windows paths import cleanly. */
const ADAPTER_URL = pathToFileURL(path.join(PACKAGE_ROOT, 'runtime', 'adapter', 'cli.mjs')).href;

/**
 * @param {object} rt injectable runtime (lib/commands.js createRuntime)
 * @param {{rest:string[]}} parsed the arguments after the verb, untouched
 * @returns {Promise<number>} 0 result · 1 failure · 2 usage or malformed input · 130 interrupted
 */
async function run(rt, parsed) {
  let runRuntimeVerb;
  try {
    ({ runRuntimeVerb } = await import(ADAPTER_URL));
  } catch (error) {
    rt.err(`  aigentry runtime: ${reasonOf(error, 'route unavailable')}\n`);
    return EXIT.FAILED;
  }
  return runRuntimeVerb({
    args: parsed.rest,
    metaRoot: PACKAGE_ROOT,
    stdout: { write: rt.out },
    stderr: { write: rt.err },
    prefix: 'aigentry'
  });
}

module.exports = { run };
