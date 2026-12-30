'use strict';

// `aigentry peer <enqueue|status|once|serve|retained> --dir DIR` — one device-sync peer
// operation. The argv grammar, the two usage lines, the single refusal diagnostic and the
// exit codes (0 ok · 1 refused · 2 usage · 75 publication uncertain) are pinned by its cases.
//
// Nothing is implemented here. The operation lives in modules/sync/device-cli.mjs, an ESM
// unit owned elsewhere, imported only when the verb runs. A failure is reported as one
// stable word: the module's own message may embed a path or a record body, and this verb
// prints neither.

const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { EXIT } = require('./registry');

/** Package-local by construction; no flag or environment variable redirects it. */
const PEER_URL = pathToFileURL(path.join(__dirname, '..', 'modules', 'sync', 'device-cli.mjs')).href;

const OPERATIONS = Object.freeze(['enqueue', 'status', 'once', 'serve', 'retained']);

/** Exit code for "the write was attempted but its publication could not be confirmed". */
const EXIT_UNCERTAIN = 75;

/**
 * @param {object} rt injectable runtime
 * @param {{rest:string[]}} parsed argv after the verb, untouched
 * @returns {Promise<number>} exit code
 */
async function run(rt, parsed) {
  const rest = parsed.rest;
  if (rest.length !== 3 || !OPERATIONS.includes(rest[0]) || rest[1] !== '--dir' || !path.isAbsolute(rest[2])) {
    rt.err(rest[0] === 'retained'
      ? '  Usage: aigentry peer retained --dir DIR\n'
      : '  Usage: aigentry peer <enqueue|status|once|serve> --dir DIR\n');
    return EXIT.USAGE;
  }
  try {
    const { runPeer } = await import(PEER_URL);
    if (await runPeer(rest[0], rest[2]) === 'uncertain') {
      rt.err('aigentry peer: publication uncertain\n');
      return EXIT_UNCERTAIN;
    }
    return EXIT.OK;
  } catch {
    rt.err('  aigentry peer: operation refused\n');
    return EXIT.FAILED;
  }
}

module.exports = { run, OPERATIONS, EXIT_UNCERTAIN };
