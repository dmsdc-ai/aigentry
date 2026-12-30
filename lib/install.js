'use strict';

// `preflight`, `install`, `update` and `rollback`: options, exit code and output only. Every
// decision and every write belongs to modules/installer/index.mjs.
//   * preflight is read-only;
//   * install and update print a plan, and write only with --apply;
//   * rollback reverts the one transaction it is given.
// lib/serve.js uses the same option parser, installer input and error wording.
// Artifacts come from a local directory the caller names. Nothing is downloaded.

const { EXIT, SERVE_VERB, findVerb } = require('./registry');
const { PACKAGE_ROOT, buildReportOrNull, independentRoots } = require('./compat');
const reason = require('./reason');

const OPTIONS = Object.freeze({
  preflight: { flags: ['json'], values: ['prefix', 'artifacts', 'only'] },
  install: { flags: ['json', 'apply', 'force'], values: ['prefix', 'artifacts', 'only'] },
  update: { flags: ['json', 'apply', 'force'], values: ['prefix', 'artifacts', 'only'] },
  rollback: { flags: ['json', 'force', 'list'], values: ['prefix', 'transaction'] },
  [SERVE_VERB]: { flags: ['json', 'dry-run', 'force'], values: ['data', 'port'] }
});

/**
 * Parse one verb's arguments. `--only` may be repeated; anything unknown is a usage error.
 * `--dry-run` becomes `dryRun`.
 * @returns {{options:object}|{usage:string}}
 */
function parseInstallerArgs(verb, args) {
  const spec = OPTIONS[verb];
  const options = { only: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const m = arg.match(/^--([a-z]+(?:-[a-z]+)*)(?:=([^]*))?$/);
    if (!m) return { usage: `${arg.startsWith('-') ? 'unknown option' : 'unexpected argument'} ${arg}` };
    const name = m[1];
    let value = m[2];
    if (spec.flags.includes(name)) {
      if (value !== undefined) return { usage: `--${name} takes no value` };
      options[name.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = true;
      continue;
    }
    if (!spec.values.includes(name)) return { usage: `unknown option --${name}` };
    if (value === undefined) {
      value = args[++i];
      // `--prefix --apply` is a forgotten value, not a directory called --apply.
      if (value !== undefined && value.startsWith('--')) value = undefined;
    }
    if (!value) return { usage: `--${name} requires a value` };
    if (name === 'only') options.only.push(value);
    else options[name] = value;
  }
  return { options };
}

function usageError(rt, verb, message) {
  rt.err(`aigentry ${verb}: ${message}\n  Usage: ${findVerb(verb).usage}\n`);
  return EXIT.USAGE;
}

/** The reason to print for an installer failure. */
const reasonOf = (error) => reason.reasonOf(error, 'the installer stopped without a stated reason');

/** The installer, or null after saying why it could not be loaded. */
async function loadInstaller(rt, verb) {
  try {
    return await import('../modules/installer/index.mjs');
  } catch (error) {
    rt.err(`aigentry ${verb}: ${reason.reasonOf(error, 'the installer module could not be loaded; nothing was changed')}\n`);
    return null;
  }
}

/** What the installer needs to know, from the options and from this package. */
function installerInput(rt, options) {
  return {
    packageRoot: PACKAGE_ROOT,
    prefix: options.prefix,
    artifactRoot: options.artifacts,
    only: options.only.length ? options.only : undefined,
    force: options.force === true,
    compatReport: buildReportOrNull(rt),
    independentRoots: independentRoots(rt.env)
  };
}

/** The first --only name that matches no component. The planner would answer it with an empty plan. */
function unknownComponent(rt, installer, only) {
  const report = only.length ? buildReportOrNull(rt) : null;
  if (!report) return undefined;
  const known = new Set(report.components.map((c) => c.name));
  return only.find((name) => !known.has(name) && !installer.selectsArchivedTerminal([name]));
}

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

function preflight(rt, installer, options) {
  const report = installer.preflight(installerInput(rt, options));
  rt.out(options.json ? json(report) : installer.renderPreflight(report));
  return report.exitCode;
}

function install(rt, installer, options, verb) {
  if (!options.prefix && !installer.selectsArchivedTerminal(options.only)) {
    return usageError(rt, verb, '--prefix DIR is required');
  }
  const outcome = installer.runInstall({
    ...installerInput(rt, options),
    action: verb,
    apply: options.apply === true
  });
  const { action, applied, exitCode, plan, receipt } = outcome;
  if (options.json) {
    rt.out(json({
      schema: installer.RECEIPT_SCHEMA, action, applied, exitCode, plan, receipt, preflight: outcome.preflight
    }));
    return exitCode;
  }
  rt.out(installer.renderPlan(plan, { applied }));
  if (receipt) rt.out(installer.renderReceipt(receipt));
  else if (options.apply && exitCode === EXIT.OK) rt.out('  Nothing to do: no component needed a change.\n\n');
  return exitCode;
}

function rollback(rt, installer, options) {
  if (!options.prefix) return usageError(rt, 'rollback', '--prefix DIR is required');
  if (options.list && options.transaction) return usageError(rt, 'rollback', 'give --list or --transaction ID, not both');
  if (!options.list && !options.transaction) {
    return usageError(rt, 'rollback', '--transaction ID is required (list them with --list)');
  }
  if (options.list) {
    const transactions = installer.listTransactions(options.prefix);
    rt.out(options.json
      ? json({ schema: 'aigentry.rollback/v1', transactions })
      : `\n  aigentry rollback — ${transactions.length} transaction(s) under this prefix\n\n`
        + `${transactions.map((id) => `  ${id}\n`).join('')}\n`);
    return EXIT.OK;
  }
  const receipt = installer.revertTransaction({
    prefix: options.prefix,
    id: options.transaction,
    force: options.force === true
  });
  rt.out(options.json ? json(receipt) : installer.renderRollback(receipt));
  return EXIT.OK;
}

const HANDLERS = Object.freeze({ preflight, install, update: install, rollback });

/** @returns {Promise<number>} exit code; the installer decides it for a plan or a report */
async function run(rt, parsed) {
  const verb = parsed.verb;
  const { options, usage } = parseInstallerArgs(verb, parsed.rest);
  if (usage) return usageError(rt, verb, usage);
  const installer = await loadInstaller(rt, verb);
  if (!installer) return EXIT.FAILED;
  try {
    const unknown = unknownComponent(rt, installer, options.only);
    if (unknown) return usageError(rt, verb, `--only ${unknown} is not a component of this package`);
    return HANDLERS[verb](rt, installer, options, verb);
  } catch (error) {
    rt.err(`aigentry ${verb}: ${reasonOf(error)}\n`);
    return EXIT.FAILED;
  }
}

module.exports = { installerInput, loadInstaller, parseInstallerArgs, reasonOf, run };
