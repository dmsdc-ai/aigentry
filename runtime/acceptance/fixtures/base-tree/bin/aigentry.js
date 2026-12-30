#!/usr/bin/env node
'use strict';

// aigentry meta CLI (live 0.1.1 entry point, bin/aigentry.js).
//
// Task 1369 adds a read-only compatibility preflight on top of the existing CLI:
//   * existing verbs (status/s, version/-v/--version, help/-h/--help) keep their output,
//     their table layout and their exit codes;
//   * new read-only verbs `compat` and `doctor` report declared vs installed versions,
//     the bundled and any independent telepty, and optional components;
//   * the component list and every accepted range come from shared/contracts/components.json
//     (one source of truth), evaluated by shared/contracts/compat.cjs.
//
// Task 1369 (management surface) further adds:
//   * `backup SOURCE NEW_DIRECTORY` and `backup --restore SOURCE NEW_DIRECTORY`, which do
//     nothing themselves: they delegate to ../modules/recovery/backup.mjs (owned elsewhere)
//     through a dynamic import and report exactly what that module reported;
//   * `sync --store DIR` and `devices --store DIR`, read-only aggregate summaries of a
//     scoped coordinator journal read through ../modules/tasks/store.mjs. They print counts
//     only - never a body, a proof, a path or anything credential-like - and fail closed
//     (exit 1) when the journal is unavailable, shared with real task data, or of a layout
//     this CLI does not recognise.
//
// Task 1369 (installer surface) adds the lifecycle verbs, each one delegated to
// ../modules/installer/index.mjs through a dynamic import:
//   * `preflight` - compatibility *and* installability, read-only, exit 0/1/7;
//   * `install` / `update` - plan by default, write only with `--apply`, from the local
//     digest-verified artifacts under `--artifacts DIR`, in one transaction that rolls
//     itself back completely when any step fails;
//   * `rollback --transaction ID` - revert a committed transaction from its journal;
//   * `start --data DIR --port N` - run `node apps/server/main.mjs --data <dir> --port <n>`
//     in the foreground when that local UI runtime is part of this package.
//
// Boundaries this file keeps:
//   * Nothing is downloaded. This package holds no network client; an artifact is a local
//     directory an operator placed there, trusted only once its sha256 tree digest equals
//     the digest its index declares.
//   * No shell. `start` is the only verb that spawns anything; it spawns exactly
//     `process.execPath` with an argv *array* and `shell: false` (inside runtime.mjs), and
//     no verb builds a command string anywhere. The former `command -v` shell call is
//     still gone and PATH is still inspected with fs only.
//   * Every reporting verb (status, compat, doctor, preflight, sync, devices) and every
//     unapplied plan stays read-only: they install, update, start and restart nothing.
//   * Reporting a version is never a claim that an install worked, a resolved
//     backup/restore call is only a report of what the recovery module said, and a placed
//     artifact tree is a verified copy - never evidence that the component runs.
//
// No daemon is started and no live queue is touched: the store is opened on a directory
// that must already exist (checked with lstat before openStore, which would otherwise
// auto-create it), and only snapshot() - a pure read - is called on it. This CLI creates
// no install prefix and no data directory: both must already exist.

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const compat = require('../shared/contracts/compat.cjs');

const META_ROOT = path.resolve(__dirname, '..');
const MANIFEST_FILE = path.join(META_ROOT, 'shared', 'contracts', 'components.json');

/** Exit codes: 0 ok · 1 failed/blocked · 2 usage · 7 inconclusive (never folded into ok). */
const EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 2, INCONCLUSIVE: 7 });

/** Verbs that need a dynamic import and therefore only exist on mainAsync(). */
const ASYNC_VERBS = Object.freeze([
  'backup', 'sync', 'devices', 'peer', 'preflight', 'install', 'update', 'start', 'rollback',
  'runtime'
]);

/** Sibling ESM modules, resolved as file URLs so Windows paths import cleanly. */
const MODULE_URL = Object.freeze({
  terminals: pathToFileURL(path.join(META_ROOT, 'modules', 'terminals', 'hosts.mjs')).href,
  peer: pathToFileURL(path.join(META_ROOT, 'modules', 'sync', 'device-cli.mjs')).href,
  store: pathToFileURL(path.join(META_ROOT, 'modules', 'tasks', 'store.mjs')).href,
  runtimeCli: pathToFileURL(path.join(META_ROOT, 'runtime', 'adapter', 'cli.mjs')).href,
  recovery: pathToFileURL(path.join(META_ROOT, 'modules', 'recovery', 'backup.mjs')).href,
  installer: pathToFileURL(path.join(META_ROOT, 'modules', 'installer', 'index.mjs')).href
});

// ── observation (fs reads only) ─────────────────────────────────────────────

/** The bundled copy: resolved the way this package has always resolved its dependencies. */
function observeBundled(pkgName) {
  let root;
  try {
    root = path.dirname(require.resolve(pkgName + '/package.json'));
  } catch {
    return null;
  }
  return compat.readInstalled(root, 'bundled', pkgName);
}

/**
 * Roots that may hold an independently installed copy (a sibling global install), derived
 * from PATH/NODE_PATH without running anything.
 *
 * No ancestor of this package is filtered out here: under the documented global layout
 * (`npm i -g @dmsdc-ai/aigentry`) META_ROOT is <prefix>/lib/node_modules/@dmsdc-ai/aigentry,
 * so <prefix>/lib — the one root that actually holds a sibling global copy — is an ancestor
 * of META_ROOT and a string-prefix test would discard exactly the layout this feature
 * targets. Double counting is prevented where it is decidable, on resolved package roots,
 * in observe() below (independent.root === bundled.root).
 */
