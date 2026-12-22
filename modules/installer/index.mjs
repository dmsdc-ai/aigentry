/**
 * Installer façade for aigentry. Node >=18, ESM, core modules only.
 *
 * bin/aigentry.js talks to this one module and to nothing else inside modules/installer/.
 * It composes the four pieces that each own one job:
 *
 *   artifacts.mjs    a local, digest-verified artifact store (no download, ever)
 *   plan.mjs         what would change under a prefix (pure; writes nothing)
 *   transaction.mjs  all-or-nothing apply, with an automatic rollback and a revert
 *   runtime.mjs      `node apps/server/main.mjs --data <dir> --port <n>`, argv only
 *
 * Safe defaults, enforced here rather than left to the caller:
 *   * `install` and `update` plan by default and write only when `apply` is set;
 *   * no prefix, data directory or node_modules root is ever created implicitly, except
 *     the transaction's own private area and the scope directory a package must live in;
 *   * a blocked preflight stops an apply and stops a start unless the operator forces it;
 *   * nothing is downloaded, no archive tool runs, no command string is ever built;
 *   * an independently installed component outside the prefix is reported, respected and
 *     never written over.
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ArtifactError, INDEX_FILE, PACKAGE_ROOTS, REQUIRED_PACKAGE_ROOTS,
  assemblePackage, copyTree, digestTree, loadIndex, verifyArtifact
} from './artifacts.mjs';
import { PLAN_SCHEMA, isWritingStep, planFor, renderPlan, selectArtifact, selectsArchivedTerminal } from './plan.mjs';
import {
  TX_DIRECTORY, TransactionError, applyPlan, assertPrefix, listTransactions,
  inspectTarget, loadTransaction, revertTransaction, targetPath, unsafeTargetReason
} from './transaction.mjs';
import {
  RUNTIME_PATH, RuntimeError, assertDataDirectory, assertPort, renderStart,
  resolveRuntime, runtimeArgv, startRuntime, startRuntimeForeground
} from './runtime.mjs';

export {
  ArtifactError, TransactionError, RuntimeError,
  PACKAGE_ROOTS, REQUIRED_PACKAGE_ROOTS, PLAN_SCHEMA, TX_DIRECTORY, RUNTIME_PATH,
  assemblePackage, copyTree, digestTree, loadIndex, verifyArtifact, selectArtifact, planFor, renderPlan,
  applyPlan, assertPrefix, listTransactions, loadTransaction, revertTransaction, targetPath,
  unsafeTargetReason, resolveRuntime, runtimeArgv, startRuntime, renderStart,
  assertDataDirectory, assertPort, isWritingStep, selectsArchivedTerminal
};

export const PREFLIGHT_SCHEMA = 'aigentry.installer.preflight/v1';
export const RECEIPT_SCHEMA = 'aigentry.installer.receipt/v1';

/** The package root this installer is part of: <root>/modules/installer/index.mjs → <root>. */
export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

const EXIT = Object.freeze({ OK: 0, FAILED: 1, INCONCLUSIVE: 7 });

const reasonOf = (error) => (error && (error.reason || error.message)) || String(error);

/** shared/contracts/compat.cjs — the one semver subset and the one component contract. */
export function loadContracts(packageRoot = PACKAGE_ROOT) {
  const require = createRequire(import.meta.url);
  const compat = require(join(packageRoot, 'shared', 'contracts', 'compat.cjs'));
  const manifestFile = join(packageRoot, 'shared', 'contracts', 'components.json');
  return { compat, manifest: compat.loadManifest(manifestFile), manifestFile };
}

/**
 * What is on disk for every component: the copy at the target prefix and any copy that
 * lives somewhere else entirely (the independent telepty is the case this exists for).
 * Pure reads of package.json files; no component code is loaded.
 */
