'use strict';

// `aigentry serve --data DIR --port N` runs the local UI in the foreground.
//
// `aigentry start` is a different verb: it starts a service. The name of this one is written
// once, in lib/registry.js, and reaches this file as `parsed.verb`.
//
// The runtime is started by `runStartForeground` in modules/installer/index.mjs, with an argv
// array and no shell. The data directory is never printed, in either output mode.

const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { EXIT } = require('./registry');

const META_ROOT = path.resolve(__dirname, '..');
// A whole literal path.join() call: the packaging test reads this path statically.
const INSTALLER_URL = pathToFileURL(path.join(META_ROOT, 'modules', 'installer', 'index.mjs')).href;

const FLAGS = Object.freeze({ '--json': 'json', '--dry-run': 'dryRun', '--force': 'force' });
const VALUES = Object.freeze({ '--data': 'data', '--port': 'port' });
const PORT = /^[1-9][0-9]{3,4}$/;

/** Printed in place of the data directory. */
const DATA = '<dir>';

/** @returns {{data?:string, port?:string, json?:boolean, dryRun?:boolean, force?:boolean, usage?:string}} */
function parseServeArgs(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const eq = a.indexOf('=');
    const name = eq === -1 ? a : a.slice(0, eq);
    if (Object.hasOwn(FLAGS, name)) {
      if (eq !== -1) return { usage: `${name} takes no value` };
      options[FLAGS[name]] = true;
    } else if (Object.hasOwn(VALUES, name)) {
      if (options[VALUES[name]] !== undefined) return { usage: `${name} was given more than once` };
      const value = eq === -1 ? args[++i] : a.slice(eq + 1);
      if (value === undefined || value === '') return { usage: `${name} requires a value` };
      options[VALUES[name]] = value;
    } else {
      // Named only when it looks like an option: anything else could be a path.
      return { usage: /^--?[A-Za-z][A-Za-z-]*$/.test(name) ? `unknown option ${name}` : 'unknown option' };
    }
  }
  return options;
}

/** The outcome as data. Same keys as the start receipt, with no path outside the package. */
function receipt({ result, preflight }, runtimePath) {
  return {
    schema: 'aigentry.start/v1',
    started: result.started,
    entry: runtimePath,
    data: DATA,
    port: result.port,
    argv: [runtimePath, '--data', DATA, '--port', String(result.port)],
    exit: { code: result.code, signal: result.signal },
    preflight: {
      schema: preflight.schema,
      verdict: preflight.verdict,
      exitCode: preflight.exitCode,
      blocking: preflight.blocking,
      inconclusive: preflight.inconclusive,
      checks: preflight.checks.map(({ id, state, blocking }) => ({ id, state, blocking }))
    }
  };
}

/** @returns {Promise<number>} exit code: 0 ok · 1 failed · 2 usage */
async function run(rt, parsed) {
  const verb = parsed.verb;
  const options = parseServeArgs(parsed.rest);
  const usage = `  Usage: aigentry ${verb} --data DIR --port N [--dry-run] [--force] [--json]\n`;
  if (options.usage) {
    rt.err(`  aigentry ${verb}: ${options.usage}\n${usage}`);
    return EXIT.USAGE;
  }
  if (!options.data || !options.port) {
    rt.err(`  aigentry ${verb}: --data DIR and --port N are both required\n${usage}`);
    return EXIT.USAGE;
  }
  if (!PORT.test(options.port) || Number(options.port) < 1024 || Number(options.port) > 65535) {
    rt.err(`  aigentry ${verb}: --port N must be an integer between 1024 and 65535\n`);
    return EXIT.USAGE;
  }

  let installer;
  try {
    installer = await import(INSTALLER_URL);
  } catch (error) {
    rt.err(`  aigentry ${verb}: the installer module could not be loaded `
      + `(${(error && error.code) || 'import failed'}) — nothing was changed\n`);
    return EXIT.FAILED;
  }

  let outcome;
  try {
    outcome = await installer.runStartForeground({
      packageRoot: META_ROOT,
      data: options.data,
      port: options.port,
      dryRun: Boolean(options.dryRun),
      force: Boolean(options.force)
    }, (reason) => rt.err(`  aigentry ${verb}: ${reason}\n`));
  } catch (error) {
    // `reason` is the installer's own path-free wording. Any other message may hold a path.
    rt.err(`  aigentry ${verb}: ${(error && error.reason)
      || `the local UI runtime could not be started (${(error && error.code) || 'failed'})`}\n`);
    return EXIT.FAILED;
  }
  if (options.json) {
    rt.out(JSON.stringify(receipt(outcome, installer.RUNTIME_PATH), null, 2) + '\n');
  } else {
    rt.out(installer.renderStart({ ...outcome.result, entry: installer.RUNTIME_PATH, data: DATA }));
  }
  return outcome.exitCode;
}

module.exports = { parseServeArgs, run };