function independentRoots(env) {
  const roots = [];
  const add = (dir) => {
    if (dir && roots.indexOf(dir) === -1) roots.push(dir);
  };
  for (const entry of String(env.NODE_PATH || '').split(path.delimiter)) {
    if (entry) add(path.dirname(path.resolve(entry)));
  }
  for (const entry of String(env.PATH || '').split(path.delimiter)) {
    if (!entry) continue;
    const dir = path.resolve(entry);
    if (path.basename(dir) !== 'bin') continue;
    add(path.join(path.dirname(dir), 'lib'));   // <prefix>/lib/node_modules
    add(path.dirname(dir));                      // <prefix>/node_modules
  }
  return roots;
}

/** Is `bin` present on PATH? fs only — no shell, no `command -v`, nothing is executed. */
function onPath(bin, env, platform) {
  if (!bin) return null;
  const names = platform === 'win32' ? [bin + '.cmd', bin + '.exe', bin] : [bin];
  for (const entry of String(env.PATH || '').split(path.delimiter)) {
    if (!entry) continue;
    for (const name of names) {
      try {
        const candidate = path.join(path.resolve(entry), name);
        if (!fs.statSync(candidate).isFile()) continue;
        if (platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
        return true;
      } catch { /* not here */ }
    }
  }
  return false;
}

function observe(manifest, env) {
  const roots = independentRoots(env);
  const observed = {};
  for (const c of manifest.components) {
    const bundled = observeBundled(c.pkg);
    let independent = compat.findInRoots(c.pkg, roots, 'independent');
    if (independent && bundled && independent.root === bundled.root) independent = null;
    observed[c.pkg] = { bundled, independent };
  }
  return observed;
}

/** Load the manifest, observe disk, evaluate. Read-only end to end. */
function buildReport() {
  const manifest = compat.loadManifest(MANIFEST_FILE);
  return compat.evaluate({
    manifest,
    origin: MANIFEST_FILE,
    observed: observe(manifest, process.env),
    nodeVersion: process.versions.node,
    platform: process.platform,
    arch: process.arch
  });
}

// ── verbs ───────────────────────────────────────────────────────────────────

/** Count bundled modules separately from archived terminal observations. */
function status(report, json) {
  const own = require('../package.json');
  if (json) {
    console.log(JSON.stringify({
      schema: 'aigentry.status/v1',
      version: own.version,
      platform: report.platform,
      arch: report.arch,
      components: report.components.map((r) => ({
        name: r.name, package: r.pkg, kind: r.kind, required: r.required,
        declared: r.declared, installed: Boolean(r.copies.bundled || r.copies.independent),
        bundled: r.copies.bundled, independent: r.copies.independent,
        cli: onPath(r.bin, process.env, report.platform), state: r.state
      })),
      compat: report
    }, null, 2));
    return EXIT.OK;
  }

  const bundled = report.components.filter((r) => r.kind === 'bundled');
  console.log(`\n  aigentry v${own.version} — Sovereign Brain OS for AI Agents\n`);
  console.log('  Module           Version     CLI');
  console.log('  ───────────────  ──────────  ───────');

  for (const r of bundled) {
    const copy = r.copies.bundled || r.copies.independent;
    const ver = copy && copy.version;
    const cli = onPath(r.bin, process.env, report.platform);
    const verStr = ver ? `v${ver}` : '✗ missing';
    const cliStr = r.bin ? (cli ? '✓' : '✗') : '—';
    const icon = ver ? '✓' : '✗';
    const tail = r.state === 'incompatible' ? `  (incompatible: needs ${r.declared})`
      : r.state === 'unknown' ? '  (version not comparable)'
        : r.state === 'skew' ? '  (bundled and independent copies differ)' : '';
    console.log(`  ${icon} ${r.name.padEnd(15)}  ${verStr.padEnd(10)}  ${cliStr}${tail}`);
  }

  const installed = bundled.filter((r) => r.copies.bundled || r.copies.independent).length;
  console.log(`\n  ${installed}/${bundled.length} modules installed\n`);

  const terminal = report.components.find((r) => r.pkg === '@dmsdc-ai/aterm' && r.kind === 'optional');
  if (terminal) {
    const cli = onPath(terminal.bin, process.env, report.platform);
    console.log(`  aterm (archived, optional)  ${terminal.state}  CLI on PATH ${cli ? 'yes' : 'no'}`);
    console.log(`    ${terminal.detail}\n`);
  }
  if (report.verdict !== 'pass') {
    console.log(`  Compatibility: ${report.verdict.toUpperCase()} — run: aigentry compat\n`);
  }
  return EXIT.OK;
}

/** `compat`: the preflight itself. Always read-only; exit 0 pass · 1 blocked · 7 inconclusive. */
function compatVerb(report, json) {
  if (json) console.log(JSON.stringify(report, null, 2));
  else process.stdout.write(compat.render(report));
  return report.exitCode;
}

/** `doctor`: the preflight plus this CLI's own read-only facts. Runs no component. */
function doctor(report, json) {
  const own = require('../package.json');
  const selfOnPath = onPath('aigentry', process.env, report.platform);
  const self = {
    id: 'meta.path',
    state: selfOnPath ? 'ok' : 'unavailable',
    detail: selfOnPath
      ? "an 'aigentry' executable is on PATH (not verified to be this copy)"
      : "no 'aigentry' on PATH (running from a path or npx)"
  };
  if (json) {
    console.log(JSON.stringify({
      schema: 'aigentry.doctor/v1',
      version: own.version,
      platform: report.platform,
      arch: report.arch,
      verdict: report.verdict,
      exitCode: report.exitCode,
      checks: [report.node, self],
      compat: report
    }, null, 2));
    return report.exitCode;
  }
  process.stdout.write(`\n  aigentry doctor v${own.version} (read-only)\n`);
  process.stdout.write(`  ${self.state === 'ok' ? '✓' : '–'} meta.path          ${self.detail}\n`);
  process.stdout.write(compat.render(report));
  return report.exitCode;
}

// ── journal inspection (read-only, counts only) ─────────────────────────────

/**
 * A refusal carrying a reason that is safe to print: reasons never embed a path,
 * a record body, a proof, an id or anything credential-like.
 */
class JournalUnavailable extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'JournalUnavailable';
    this.reason = reason;
  }
}