export function observeCopies({ compat, manifest, prefix, independentRoots = [] }) {
  const prefixRoot = resolve(prefix);
  const outside = independentRoots
    .map((root) => resolve(root))
    .filter((root) => root !== prefixRoot);
  const observed = {};
  for (const component of manifest.components) {
    const { target = null, reason } = inspectTarget(prefixRoot, component.pkg);
    let independent = compat.findInRoots(component.pkg, outside, 'independent');
    if (independent && target && independent.root === target.root) independent = null;
    observed[component.pkg] = { target, independent, unsafeTarget: reason };
  }
  return observed;
}

/** Build a plan for one prefix. Reads only; the result is data, not an action. */
export function buildPlan(input) {
  if (selectsArchivedTerminal(input.only)) {
    return planFor({
      only: input.only,
      prefix: input.prefix ? resolve(input.prefix) : null,
      action: input.action === 'update' ? 'update' : 'install'
    });
  }
  const { compat, manifest } = input.contracts || loadContracts(input.packageRoot);
  const prefix = resolve(input.prefix);
  // Unbounded on purpose: this reads the `--artifacts DIR` the caller named on
  // their own command line, so a root bound here would remove the capability
  // rather than close a traversal.
  const index = input.artifactRoot ? loadIndex(input.artifactRoot) : null;
  const observed = observeCopies({
    compat, manifest, prefix, independentRoots: input.independentRoots || []
  });
  return planFor({
    manifest,
    compat,
    index,
    prefix,
    action: input.action === 'update' ? 'update' : 'install',
    observed,
    only: input.only,
    targetPathFor: (pkg) => targetPath(prefix, pkg)
  });
}

// ── preflight ───────────────────────────────────────────────────────────────

const check = (id, state, blocking, detail) => ({ id, state, blocking, detail });

/**
 * Compatibility and installability preflight: everything that must hold before an install,
 * an update or a start, decided without changing a thing.
 *
 * @param {object} input
 * @param {string} [input.packageRoot]   defaults to this installer's own package
 * @param {string} [input.prefix]        the install prefix to check (optional)
 * @param {string} [input.artifactRoot]  the local artifact root to trust (optional)
 * @param {object} [input.compatReport]  a report from shared/contracts/compat.cjs evaluate()
 * @param {string[]} [input.independentRoots]
 * @returns {object} the preflight report (verdict + exitCode, never an action)
 */
