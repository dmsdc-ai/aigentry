'use strict';

// The terminal observation behind `aigentry status --terminal`. Nothing is implemented here:
// the observation itself lives in modules/terminals/hosts.mjs, an ESM unit owned elsewhere,
// imported only when the flag is actually passed.

const path = require('node:path');
const { pathToFileURL } = require('node:url');

/** Package-local by construction. */
const HOSTS_URL = pathToFileURL(path.join(__dirname, '..', 'modules', 'terminals', 'hosts.mjs')).href;

/**
 * @returns {Promise<{family:string, confidence:string, origin:string, foreground:boolean}>}
 * @throws when the observation module is not part of this installation
 */
async function observe() {
  const { terminalObservation } = await import(HOSTS_URL);
  return terminalObservation('cli');
}

module.exports = { observe };