/** The one record a scoped coordinator journal is allowed to own (see modules/sync/journal.mjs). */
const JOURNAL_RECORD = Object.freeze({ source: 'current', kind: 'note', id: '1' });
const JOURNAL_LAYOUT = 1;   // body.layout written by the journal adapter
const JOURNAL_DOC_VERSION = 2; // doc.version written by the replica coordinator

const isJournalRecord = (r) =>
  r.source === JOURNAL_RECORD.source && r.kind === JOURNAL_RECORD.kind && r.id === JOURNAL_RECORD.id;

/**
 * Fail closed before anything can be created. openStore() auto-creates its root, so the
 * directory is required to exist, to be a real directory and not to be a symlink *first*;
 * only then is the store opened, and only snapshot() (a pure read) is called on it.
 */
function assertStoreDirectory(dir) {
  if (typeof dir !== 'string' || dir.length === 0) {
    throw new JournalUnavailable('no --store directory was given');
  }
  const stat = fs.lstatSync(path.resolve(dir), { throwIfNoEntry: false });
  if (!stat) throw new JournalUnavailable('the --store directory does not exist (not created by this read-only verb)');
  if (stat.isSymbolicLink()) throw new JournalUnavailable('the --store directory is a symlink');
  if (!stat.isDirectory()) throw new JournalUnavailable('the --store path is not a directory');
}

function countMap(value, what) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new JournalUnavailable(`unrecognized journal document (${what} is not a map)`);
  }
  return Object.keys(value).length;
}

function countList(value, what) {
  if (!Array.isArray(value)) {
    throw new JournalUnavailable(`unrecognized journal document (${what} is not a list)`);
  }
  return value.length;
}

function countNumber(value, what) {
  if (!Number.isInteger(value) || value < 0) {
    throw new JournalUnavailable(`unrecognized journal document (${what} is not a count)`);
  }
  return value;
}

/**
 * Read the scoped journal and return its document plus store-level counts.
 * Pure read: no slot is appended and nothing in the store is modified.
 */
async function readJournal(dir) {
  assertStoreDirectory(dir);
  let openStore;
  try {
    ({ openStore } = await import(MODULE_URL.store));
  } catch (error) {
    throw new JournalUnavailable(`the task store module could not be loaded (${(error && error.code) || 'import failed'})`);
  }
  if (typeof openStore !== 'function') {
    throw new JournalUnavailable('the task store module does not export openStore()');
  }

  let snapshot;
  try {
    snapshot = openStore(path.resolve(dir)).snapshot();
  } catch (error) {
    // Only the error code is forwarded, never store.mjs's message: a message may embed the
    // resolved store path (or a slot file inside it), and this verb prints no path at all.
    throw new JournalUnavailable(`the journal refused to open (${(error && error.code) || 'read failed'})`);
  }
  if (!snapshot || !Array.isArray(snapshot.records)) {
    throw new JournalUnavailable('the journal returned an unrecognized snapshot');
  }

  const foreign = snapshot.records.filter((r) => !isJournalRecord(r)).length;
  if (foreign > 0) {
    throw new JournalUnavailable(`the directory is not a scoped journal (${foreign} foreign record(s))`);
  }
  const record = snapshot.records.find(isJournalRecord);
  if (!record) throw new JournalUnavailable('the directory holds no coordinator journal record');

  const body = record.body;
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.layout !== JOURNAL_LAYOUT) {
    throw new JournalUnavailable('unrecognized journal layout');
  }
  const doc = body.doc;
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new JournalUnavailable('unrecognized journal layout');
  }
  if (body.seq !== doc.seq) {
    throw new JournalUnavailable('the journal record disagrees with its document seq');
  }
  if (doc.version !== JOURNAL_DOC_VERSION) {
    throw new JournalUnavailable('unrecognized journal document version');
  }

  return {
    doc,
    layout: JOURNAL_LAYOUT,
    seq: countNumber(doc.seq, 'seq'),
    slots: countNumber(snapshot.slots, 'slots'),
    revision: countNumber(record.revision, 'revision')
  };
}