export function preflight(input = {}) {
  const packageRoot = resolve(input.packageRoot || PACKAGE_ROOT);
  const checks = [];
  let plan = null;

  // 1. The assembled package itself: bin/, modules/, shared/ are required; apps/ is the
  //    optional local UI runtime root and is reported either way.
  const presentRoots = PACKAGE_ROOTS
    .filter((name) => fs.lstatSync(join(packageRoot, name), { throwIfNoEntry: false })?.isDirectory());
  const missingRequired = REQUIRED_PACKAGE_ROOTS.filter((name) => !presentRoots.includes(name));
  checks.push(check('installer.package',
    missingRequired.length ? 'incompatible' : 'ok',
    missingRequired.length > 0,
    missingRequired.length
      ? `the assembled package is missing ${missingRequired.join(', ')}/`
      : `assembled package roots: ${presentRoots.join(', ')}`
      + (presentRoots.includes('apps') ? '' : ' (apps/ absent: no local UI runtime in this copy)')));

  // 2. The local UI runtime.
  const runtime = resolveRuntime(packageRoot);
  checks.push(check('installer.runtime', runtime.present ? 'ok' : 'unavailable', false,
    runtime.present
      ? `${RUNTIME_PATH} is present; start runs: node ${RUNTIME_PATH} --data <dir> --port <n>`
      : `${runtime.detail}; start reports it unavailable instead of starting anything`));

  // 3. The artifact root. Without one, install/update have nothing to install *from*:
  //    that is reported as unknown, never as a pass. The root is unbounded on
  //    purpose: it is the `--artifacts DIR` the caller named on their own
  //    command line, so a bound here would remove the capability rather than
  //    close a traversal.
  let index = null;
  if (!input.artifactRoot) {
    checks.push(check('installer.artifacts', 'unknown', false,
      `no artifact root was given; pass --artifacts DIR holding ${INDEX_FILE} to decide this`));
  } else {
    try {
      index = loadIndex(input.artifactRoot);
      checks.push(check('installer.artifacts', 'ok', false,
        `${index.artifacts.length} local artifact(s) declared in ${INDEX_FILE}; nothing is downloaded`));
    } catch (error) {
      checks.push(check('installer.artifacts', 'incompatible', true,
        `the artifact root was refused — ${reasonOf(error)}`));
    }
  }

  // 4. An archived selection is always invalid, even without a usable prefix.
  if (selectsArchivedTerminal(input.only)) {
    plan = buildPlan(input);
    checks.push(check('installer.plan', 'incompatible', true,
      'aterm is archived and detection-only. Remove it from --only to proceed.'));
  }
  if (!input.prefix) {
    checks.push(check('installer.prefix', 'unknown', false,
      'no install prefix was given; pass --prefix DIR to decide this'));
  } else {
    let prefix = null;
    try {
      prefix = assertPrefix(input.prefix);
      checks.push(check('installer.prefix', 'ok', false,
        `the prefix is an owner-only writable directory; packages would land in node_modules/`));
    } catch (error) {
      checks.push(check('installer.prefix', 'incompatible', true,
        `the install prefix was refused — ${reasonOf(error)}`));
    }
    if (prefix && !plan) {
      try {
        plan = buildPlan({ ...input, packageRoot, prefix, action: input.action });
        checks.push(check('installer.plan',
          plan.verdict === 'pass' ? 'ok' : plan.verdict === 'blocked' ? 'incompatible' : 'unknown',
          plan.verdict === 'blocked',
          `${plan.action}: ${plan.writes} component(s) would be written, verdict ${plan.verdict}`));
      } catch (error) {
        checks.push(check('installer.plan', 'incompatible', true,
          `the plan could not be built — ${reasonOf(error)}`));
      }
    }
  }

  // 5. Every artifact the plan would actually use must verify against its declared digest
  //    before anybody is told the install is ready.
  if (plan) {
    const used = plan.steps.filter(isWritingStep).map((step) => ({
      pkg: step.pkg, version: step.artifact.version, digest: step.artifact.digest, root: step.artifact.root
    }));
    if (!used.length) {
      checks.push(check('installer.artifact.digests', 'ok', false,
        'the plan writes nothing, so no artifact had to be trusted'));
    } else {
      const failures = [];
      for (const entry of used) {
        try {
          verifyArtifact(entry);
        } catch (error) {
          failures.push(`${entry.pkg}@${entry.version}: ${reasonOf(error)}`);
        }
      }
      checks.push(check('installer.artifact.digests',
        failures.length ? 'incompatible' : 'ok', failures.length > 0,
        failures.length ? failures.join('; ')
          : `${used.length} artifact tree(s) matched their declared sha256 digest`));
    }

    const independent = plan.steps.filter((step) => step.independent);
    checks.push(check('installer.independent', 'ok', false,
      independent.length
        ? independent.map((step) => `${step.name} v${step.independent.version} outside the prefix `
          + `(${step.state === 'independent' ? 'left alone' : 'not modified'})`).join('; ')
        : 'no independently installed component was found outside the prefix'));
  }

  // 6. The existing read-only compatibility report, folded in unchanged - and advisory.
  //
  //    It describes the *running* copy's own ecosystem, which is deliberately not what
  //    gates this preflight: an install into another prefix is exactly what an incomplete
  //    running copy needs, and the local UI runtime stands alone, so neither may be
  //    blocked by a component that is missing somewhere else. `installer.plan` decides the
  //    target prefix and `aigentry compat` remains the authority on the running copy,
  //    reporting its own exit code unchanged. `node.engine` does block: no component of
  //    this ecosystem runs on a Node the package does not support.
  const report = input.compatReport || null;
  if (report) {
    checks.push(check(report.node.id, report.node.state, Boolean(report.node.blocking), report.node.detail));
    checks.push(check('compat.components',
      report.verdict === 'pass' ? 'ok' : report.verdict === 'blocked' ? 'incompatible' : 'unknown',
      false,
      `the running copy's compatibility verdict is ${report.verdict.toUpperCase()}`
      + (report.blocking.length ? ` — ${report.blocking.join(', ')}` : '')
      + ' (advisory here; run: aigentry compat)'));
  } else {
    checks.push(check('compat.components', 'unknown', false,
      'the component compatibility report was not supplied to this preflight'));
  }

  const blocking = checks.filter((c) => c.blocking).map((c) => c.id);
  const unknown = checks.filter((c) => c.state === 'unknown').map((c) => c.id);
  const verdict = blocking.length ? 'blocked' : unknown.length ? 'inconclusive' : 'pass';

  return Object.freeze({
    schema: PREFLIGHT_SCHEMA,
    packageRoot,
    prefix: input.prefix ? resolve(input.prefix) : null,
    artifactRoot: index ? index.root : (input.artifactRoot ? resolve(input.artifactRoot) : null),
    runtime: Object.freeze({ present: runtime.present, path: RUNTIME_PATH }),
    packageRoots: Object.freeze(presentRoots),
    checks: Object.freeze(checks),
    plan,
    compat: report,
    blocking: Object.freeze(blocking),
    inconclusive: Object.freeze(unknown),
    verdict,
    exitCode: verdict === 'blocked' ? EXIT.FAILED : verdict === 'inconclusive' ? EXIT.INCONCLUSIVE : EXIT.OK,
    assertions: Object.freeze({
      readOnly: true,
      network: false,
      downloads: false,
      spawnedProcesses: false,
      lifecycleActions: false,
      installVerified: false,
      statement: 'A preflight reads package.json files, the local artifact index and the '
        + 'target prefix. It installs, updates, starts and restarts nothing, and a passing '
        + 'preflight is not evidence that an install succeeded.'
    })
  });
}

