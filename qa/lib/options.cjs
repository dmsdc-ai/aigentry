'use strict';
/**
 * Command line parsing for the browser QA harness. No dependencies.
 * Every default is printable, so a run can be reproduced from the report header.
 */
const path = require('node:path');
const { PreflightError } = require('./errors.cjs');

const PROFILE_IDS = ['desktop', 'phone'];

const USAGE = `aigentry v4 browser QA harness

  node qa/browser-qa.cjs [options]

  --app <dir>          target app root (default: current directory)
  --server <relpath>   server entry (default: apps/server/main.mjs)
  --web <relpath>      static entry, existence check only (default: apps/web/index.html)
  --port <number>      backend port (default: an ephemeral free loopback port)
  --data <dir>         private data root (default: <run dir>/data, created 0700)
  --out <dir>          artifact root (default: <cwd>/tmp)
  --profiles <list>    desktop,phone (default: both)
  --chrome <path>      browser executable (default: $CHROME)
  --playwright <dir>   directory to resolve require('playwright') from
  --timeout <ms>       per-step timeout (default: 15000)
  --headed             run the browser headed
  --keep               keep the data root after the run
  --json               print the machine-readable summary to stdout
  --help               this text

Exit codes: 0 all checks passed, 1 at least one check failed,
            2 harness preflight blocked, 3 backend absent or unstartable,
            4 internal harness error.
`;

const FLAGS = new Set(['headed', 'keep', 'json', 'help']);
const VALUES = new Set(['app', 'server', 'web', 'port', 'data', 'out', 'profiles', 'chrome', 'playwright', 'timeout']);

function parse(argv) {
  const raw = {};
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (!token.startsWith('--')) throw new PreflightError(`Unexpected argument: ${token}`, ['Run with --help for usage']);
    const [name, inline] = splitToken(token.slice(2));
    if (FLAGS.has(name)) {
      raw[name] = true;
      continue;
    }
    if (!VALUES.has(name)) throw new PreflightError(`Unknown option: --${name}`, ['Run with --help for usage']);
    const value = inline !== null ? inline : argv[++index];
    if (value === undefined) throw new PreflightError(`Option --${name} needs a value`, ['Run with --help for usage']);
    raw[name] = value;
  }
  return raw;
}

function splitToken(token) {
  const eq = token.indexOf('=');
  return eq < 0 ? [token, null] : [token.slice(0, eq), token.slice(eq + 1)];
}

function positiveInteger(value, name) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new PreflightError(`--${name} must be a positive integer, got ${value}`);
  return parsed;
}

/** @returns {object} fully resolved, absolute options */
function resolveOptions(argv, env, cwd) {
  const raw = parse(argv);
  if (raw.help) return { help: true, usage: USAGE };

  const profiles = (raw.profiles || PROFILE_IDS.join(',')).split(',').map(part => part.trim()).filter(Boolean);
  for (const id of profiles) {
    if (!PROFILE_IDS.includes(id)) throw new PreflightError(`Unknown profile '${id}'`, [`Known profiles: ${PROFILE_IDS.join(', ')}`]);
  }

  return {
    help: false,
    usage: USAGE,
    appDir: path.resolve(cwd, raw.app || cwd),
    serverRel: raw.server || 'apps/server/main.mjs',
    webRel: raw.web || 'apps/web/index.html',
    port: raw.port === undefined ? null : positiveInteger(raw.port, 'port'),
    dataDir: raw.data ? path.resolve(cwd, raw.data) : null,
    outDir: path.resolve(cwd, raw.out || path.join(cwd, 'tmp')),
    profiles,
    chrome: raw.chrome || env.CHROME || null,
    chromeSource: raw.chrome ? '--chrome' : env.CHROME ? '$CHROME' : null,
    playwrightDir: raw.playwright ? path.resolve(cwd, raw.playwright) : env.PLAYWRIGHT_DIR || null,
    timeoutMs: raw.timeout === undefined ? 15000 : positiveInteger(raw.timeout, 'timeout'),
    headed: raw.headed === true,
    keepData: raw.keep === true,
    json: raw.json === true,
  };
}

module.exports = { resolveOptions, USAGE, PROFILE_IDS };