/** `sync --store DIR`: aggregate counts of the journalled coordinator state. */
function syncSummary(journal) {
  const doc = journal.doc;
  return {
    schema: 'aigentry.sync/v1',
    readOnly: true,
    journal: { layout: journal.layout, documentVersion: doc.version, seq: journal.seq, revision: journal.revision, slots: journal.slots },
    counts: {
      entities: countMap(doc.entities, 'entities'),
      changes: countMap(doc.changes, 'changes'),
      conflicts: countList(doc.conflicts, 'conflicts'),
      pending: countList(doc.pending, 'pending'),
      held: countList(doc.held, 'held'),
      quarantine: countList(doc.quarantine, 'quarantine'),
      recoveries: countList(doc.recoveries, 'recoveries'),
      refusalsDropped: countNumber(doc.refusalsDropped, 'refusalsDropped')
    }
  };
}

/** `devices --store DIR`: aggregate admission counts. Device ids are never printed. */
function devicesSummary(journal) {
  const doc = journal.doc;
  countMap(doc.devices, 'devices');
  const counts = { total: 0, approved: 0, revoked: 0, quarantined: 0, other: 0 };
  const bySource = { current: 0, legacy: 0, other: 0 };
  for (const key of Object.keys(doc.devices)) {
    const device = doc.devices[key];
    if (!device || typeof device !== 'object' || Array.isArray(device)) {
      throw new JournalUnavailable('unrecognized journal document (device record is not an object)');
    }
    counts.total += 1;
    if (device.status === 'approved') counts.approved += 1;
    else if (device.status === 'revoked') counts.revoked += 1;
    else counts.other += 1;
    if (device.quarantined === true) counts.quarantined += 1;
    if (device.source === 'current' || device.source === 'legacy') bySource[device.source] += 1;
    else bySource.other += 1;
  }
  return {
    schema: 'aigentry.devices/v1',
    readOnly: true,
    journal: { layout: journal.layout, documentVersion: doc.version, seq: journal.seq, revision: journal.revision },
    counts,
    bySource,
    queued: { pending: countList(doc.pending, 'pending'), held: countList(doc.held, 'held') }
  };
}

const row = (label, value) => `  ${String(label).padEnd(18)}${value}\n`;

function renderSync(summary) {
  const c = summary.counts;
  const j = summary.journal;
  return `\n  aigentry sync — journal summary (read-only, counts only)\n\n` +
    row('journal layout', j.layout) + row('document version', j.documentVersion) +
    row('sequence', j.seq) + row('record revision', j.revision) + row('store slots', j.slots) + '\n' +
    row('entities', c.entities) + row('changes', c.changes) + row('conflicts', c.conflicts) +
    row('pending edits', c.pending) + row('held edits', c.held) +
    row('quarantine events', c.quarantine) + row('recoveries', c.recoveries) +
    row('refusals dropped', c.refusalsDropped) + '\n';
}

function renderDevices(summary) {
  const c = summary.counts;
  const s = summary.bySource;
  return `\n  aigentry devices — journal summary (read-only, counts only)\n\n` +
    row('devices', c.total) + row('approved', c.approved) + row('revoked', c.revoked) +
    row('quarantined', c.quarantined) + row('other status', c.other) + '\n' +
    row('source current', s.current) + row('source legacy', s.legacy) + row('source other', s.other) + '\n' +
    row('pending edits', summary.queued.pending) + row('held edits', summary.queued.held) + '\n';
}

/** Shared driver for the two read-only journal verbs. Exit 0 ok · 1 fail closed. */
async function journalVerb(cmd, store, json) {
  let journal;
  try {
    journal = await readJournal(store);
  } catch (error) {
    if (error instanceof JournalUnavailable) {
      if (json) {
        console.log(JSON.stringify({
          schema: `aigentry.${cmd}/v1`, readOnly: true, state: 'unavailable', reason: error.reason
        }, null, 2));
      } else {
        console.error(`  aigentry ${cmd}: journal unavailable — ${error.reason}`);
      }
      return EXIT.FAILED;
    }
    throw error;
  }
  let summary;
  try {
    summary = cmd === 'sync' ? syncSummary(journal) : devicesSummary(journal);
  } catch (error) {
    if (error instanceof JournalUnavailable) {
      if (json) {
        console.log(JSON.stringify({
          schema: `aigentry.${cmd}/v1`, readOnly: true, state: 'unavailable', reason: error.reason
        }, null, 2));
      } else {
        console.error(`  aigentry ${cmd}: journal unavailable — ${error.reason}`);
      }
      return EXIT.FAILED;
    }
    throw error;
  }
  if (json) console.log(JSON.stringify(summary, null, 2));
  else process.stdout.write(cmd === 'sync' ? renderSync(summary) : renderDevices(summary));
  return EXIT.OK;
}

// ── backup / restore (delegated, never implemented here) ────────────────────

/**
 * `backup SOURCE NEW_DIRECTORY` / `backup --restore SOURCE NEW_DIRECTORY`.
 *
 * The whole operation belongs to ../modules/recovery/backup.mjs (owned by the recovery
 * interface, not by this CLI). This verb only validates its two operands, imports that
 * module and awaits backup(source, dest) / restore(source, dest). A missing module, a
 * missing export or a rejected promise is reported as a failure: no success is ever
 * claimed on this CLI's own authority.
 */