const ICON = { ok: '✓', incompatible: '✗', unknown: '?', unavailable: '–', missing: '✗', skew: '!' };

/** Human-readable rendering of a preflight report. Returns a string; writes nothing. */
export function renderPreflight(report) {
  const lines = [
    '',
    '  aigentry preflight — compatibility and installability (read-only)',
    '',
    `  package root    ${report.packageRoot}`,
    `  prefix          ${report.prefix || '— (none given)'}`,
    `  artifacts       ${report.artifactRoot || '— (none given)'}`,
    ''
  ];
  for (const c of report.checks) {
    lines.push(`  ${ICON[c.state] || '?'} ${c.id.padEnd(26)} ${c.detail}${c.blocking ? ' (blocks)' : ''}`);
  }
  if (report.blocking.length) lines.push('', `  blocking: ${report.blocking.join(', ')}`);
  if (report.inconclusive.length) lines.push(`  inconclusive: ${report.inconclusive.join(', ')}`);
  lines.push('', `  ${report.verdict.toUpperCase()} (exit ${report.exitCode})`,
    '  Nothing was downloaded, installed, updated, started or restarted.',
    `  ${report.assertions.statement}`, '');
  return lines.join('\n') + '\n';
}

// ── install / update ────────────────────────────────────────────────────────

/**
 * Plan an install or an update and, only when `apply` is set, run it in one transaction.
 *
 * @param {object} input packageRoot, prefix, artifactRoot, action, apply, force, only
 * @returns {{plan:object, receipt:object|null, preflight:object|null, exitCode:number}}
 */