async function backupVerb(args) {
  let restore = false;
  const operands = [];
  for (const a of args) {
    if (a === '--restore') restore = true;
    else if (a === '--') continue;
    else if (a.startsWith('-')) {
      console.error(`  aigentry backup: unknown option ${a}\n  Run: aigentry help`);
      return EXIT.USAGE;
    } else operands.push(a);
  }
  const verb = restore ? 'restore' : 'backup';
  if (operands.length !== 2) {
    console.error(`  aigentry backup: expected SOURCE and NEW_DIRECTORY\n` +
      `  Usage: aigentry backup [--restore] SOURCE NEW_DIRECTORY`);
    return EXIT.USAGE;
  }
  const [source, dest] = operands.map((p) => path.resolve(p));

  if (!fs.lstatSync(source, { throwIfNoEntry: false })) {
    console.error(`  aigentry ${verb}: SOURCE does not exist`);
    return EXIT.FAILED;
  }
  if (fs.lstatSync(dest, { throwIfNoEntry: false })) {
    console.error(`  aigentry ${verb}: NEW_DIRECTORY already exists (it must be a new directory)`);
    return EXIT.FAILED;
  }
  if (source === dest) {
    console.error(`  aigentry ${verb}: SOURCE and NEW_DIRECTORY must differ`);
    return EXIT.FAILED;
  }

  let recovery;
  try {
    recovery = await import(MODULE_URL.recovery);
  } catch (error) {
    console.error(`  aigentry ${verb}: the recovery module could not be loaded ` +
      `(${(error && error.code) || 'import failed'}) — nothing was copied`);
    return EXIT.FAILED;
  }
  const fn = recovery && recovery[verb];
  if (typeof fn !== 'function') {
    console.error(`  aigentry ${verb}: the recovery module does not export ${verb}() — nothing was copied`);
    return EXIT.FAILED;
  }

  try {
    await fn(source, dest);
  } catch (error) {
    console.error(`  aigentry ${verb}: ${(error && error.message) || error}`);
    return EXIT.FAILED;
  }
  // Only the module's own completion is reported; this CLI verifies nothing further.
  process.stdout.write(`  aigentry ${verb}: modules/recovery/backup.mjs reported ${verb} complete\n`);
  return EXIT.OK;
}

// ── installer verbs (delegated to modules/installer, never implemented here) ─

/**
 * Accepted options per installer verb. A flag takes no value, a value option takes the
 * next argument (or `--option=value`), `--only` may be repeated, and anything else is a
 * usage error: this CLI never guesses what an unknown option was meant to do.
 */
const INSTALLER_SPEC = Object.freeze({
  preflight: { flags: ['--json'], values: ['--prefix', '--artifacts', '--only'] },
  install: { flags: ['--json', '--apply', '--force'], values: ['--prefix', '--artifacts', '--only'] },
  update: { flags: ['--json', '--apply', '--force'], values: ['--prefix', '--artifacts', '--only'] },
  start: { flags: ['--json', '--dry-run', '--force'], values: ['--data', '--port'] },
  rollback: { flags: ['--json', '--force', '--list'], values: ['--prefix', '--transaction'] }
});

const PORT_RE = /^[0-9]{1,5}$/;

/**
 * Parse one installer verb's options.
 * @returns {{options:object}|{usage:string}}
 */
function parseInstallerArgs(cmd, args) {
  const spec = INSTALLER_SPEC[cmd];
  const options = { only: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (spec.flags.includes(name)) {
      if (eq !== -1) return { usage: `${name} takes no value` };
      options[name.slice(2).replace(/-([a-z])/g, (_m, c) => c.toUpperCase())] = true;
      continue;
    }
    if (spec.values.includes(name)) {
      const value = eq === -1 ? args[++i] : arg.slice(eq + 1);
      if (value === undefined || value === '') return { usage: `${name} requires a value` };
      if (name === '--only') options.only.push(value);
      else options[name.slice(2)] = value;
      continue;
    }
    return { usage: `unknown option ${name}` };
  }
  return { options };
}

/** A reason that is safe to print. Module errors carry `.reason`; others only a message. */
const reasonOf = (error) => (error && (error.reason || error.message)) || String(error);

/** Import the installer façade, or report exactly why it could not be loaded. */
async function loadInstaller(cmd) {
  try {
    return await import(MODULE_URL.installer);
  } catch (error) {
    console.error(`  aigentry ${cmd}: the installer module could not be loaded ` +
      `(${(error && error.code) || 'import failed'}) — nothing was changed`);
    return null;
  }
}

/** The read-only compatibility report, or null when it cannot be built. */
function compatReportOrNull() {
  try {
    return buildReport();
  } catch {
    return null;
  }
}

/** Options every installer verb shares with the installer façade. */
function installerInput(options) {
  return {
    packageRoot: META_ROOT,
    prefix: options.prefix,
    artifactRoot: options.artifacts,
    only: options.only.length ? options.only : undefined,
    force: Boolean(options.force),
    compatReport: compatReportOrNull(),
    independentRoots: independentRoots(process.env)
  };
}

/** `preflight`: compatibility plus installability. Read-only; exit 0 pass · 1 blocked · 7. */
async function preflightVerb(options) {
  const installer = await loadInstaller('preflight');
  if (!installer) return EXIT.FAILED;
  let report;
  try {
    report = installer.preflight(installerInput(options));
  } catch (error) {
    console.error(`  aigentry preflight: ${reasonOf(error)}`);
    return EXIT.FAILED;
  }
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else process.stdout.write(installer.renderPreflight(report));
  return report.exitCode;
}

/**
 * `install` / `update`. Planning is the default and writes nothing; `--apply` runs the
 * plan inside one transaction that rolls itself back completely if any step fails.
 */
async function installVerb(cmd, options) {
  const installer = await loadInstaller(cmd);
  if (!installer) return EXIT.FAILED;

  if (!options.prefix && !installer.selectsArchivedTerminal(options.only)) {
    console.error(`  aigentry ${cmd}: --prefix DIR is required\n` +
      `  Usage: aigentry ${cmd} --prefix DIR --artifacts DIR [--apply]`);
    return EXIT.USAGE;
  }

  let outcome;
  try {
    outcome = installer.runInstall({
      ...installerInput(options),
      action: cmd,
      apply: Boolean(options.apply)
    });
  } catch (error) {
    console.error(`  aigentry ${cmd}: ${reasonOf(error)}`);
    return EXIT.FAILED;
  }

  if (options.json) {
    console.log(JSON.stringify({
      schema: installer.RECEIPT_SCHEMA,
      action: outcome.action,
      applied: outcome.applied,
      exitCode: outcome.exitCode,
      plan: outcome.plan,
      receipt: outcome.receipt,
      preflight: outcome.preflight
    }, null, 2));
    return outcome.exitCode;
  }
  process.stdout.write(installer.renderPlan(outcome.plan, { applied: outcome.applied }));
  if (outcome.receipt) process.stdout.write(installer.renderReceipt(outcome.receipt));
  else if (options.apply && outcome.exitCode === EXIT.OK && outcome.plan.writes === 0) {
    process.stdout.write('  Nothing to do: no component needed a change.\n\n');
  }
  return outcome.exitCode;
}

/** `start --data DIR --port N`: the local UI runtime, in the foreground, argv only. */
async function startVerb(options, prefix) {
  if (!options.data || !options.port) {
    console.error(`  ${prefix} start: --data DIR and --port N are both required\n` +
      `  Usage: ${prefix} start --data DIR --port N [--dry-run]`);
    return EXIT.USAGE;
  }
  if (!PORT_RE.test(options.port) || Number(options.port) < 1024 || Number(options.port) > 65535) {
    console.error(`  ${prefix} start: --port N must be an integer between 1024 and 65535`);
    return EXIT.USAGE;
  }
  const installer = await loadInstaller('start');
  if (!installer) return EXIT.FAILED;

  let outcome;
  try {
    outcome = await installer.runStartForeground({
      ...installerInput(options),
      data: options.data,
      port: options.port,
      dryRun: Boolean(options.dryRun)
    }, reason => console.error(`  ${prefix} start: ${reason}`));
  } catch (error) {
    console.error(`  ${prefix} start: ${reasonOf(error)}`);
    return EXIT.FAILED;
  }
  if (options.json) {
    console.log(JSON.stringify({
      schema: 'aigentry.start/v1',
      started: outcome.result.started,
      entry: outcome.result.entry,
      data: outcome.result.data,
      port: outcome.result.port,
      argv: outcome.result.argv,
      exit: { code: outcome.result.code, signal: outcome.result.signal },
      preflight: outcome.preflight
    }, null, 2));
    return outcome.exitCode;
  }
  process.stdout.write(installer.renderStart(outcome.result));
  return outcome.exitCode;
}

/** `rollback --prefix DIR --transaction ID`: revert one committed transaction. */
async function rollbackVerb(options) {
  if (!options.prefix) {
    console.error('  aigentry rollback: --prefix DIR is required\n' +
      '  Usage: aigentry rollback --prefix DIR --transaction ID');
    return EXIT.USAGE;
  }
  const installer = await loadInstaller('rollback');
  if (!installer) return EXIT.FAILED;

  if (options.list) {
    let ids;
    try {
      ids = installer.listTransactions(options.prefix);
    } catch (error) {
      console.error(`  aigentry rollback: ${reasonOf(error)}`);
      return EXIT.FAILED;
    }
    if (options.json) {
      console.log(JSON.stringify({ schema: 'aigentry.rollback/v1', transactions: ids }, null, 2));
    } else {
      process.stdout.write(`\n  aigentry rollback — ${ids.length} transaction(s) under this prefix\n\n`);
      for (const id of ids) process.stdout.write(`  ${id}\n`);
      process.stdout.write('\n');
    }
    return EXIT.OK;
  }

  if (!options.transaction) {
    console.error('  aigentry rollback: --transaction ID is required (list them with --list)\n' +
      '  Usage: aigentry rollback --prefix DIR --transaction ID');
    return EXIT.USAGE;
  }
  let receipt;
  try {
    receipt = installer.revertTransaction({
      prefix: options.prefix,
      id: options.transaction,
      force: Boolean(options.force)
    });
  } catch (error) {
    console.error(`  aigentry rollback: ${reasonOf(error)}`);
    return EXIT.FAILED;
  }
  if (options.json) console.log(JSON.stringify(receipt, null, 2));
  else process.stdout.write(installer.renderRollback(receipt));
  return EXIT.OK;
}

/**
 * `runtime <op> --sha256 <hex>` — the opt-in local engine route (task 1384).
 *
 * Deliberately absent from helpText(): it is an opt-in local route, not a
 * product surface, and `runtime --help` documents it for whoever opted in. All
 * of its behaviour — the allowlist, the one-payload stdin, the fixed
 * package-local engine path, the mandatory digest — lives in the adapter; this
 * function only hands over argv and the package root, and reports no detail of
 * its own. No other verb, no existing output and no exit code is affected.
 *
 * @returns {Promise<number>} exit code: 0 result · 1 failure · 2 usage
 */