export function runInstall(input) {
  const action = input.action === 'update' ? 'update' : 'install';
  const report = input.skipPreflight ? null : preflight({ ...input, action });
  const plan = (report && report.plan) || buildPlan({ ...input, action });

  if (!input.apply || selectsArchivedTerminal(input.only)) {
    return { action, plan, receipt: null, preflight: report, applied: false, exitCode: plan.exitCode };
  }
  if (plan.verdict === 'blocked') {
    throw new TransactionError(
      `the ${action} plan is blocked (${plan.blocking.join(', ')}); nothing was written`);
  }
  if (report && report.verdict === 'blocked' && !input.force) {
    throw new TransactionError(
      `the preflight is blocked (${report.blocking.join(', ')}); nothing was written. `
      + 'Resolve it, or re-run with --force to apply anyway.');
  }
  if (plan.writes === 0) {
    return { action, plan, receipt: null, preflight: report, applied: false, exitCode: EXIT.OK };
  }
  const receipt = applyPlan({ plan, prefix: plan.prefix });
  return { action, plan, receipt, preflight: report, applied: true, exitCode: EXIT.OK };
}

/** Human-readable rendering of an applied transaction. Returns a string; writes nothing. */
export function renderReceipt(receipt) {
  const lines = ['', `  aigentry ${receipt.action} — applied in one transaction`, '',
    `  transaction     ${receipt.id}`,
    `  journal         ${receipt.journal}`, ''];
  for (const placed of receipt.placed) {
    lines.push(`  + ${placed.name.padEnd(13)}  ${placed.from ? `v${placed.from} → ` : ''}v${placed.version}`);
  }
  lines.push('',
    `  ${receipt.placed.length} component(s) placed · ${receipt.displaced.length} previous tree(s) kept for rollback`,
    `  Roll back with: aigentry rollback --prefix <dir> --transaction ${receipt.id}`,
    '  A placed tree is a verified copy of a local artifact. It is not proof that the',
    '  component runs: verify that separately before relying on this install.', '');
  return lines.join('\n') + '\n';
}

// ── start ───────────────────────────────────────────────────────────────────

function prepareStart(input) {
  const report = input.skipPreflight ? null : preflight({ ...input, action: 'install' });
  if (report && report.verdict === 'blocked' && !input.force) {
    throw new RuntimeError(
      `the preflight is blocked (${report.blocking.join(', ')}); nothing was started. `
      + 'Resolve it, or re-run with --force to start anyway.');
  }
  const options = {
    packageRoot: resolve(input.packageRoot || PACKAGE_ROOT),
    data: input.data,
    port: input.port,
    dryRun: Boolean(input.dryRun),
    spawn: input.spawn
  };
  return { report, options };
}

function startOutcome(report, result) {
  return {
    result,
    preflight: report,
    exitCode: result.started && (result.code !== 0 || result.failed) ? EXIT.FAILED : EXIT.OK
  };
}

/** Preserve the synchronous installer API and its injected spawn function. */
export function runStart(input) {
  const { report, options } = prepareStart(input);
  return startOutcome(report, startRuntime(options));
}

export async function runStartForeground(input, onError) {
  const { report, options } = prepareStart(input);
  return startOutcome(report, await startRuntimeForeground(options, onError));
}

/** Human-readable rendering of a revert. Returns a string; writes nothing. */
export function renderRollback(receipt) {
  const lines = ['', '  aigentry rollback — transaction reverted', '',
    `  transaction     ${receipt.id}`,
    `  journal         ${receipt.journal}`, ''];
  for (const pkg of receipt.removed) lines.push(`  – ${pkg} (moved out of node_modules, kept under the transaction)`);
  for (const back of receipt.restored) lines.push(`  + ${back.pkg}${back.version ? ` v${back.version}` : ''} (previous tree restored)`);
  lines.push('', `  ${receipt.removed.length} placed tree(s) removed · ${receipt.restored.length} previous tree(s) restored`,
    '  Nothing was deleted: every tree this transaction touched is still under', '  the transaction directory.', '');
  return lines.join('\n') + '\n';
}