async function runtimeVerb(args, prefix) {
  let runRuntimeVerb;
  try {
    ({ runRuntimeVerb } = await import(MODULE_URL.runtimeCli));
  } catch {
    console.error('  aigentry runtime: route unavailable');
    return EXIT.FAILED;
  }
  return runRuntimeVerb({ args, metaRoot: META_ROOT, prefix });
}

function helpText(prefix) {
  return `
  aigentry — Sovereign Brain OS for AI Agents

  Usage:
    ${prefix}              Show ecosystem status
    ${prefix} status       Show ecosystem status
    ${prefix} status --terminal [--json]  Show this process's terminal evidence
    aigentry compat       Compatibility preflight (read-only)
    ${prefix} doctor       Read-only health + compatibility report
    aigentry preflight    Compatibility + installability preflight (read-only)
    aigentry install      Plan (default) or apply an install from local artifacts
    aigentry update       Plan (default) or apply an update from local artifacts
    aigentry rollback     Revert a committed install/update transaction
    ${prefix} start        Start the local UI runtime in the foreground
    aigentry sync         Journal summary, counts only (read-only)
    aigentry peer <enqueue|status|once|serve> --dir DIR
                          Supervised device sync (private configuration on fd 3)
    aigentry peer retained --dir DIR
                          Count locally observed retained conflicts (existing client, fd 3)
    aigentry devices      Device admission summary, counts only (read-only)
    aigentry backup       Back up or restore a store via the recovery module
    ${prefix} version      Show version
    ${prefix} help         Show this help

  Options:
    --json                Machine-readable output (every reporting verb)
    --store DIR           Journal directory to inspect (sync, devices)
    --restore             Restore instead of back up (backup)
    --prefix DIR          Install prefix; packages land in DIR/node_modules
    --artifacts DIR       Local artifact root holding index.json (no download)
    --only NAME           Restrict to one component; repeatable (install, update)
    --apply               Actually write the plan (install, update); default is plan only
    --transaction ID      Transaction to revert (rollback); --list shows them
    --data DIR            Existing data directory for the local UI runtime (start)
    --port N              Port 1024-65535 for the local UI runtime (start)
    --dry-run             Resolve and validate, start nothing (start)
    --force               Override preflight for apply or start. Cannot override a blocked plan.

  Inspection and recovery:
    aigentry sync --store DIR
    aigentry devices --store DIR
    aigentry backup SOURCE NEW_DIRECTORY
    aigentry backup --restore SOURCE NEW_DIRECTORY

  Install, update, rollback and start:
    aigentry preflight --prefix DIR --artifacts DIR
    aigentry install --prefix DIR --artifacts DIR            (plan only)
    aigentry install --prefix DIR --artifacts DIR --apply    (one transaction)
    aigentry update  --prefix DIR --artifacts DIR --apply
    aigentry rollback --prefix DIR --list
    aigentry rollback --prefix DIR --transaction ID
    ${prefix} start --data DIR --port N

  Ecosystem modules:
    telepty         Session transport + IPC
    devkit          Installer + orchestrator
    brain           Memory persistence (MCP)
    deliberation    Multi-AI debate (MCP)

  Optional components (installed separately): orchestrator, logger
  Archived optional terminal: aterm (detection only via status and doctor)

  compat/doctor are read-only: they read package.json files and PATH, open no network
  connection, spawn no process and never install, update, start or restart anything.
  A reported version says what is on disk — it is not proof that an install succeeded.

  sync/devices are read-only too: they require an existing journal directory (they never
  create one), append nothing, print aggregate counts only — never a record body, a proof,
  a path or anything credential-like — and fail closed when the journal is unavailable,
  shared with real task data or of an unrecognized layout. backup/restore do the work in
  modules/recovery/backup.mjs and report only what that module reported.

  install/update plan by default and write only with --apply. They install from local
  artifacts whose sha256 tree digest matches the digest index.json declares: nothing is
  downloaded, no archive tool runs and no command string is ever built. An --apply runs as
  one transaction — staged copy, verify, then rename — that rolls itself back completely if
  any step fails, keeps every displaced tree, and is revertible later with rollback. An
  independently installed component outside the prefix (the independent telepty) is
  reported and left untouched. A placed tree is a verified copy, not proof that it runs.

  start runs "node apps/server/main.mjs --data <dir> --port <n>" in the foreground when
  that runtime is part of this package: an argv array, never a shell, no daemon, no
  service registration, and neither the prefix nor the data directory is ever created.

  Exit codes: 0 ok · 1 failed/blocked · 2 usage · 7 inconclusive

  Install everything:
    npm i -g @dmsdc-ai/aigentry
`;
}

/**
 * Synchronous CLI: every 0.1.1 verb plus compat/doctor, with unchanged output and exit
 * codes. The verbs that need a dynamic import (backup/sync/devices) live on mainAsync();
 * calling them here fails closed rather than returning a promise where a number is expected.
 * @returns {number} exit code
 */
function main(args = process.argv.slice(2), prefix = 'aigentry') {
  const cmd = args[0] || 'status';
  const rest = args.slice(1);
  const reporting = cmd === 'status' || cmd === 's' || cmd === 'compat' || cmd === 'doctor';

  let json = false;
  if (reporting) {
    for (const a of rest) {
      if (a === '--json') json = true;
      else {
        const command = cmd === 'compat' ? 'aigentry' : prefix;
        console.error(`  ${command} ${cmd}: unknown option ${a}\n  Run: ${command} help`);
        return EXIT.USAGE;
      }
    }
  }

  if (cmd === 'version' || cmd === '-v' || cmd === '--version') {
    console.log(require('../package.json').version);
    return EXIT.OK;
  }
  if (cmd === 'help' || cmd === '-h' || cmd === '--help') {
    console.log(helpText(prefix));
    return EXIT.OK;
  }
  if (!reporting) {
    if (ASYNC_VERBS.includes(cmd)) {
      console.error(`  aigentry ${cmd}: this verb is asynchronous — call mainAsync()`);
      return EXIT.FAILED;
    }
    console.error(`  Unknown command: ${cmd}\n  Run: ${prefix} help`);
    return EXIT.FAILED;
  }

  let report;
  try {
    report = buildReport();
  } catch (error) {
    console.error(`  aigentry ${cmd}: ${(error && error.message) || error}`);
    return EXIT.FAILED;
  }
  if (cmd === 'compat') return compatVerb(report, json);
  if (cmd === 'doctor') return doctor(report, json);
  return status(report, json);
}

/**
 * Full CLI. A superset of main(): for every synchronous verb it returns exactly what
 * main() returns, and it additionally serves backup/sync/devices.
 * @returns {Promise<number>} exit code
 */
async function mainAsync(args = process.argv.slice(2), prefix = 'aigentry') {
  const cmd = args[0] || 'status';
  const rest = args.slice(1);

  if ((cmd === 'status' || cmd === 's') && rest.includes('--terminal')) {
    if (rest.some(arg => arg !== '--terminal' && arg !== '--json')) {
      console.error(`  Usage: ${prefix} status --terminal [--json]`);
      return EXIT.USAGE;
    }
    try {
      const { terminalObservation } = await import(MODULE_URL.terminals);
      const view = terminalObservation('cli');
      console.log(rest.includes('--json') ? JSON.stringify(view)
        : `family: ${view.family}  confidence: ${view.confidence}  origin: ${view.origin}  foreground: ${view.foreground}`);
      return EXIT.OK;
    } catch {
      console.error(`  ${prefix} status: terminal observation unavailable`);
      return EXIT.FAILED;
    }
  }

  if (cmd === 'peer') {
    if (rest.length !== 3 || !['enqueue', 'status', 'once', 'serve', 'retained'].includes(rest[0])
        || rest[1] !== '--dir' || !path.isAbsolute(rest[2])) {
      console.error(rest[0] === 'retained' ? '  Usage: aigentry peer retained --dir DIR'
        : '  Usage: aigentry peer <enqueue|status|once|serve> --dir DIR');
      return EXIT.USAGE;
    }
    try {
      const { runPeer } = await import(MODULE_URL.peer);
      if (await runPeer(rest[0], rest[2]) === 'uncertain') {
        console.error('aigentry peer: publication uncertain');
        return 75;
      }
      return EXIT.OK;
    } catch {
      console.error('  aigentry peer: operation refused');
      return EXIT.FAILED;
    }
  }

  if (cmd === 'runtime') return runtimeVerb(rest, prefix);

  if (cmd === 'backup') return backupVerb(rest);

  if (INSTALLER_SPEC[cmd]) {
    const parsed = parseInstallerArgs(cmd, rest);
    if (parsed.usage) {
      const command = cmd === 'start' ? prefix : 'aigentry';
      console.error(`  ${command} ${cmd}: ${parsed.usage}\n  Run: ${command} help`);
      return EXIT.USAGE;
    }
    if (cmd === 'preflight') return preflightVerb(parsed.options);
    if (cmd === 'start') return startVerb(parsed.options, prefix);
    if (cmd === 'rollback') return rollbackVerb(parsed.options);
    return installVerb(cmd, parsed.options);
  }

  if (cmd === 'sync' || cmd === 'devices') {
    let json = false;
    let store = null;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === '--json') json = true;
      else if (a === '--store') {
        store = rest[++i];
        if (store === undefined) {
          console.error(`  aigentry ${cmd}: --store requires a directory\n  Run: aigentry help`);
          return EXIT.USAGE;
        }
      } else if (a.startsWith('--store=')) store = a.slice('--store='.length);
      else {
        console.error(`  aigentry ${cmd}: unknown option ${a}\n  Run: aigentry help`);
        return EXIT.USAGE;
      }
    }
    if (store === null) {
      console.error(`  aigentry ${cmd}: --store DIR is required\n  Run: aigentry help`);
      return EXIT.USAGE;
    }
    return journalVerb(cmd, store, json);
  }

  return main(args, prefix);
}

if (require.main === module) {
  mainAsync().then((code) => { process.exitCode = code; }, (error) => {
    console.error(`  aigentry: ${(error && error.message) || error}`);
    process.exitCode = EXIT.FAILED;
  });
}

module.exports = {
  main, mainAsync, buildReport, observe, independentRoots, onPath, EXIT,
  readJournal, syncSummary, devicesSummary, JournalUnavailable,
  parseInstallerArgs, INSTALLER_SPEC, ASYNC_VERBS, META_ROOT
};
