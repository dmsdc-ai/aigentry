/**
 * Transactional apply and rollback for the aigentry installer. Node >=18, ESM, core only.
 *
 *   import { applyPlan, revertTransaction } from './transaction.mjs';
 *   const receipt = applyPlan({ plan, prefix });          // all steps, or none
 *   const reverted = revertTransaction({ prefix, id });   // put the previous tree back
 *
 * Guarantee: a plan is applied completely or not at all. The work is split into a staging
 * phase that only ever writes inside a private transaction directory, and a commit phase
 * made exclusively of `rename(2)` calls inside the prefix - same filesystem, so each hand
 * over is atomic and each one is undoable by renaming back. If any step of either phase
 * throws, every rename already made is reversed in order before the error is re-raised,
 * so the prefix is left exactly as it was found.
 *
 *   <prefix>/.aigentry-tx/<id>/journal      append-only record of every rename, fsynced
 *   <prefix>/.aigentry-tx/<id>/stage/<n>    the staged new tree, verified before it moves
 *   <prefix>/.aigentry-tx/<id>/backup/<n>   the tree that was displaced, kept, never deleted
 *
 * Nothing is ever deleted: a displaced tree is moved into `backup/` and stays there, which
 * is what makes `revertTransaction` possible long after the fact and what makes a wrong
 * install recoverable without a download. The journal records the content digest of every
 * tree that was placed, so a revert refuses when the tree on disk is no longer the tree
 * this transaction put there.
 *
 * No network, no download, no archive tool, no spawned process and no shell: every
 * operation is a `node:fs` call with an explicit path argument.
 */
import * as fs from 'node:fs';
import compat from '../../shared/contracts/compat.cjs';
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

import { isArchivedTerminal, isWritingStep } from './plan.mjs';
import {
  copyTree, digestManagedTree, insideArchivedTerminal, isPackageName,
  syncDirectory, validRelativePath, verifyArtifact
} from './artifacts.mjs';

export const TX_DIRECTORY = '.aigentry-tx';
export const TX_SCHEMA = 'aigentry.installer.tx/v1';
const JOURNAL_FILE = 'journal';
const ID_RE = /^tx-\d{8}T\d{6}Z-[0-9a-f]{12}$/;

/** A refusal or a failed apply. `rolledBack` says whether the prefix was restored. */
export class TransactionError extends Error {
  constructor(reason, { rolledBack = false, cause = null, rollbackErrors = [] } = {}) {
    super(reason);
    this.name = 'TransactionError';
    this.reason = reason;
    this.rolledBack = rolledBack;
    this.rollbackErrors = rollbackErrors;
    if (cause) this.cause = cause;
  }
}

function check(condition, reason) {
  if (!condition) throw new TransactionError(reason);
}

const reasonOf = (error) => (error && (error.reason || error.message)) || String(error);

function newId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `tx-${stamp}-${randomBytes(6).toString('hex')}`;
}

/**
 * The prefix must already exist and be an owner-only real directory. It is never created:
 * an installer that silently creates its own target cannot be told apart from one that
 * installed into the wrong place.
 */
export function assertPrefix(prefix) {
  check(typeof prefix === 'string' && prefix.length > 0, 'no install prefix was given');
  const root = resolve(prefix);
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  check(Boolean(stat), 'the install prefix does not exist (it is never created by the installer)');
  check(!stat.isSymbolicLink(), 'the install prefix is a symlink');
  check(stat.isDirectory(), 'the install prefix is not a directory');
  if (typeof process.getuid === 'function') {
    check(stat.uid === process.getuid(), 'the install prefix has a foreign owner');
  }
  check(fs.realpathSync.native(root) === root, 'the install prefix is reached through a symlink');
  try {
    fs.accessSync(root, fs.constants.W_OK | fs.constants.X_OK);
  } catch {
    throw new TransactionError('the install prefix is not writable by this user');
  }
  return root;
}

/** `<prefix>/node_modules/<pkg>`, with the scope directory split out. */
export function targetPath(prefix, pkg) {
  return join(resolve(prefix), 'node_modules', ...pkg.split('/'));
}

/**
 * Why a target path cannot be written, or null when it can.
 * A symlink, a plain file or a foreign-owned directory is refused before any plan is
 * applied, so the commit phase never has to decide what to do with one.
 */
export function unsafeTargetReason(path) {
  const stat = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isSymbolicLink()) return 'the target path is a symlink';
  if (!stat.isDirectory()) return 'the target path exists and is not a directory';
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    return 'the target path has a foreign owner';
  }
  return null;
}

// Only a missing path permits installation. Never infer absence from a failed JSON read.
export function inspectTarget(prefix, pkg) {
  const root = targetPath(prefix, pkg);
  try {
    let path = resolve(prefix);
    for (const part of ['node_modules', ...pkg.split('/')]) {
      path = join(path, part);
      const reason = unsafeTargetReason(path);
      if (reason) return { reason };
    }
    const dir = fs.lstatSync(root, { bigint: true, throwIfNoEntry: false });
    if (!dir) return { target: null };
    const file = join(root, 'package.json');
    const metadata = fs.lstatSync(file, { bigint: true });
    if (!dir.isDirectory() || !metadata.isFile() || metadata.nlink !== 1n) {
      return { reason: 'expected a real directory and regular package.json' };
    }
    const target = compat.readInstalled(root, 'target', pkg);
    if (target?.identityMismatch) return { reason: `target package.json does not declare the name ${pkg}` };
    if (!target || !compat.parseVersion(target.version)) {
      return { reason: 'occupied target has unreadable or invalid package.json or version' };
    }
    // Serializable across a plan round trip, including large filesystem inode numbers.
    const identity = [dir, metadata].map(st => `${st.dev}:${st.ino}:${st.ctimeNs}`).join('/');
    return { target: { ...target, identity } };
  } catch {
    return { reason: 'cannot inspect target directory or package.json' };
  }
}

// Validate caller-supplied plans and journal records before creating any transaction files.
function checkManagedTarget(prefix, record) {
  const { pkg, name, target } = record;
  check(!isArchivedTerminal(pkg) && !isArchivedTerminal(name), 'aterm is archived and detection-only');
  check(isPackageName(pkg) && !pkg.split('/').some(part => part.endsWith('.')),
    'invalid transaction package name');
  const expected = targetPath(prefix, pkg);
  check(target == null || target === expected, `${pkg}: conflicting transaction target`);
}

function checkTransactionRoot(prefix) {
  check(!insideArchivedTerminal(prefix), 'the prefix is inside the archived aterm package');
  const reason = unsafeTargetReason(join(prefix, TX_DIRECTORY));
  check(!reason, `unsafe transaction directory: ${reason}`);
}

function managedDigest(root) {
  try {
    return digestManagedTree(root).digest;
  } catch (error) {
    throw new TransactionError(`cannot inspect managed tree: ${reasonOf(error)}`, { cause: error });
  }
}

function checkSource(base, step) {
  const { root, path, version } = step.artifact;
  check(typeof base === 'string' && isAbsolute(base) && validRelativePath(path)
    && root === join(base, ...path.split('/')), 'artifact outside the declared store');
  return checkPackageIdentity(root, step.pkg, version);
}

function checkPackageIdentity(root, pkg, version) {
  const digest = managedDigest(root);
  const file = join(root, 'package.json');
  check(fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()
    && fs.lstatSync(file, { throwIfNoEntry: false })?.isFile(),
    `${pkg}: expected a real package directory and regular package.json`);
  const metadata = compat.readInstalled(root, 'transaction', pkg);
  check(metadata && !metadata.identityMismatch && metadata.version === version,
    `${pkg}: conflicting package.json identity or version`);
  return digest;
}

function checkPreimage(prefix, step, expectVacant = step.state === 'install') {
  const { target, reason } = inspectTarget(prefix, step.pkg);
  check(!reason, `${step.pkg}: ${reason}`);
  if (expectVacant) {
    check(!target, `${step.pkg}: install target is now occupied`);
  } else {
    check(target && target.version === step.from && target.identity === step.preimage,
      `${step.pkg}: update target changed since planning`);
    managedDigest(target.root);
  }
}

function requireVacant(path) {
  check(!fs.lstatSync(path, { throwIfNoEntry: false }), 'replacement target is occupied');
}

// ── journal ─────────────────────────────────────────────────────────────────

/** Append one record and fsync it. The journal is the only authority a revert trusts. */
function append(txRoot, record) {
  const line = JSON.stringify({ at: new Date().toISOString(), ...record }) + '\n';
  const file = join(txRoot, JOURNAL_FILE);
  const fd = fs.openSync(file, 'a', 0o600);
  try {
    fs.writeFileSync(fd, line);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return record;
}

/** Read a transaction journal. Refuses an unknown id rather than scanning the prefix. */
export function loadTransaction(prefix, id) {
  return readTransaction(prefix, id, false);
}

function readTransaction(prefix, id, strict) {
  check(typeof id === 'string' && ID_RE.test(id), 'the transaction id has an unrecognized form');
  check(!unsafeTargetReason(join(resolve(prefix), TX_DIRECTORY)), 'unsafe transaction directory');
  const txRoot = join(resolve(prefix), TX_DIRECTORY, id);
  const stat = fs.lstatSync(txRoot, { throwIfNoEntry: false });
  check(Boolean(stat) && stat.isDirectory() && !stat.isSymbolicLink(),
    'no transaction with that id exists under this prefix');
  const file = join(txRoot, JOURNAL_FILE);
  const journal = fs.lstatSync(file, { throwIfNoEntry: false });
  check(journal?.isFile() && journal.nlink === 1,
    'the transaction has no journal');
  const records = [];
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  if (strict) check(lines.pop() === '', 'truncated transaction journal');
  for (const line of lines) {
    if (!strict && !line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (!row || typeof row !== 'object' || Array.isArray(row)
        || (strict && JSON.stringify(row) !== line)) throw new SyntaxError();
      records.push(row);
    } catch {
      throw new TransactionError('the transaction journal holds an invalid record');
    }
  }
  check(records.length > 0 && records[0].step === 'begin', 'the transaction journal has no begin record');
  return Object.freeze({ id, prefix: resolve(prefix), txRoot, records: Object.freeze(records) });
}

/** Transaction ids under a prefix, oldest first. Returns [] when none were ever made. */
export function listTransactions(prefix) {
  const base = join(resolve(prefix), TX_DIRECTORY);
  if (!fs.lstatSync(base, { throwIfNoEntry: false })?.isDirectory()) return [];
  return fs.readdirSync(base).filter((name) => ID_RE.test(name)).sort();
}

const lastStep = (records, step) => records.filter((r) => r.step === step).pop() || null;

// ── apply ───────────────────────────────────────────────────────────────────

/**
 * Apply a plan under one prefix: stage, verify, then commit by rename. All or nothing.
 *
 * @param {object} input
 * @param {object} input.plan   a plan from plan.mjs whose verdict is not `blocked`
 * @param {string} input.prefix the install prefix (must exist)
 * @param {(entry:object)=>object} [input.verify] artifact verifier (defaults to the real one)
 * @returns {object} receipt — what was placed, what was displaced, where the journal is
 */
export function applyPlan(input) {
  const plan = input.plan;
  check(Boolean(plan) && Array.isArray(plan.steps), 'no plan was given');
  check(plan.verdict !== 'blocked', 'the plan is blocked; it must not be applied');
  const prefix = assertPrefix(input.prefix);
  check(resolve(plan.prefix) === prefix, 'the plan was built for a different prefix');
  const verify = input.verify || verifyArtifact;

  checkTransactionRoot(prefix);
  // Snapshot the fields used after verification callbacks run.
  const writes = plan.steps.filter(isWritingStep).map(step => ({
    ...step, artifact: step.artifact && { ...step.artifact }
  }));
  check(writes.length > 0, 'the plan writes nothing; there is no transaction to run');
  const { action, artifactRoot } = plan;
  const packages = new Set();
  for (const step of writes) {
    check(!packages.has(step.pkg), 'duplicate transaction package');
    packages.add(step.pkg);
    checkManagedTarget(prefix, step);
    check(Boolean(step.artifact) && typeof step.artifact.root === 'string' && step.artifact.root.length > 0,
      `${step.pkg}: the plan step carries no resolved artifact tree`);
    check(step.artifact.pkg == null || step.artifact.pkg === step.pkg,
      `${step.pkg}: conflicting artifact package`);
    check(!isArchivedTerminal(step.artifact.name), 'aterm is archived and detection-only');
    check(['install', 'update'].includes(action) && typeof step.artifact.version === 'string'
      && compat.parseVersion(step.artifact.version)
      && (step.state !== 'install' || (action === 'install' && step.from === null)),
      'inconsistent transaction plan');
    checkPreimage(prefix, step);
    checkSource(artifactRoot, step);
  }

  const id = newId();
  const txRoot = join(prefix, TX_DIRECTORY, id);
  fs.mkdirSync(txRoot, { mode: 0o700, recursive: true });
  syncDirectory(txRoot);
  const stageRoot = join(txRoot, 'stage');
  const backupRoot = join(txRoot, 'backup');
  fs.mkdirSync(stageRoot, { mode: 0o700 });
  fs.mkdirSync(backupRoot, { mode: 0o700 });

  append(txRoot, {
    step: 'begin',
    schema: TX_SCHEMA,
    id,
    action,
    prefix,
    artifactRoot,
    components: writes.map((step) => ({ pkg: step.pkg, from: step.from, to: step.artifact.version }))
  });

  /** Renames already made, newest last. Replayed backwards to undo the commit phase. */
  const done = [];
  const staged = [];

  try {
    // Phase 1 — stage. Only the transaction directory is written.
    writes.forEach((step, position) => {
      const slot = String(position + 1);
      const trusted = verify({
        pkg: step.pkg,
        version: step.artifact.version,
        digest: step.artifact.digest,
        root: step.artifact.root
      });
      const stagePath = join(stageRoot, slot);
      if (verify !== verifyArtifact) {
        check(checkSource(artifactRoot, step) === trusted.digest, 'artifact changed during verification');
      }
      check(fs.realpathSync.native(stageRoot) === stageRoot, 'unsafe staging directory');
      const copy = copyTree(step.artifact.root, stagePath);
      check(copy.digest === trusted.digest,
        `${step.pkg}: the staged copy does not match the verified artifact`);
      staged.push({ slot, step, stagePath, digest: copy.digest });
      append(txRoot, {
        step: 'staged', slot, pkg: step.pkg, version: step.artifact.version, digest: copy.digest
      });
    });

    // Phase 2 — commit. Renames only, each one journalled before the next begins.
    for (const item of staged) {
      const target = targetPath(prefix, item.step.pkg);
      const parent = dirname(target);
      // node_modules/ and a scope directory are created one level at a time and each level
      // is journalled, so a rollback removes exactly the levels this transaction added.
      checkPreimage(prefix, item.step);
      if (item.step.state === 'install') {
        for (const created of createChain(prefix, parent)) {
          done.push({ kind: 'mkdir', path: created });
          append(txRoot, { step: 'mkdir', slot: item.slot, path: created });
        }
      } else {
        const backupPath = join(backupRoot, item.slot);
        check(fs.realpathSync.native(backupRoot) === backupRoot, 'unsafe backup directory');
        requireVacant(backupPath);
        // the crash-window refusal: write-ahead. The rename below is the first irreversible act of
        // this slot, and until now the journal learned of it only afterwards — a
        // crash in between left a moved tree with nothing in the journal to say so,
        // and the strict replay then refused to revert the prefix forever. The
        // intent names the move precisely enough that a replay can look at the two
        // possible worlds (rename done / not done) and undo whichever it finds.
        append(txRoot, {
          step: 'intent', slot: item.slot, move: 'displaced', pkg: item.step.pkg, target,
          backup: backupPath, version: item.step.from
        });
        fs.renameSync(target, backupPath);
        done.push({ kind: 'displaced', target, backupPath });
        append(txRoot, {
          step: 'displaced', slot: item.slot, pkg: item.step.pkg, target,
          backup: backupPath, version: item.step.from
        });
      }
      check(checkPackageIdentity(item.stagePath, item.step.pkg, item.step.artifact.version) === item.digest,
        'staged artifact changed before placement');
      checkPreimage(prefix, item.step, true);
      // the crash-window refusal: the same write-ahead for the placing rename.
      append(txRoot, {
        step: 'intent', slot: item.slot, move: 'placed', pkg: item.step.pkg, target,
        version: item.step.artifact.version, digest: item.digest
      });
      fs.renameSync(item.stagePath, target);
      done.push({ kind: 'placed', target, stagePath: item.stagePath });
      append(txRoot, {
        step: 'placed', slot: item.slot, pkg: item.step.pkg, target,
        version: item.step.artifact.version, digest: item.digest
      });
      syncDirectory(parent);
    }

    append(txRoot, { step: 'committed', id, placed: staged.length });
  } catch (error) {
    const rollbackErrors = undo(done);
    append(txRoot, {
      step: rollbackErrors.length ? 'rollback-incomplete' : 'rolled-back',
      reason: reasonOf(error),
      undone: done.length,
      errors: rollbackErrors
    });
    throw new TransactionError(
      `${reasonOf(error)} — ${rollbackErrors.length
        ? `ROLLBACK INCOMPLETE: ${rollbackErrors.length} step(s) could not be reversed; see ${join(txRoot, JOURNAL_FILE)}`
        : 'the prefix was rolled back to its previous state and nothing was installed'}`,
      { rolledBack: rollbackErrors.length === 0, cause: error, rollbackErrors }
    );
  }

  return Object.freeze({
    schema: TX_SCHEMA,
    id,
    prefix,
    transaction: txRoot,
    journal: join(txRoot, JOURNAL_FILE),
    action,
    placed: Object.freeze(staged.map((item) => Object.freeze({
      pkg: item.step.pkg,
      name: item.step.name,
      from: item.step.from,
      version: item.step.artifact.version,
      target: targetPath(prefix, item.step.pkg),
      digest: item.digest
    }))),
    displaced: Object.freeze(done.filter((op) => op.kind === 'displaced')
      .map((op) => Object.freeze({ target: op.target, backup: op.backupPath }))),
    verified: true,
    committed: true
  });
}

/**
 * Create every missing directory between `base` (which must exist) and `leaf`, one level
 * at a time, 0700 and fsynced.
 * @returns {string[]} the directories actually created, shallowest first
 */
function createChain(base, leaf) {
  const missing = [];
  for (let current = leaf; current !== base && current !== dirname(current); current = dirname(current)) {
    if (fs.lstatSync(current, { throwIfNoEntry: false })) break;
    missing.unshift(current);
  }
  for (const directory of missing) {
    fs.mkdirSync(directory, { mode: 0o700 });
    syncDirectory(directory);
  }
  return missing;
}

/** Reverse a list of commit-phase renames, newest first. Returns the failures. */
function undo(operations) {
  const errors = [];
  for (let i = operations.length - 1; i >= 0; i -= 1) {
    const op = operations[i];
    try {
      if (op.kind === 'placed') {
        managedDigest(op.target);
        requireVacant(op.stagePath);
        fs.renameSync(op.target, op.stagePath);
      } else if (op.kind === 'displaced') {
        managedDigest(op.backupPath);
        requireVacant(op.target);
        fs.renameSync(op.backupPath, op.target);
      } else if (op.kind === 'mkdir' && fs.readdirSync(op.path).length === 0) fs.rmdirSync(op.path);
    } catch (error) {
      errors.push({ kind: op.kind, path: op.target || op.path, reason: reasonOf(error) });
    }
  }
  return errors;
}

// ── revert a committed transaction ──────────────────────────────────────────

const NEVER_COMMITTED = 'that transaction was never committed; there is nothing to revert';

// Consume exactly the v1 writer's sequence. No path from a journal is opened
// until every declaration, stage, move and the terminal commit agree.
function committedMoves({ records, prefix, id, txRoot }) {
  let cursor = 0;
  function take(step, fields) {
    if (step !== 'rolled-back') refuseRolledBack();
    const row = records[cursor++];
    check(typeof row?.at === 'string' && Number.isFinite(Date.parse(row.at))
      && new Date(row.at).toISOString() === row.at
      && isDeepStrictEqual(row, { at: row.at, step, ...fields }),
      `invalid transaction record ${cursor} (expected ${step})`);
    return row;
  }
  // A failed apply that undid every move closes its journal with one `rolled-back` record,
  // wherever it stopped. Reached here, everything before that record has replayed, so the
  // refusal can say why. The record must count every journalled move and the files must agree;
  // `rollback-incomplete` is never read as nothing to revert.
  function refuseRolledBack() {
    if (cursor !== records.length - 1 || records[cursor].step !== 'rolled-back') return;
    const slots = records.filter(row => row.step === 'staged').map(row => row.slot);
    const moves = records.filter(row => ['mkdir', 'displaced', 'placed'].includes(row.step));
    take('rolled-back', { reason: String(records[cursor].reason), undone: moves.length, errors: [] });
    const [stage, backup] = ['stage', 'backup'].map(name => {
      const directory = join(txRoot, name);
      return fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()
        ? fs.readdirSync(directory) : null;
    });
    check(backup?.length === 0 && stage && slots.every(slot => stage.includes(slot)),
      'the journal says that transaction was rolled back, but its files do not agree');
    throw new TransactionError(NEVER_COMMITTED);
  }

  const { action, artifactRoot, components } = records[0];
  check(['install', 'update'].includes(action) && typeof artifactRoot === 'string'
    && isAbsolute(artifactRoot) && Array.isArray(components) && components.length > 0,
    'invalid transaction declaration');
  take('begin', { schema: TX_SCHEMA, id, action, prefix, artifactRoot, components });
  const seen = new Set();
  const validVersion = value => typeof value === 'string' && compat.parseVersion(value);
  for (const component of components) {
    const { pkg, from, to } = component || {};
    checkManagedTarget(prefix, { pkg });
    check(isDeepStrictEqual(component, { pkg, from, to }) && !seen.has(pkg)
      && validVersion(to) && (from === null ? action === 'install' : validVersion(from)),
      'invalid or duplicate transaction component');
    seen.add(pkg);
  }
  const stages = components.map(({ pkg, to }, index) => {
    refuseRolledBack();
    const slot = String(index + 1);
    const digest = records[cursor]?.digest;
    check(typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest), 'invalid staged digest');
    return take('staged', { slot, pkg, version: to, digest });
  });

  const placed = [];
  const displaced = [];
  const parents = new Set();
  // the crash-window refusal. A journal may legally stop at one unfulfilled intent: the writer
  // appends the intent, then renames, then appends the fulfilment, so a crash in
  // that window ends the file on an intent whose move may or may not have been
  // made. At most one such record can exist, it can only be the last one, and
  // `pending` carries it to the revert, which decides from the filesystem.
  //
  // The record is also *optional*, because a journal written before the crash-window refusal has
  // none and must still replay: a transaction this installer committed yesterday
  // is exactly the one an operator reverts today. Where an intent is present it is
  // held to its move; where the file has none, the moves are read as before.
  let pending = null;
  const intent = (move, fields) => {
    if (records[cursor]?.step !== 'intent') return null;
    const row = take('intent', { move, ...fields });
    if (cursor === records.length) pending = row;
    return row;
  };
  for (const { slot, pkg, version, digest } of stages) {
    const target = targetPath(prefix, pkg);
    const from = components[Number(slot) - 1].from;
    const chain = [join(prefix, 'node_modules')];
    if (pkg.includes('/')) chain.push(dirname(target));
    // Only a suffix of previously unseen parents can be created on install.
    let creating = false;
    for (const path of chain) {
      if (from === null && !parents.has(path) && (creating ||
          (records[cursor]?.step === 'mkdir' && records[cursor].path === path))) {
        take('mkdir', { slot, path });
        creating = true;
      }
      parents.add(path);
    }
    const backup = join(txRoot, 'backup', slot);
    if (from !== null) {
      intent('displaced', { slot, pkg, target, backup, version: from });
      if (pending) break;
      displaced.push(take('displaced', { slot, pkg, target, backup, version: from }));
    }
    intent('placed', { slot, pkg, target, version, digest });
    if (pending) break;
    placed.push(take('placed', { slot, pkg, target, version, digest }));
  }
  if (!pending) {
    take('committed', { id, placed: placed.length });
    check(cursor === records.length, 'unexpected records after commit');
  }
  return { placed, displaced, pending };
}

function checkInstalled(prefix, record, force) {
  const inspected = inspectTarget(prefix, record.pkg);
  check(inspected.target, `${record.pkg}: ${inspected.reason || 'missing installed package'}`);
  const measured = managedDigest(record.target);
  check(inspected.target.version === record.version && (force || measured === record.digest),
    `${record.pkg}: the installed tree changed since this transaction placed it`);
}

function checkBackup(txRoot, record) {
  check(fs.realpathSync.native(txRoot) === txRoot
    && !unsafeTargetReason(join(txRoot, 'backup')) && !unsafeTargetReason(record.backup),
    'unsafe transaction backup');
  checkPackageIdentity(record.backup, record.pkg, record.version);
}

/**
 * Undo a committed transaction: every tree this transaction placed goes back out, and
 * every tree it displaced goes back in.
 *
 * Fails closed before touching anything. The transaction must be committed — or have
 * stopped inside the write-ahead window of a single rename (the crash-window refusal) — and not already
 * reverted, every tree it placed must still be on disk, and - unless `force` is set - must
 * still digest to exactly what the journal says was placed. A tree somebody else changed
 * since the install is not this transaction's to move.
 * @returns {object} receipt
 */
export function revertTransaction(input) {
  const prefix = assertPrefix(input.prefix);
  checkTransactionRoot(prefix);
  const tx = readTransaction(prefix, input.id, true);
  const force = Boolean(input.force);

  check(!lastStep(tx.records, 'reverted'), 'that transaction has already been reverted');
  const { placed, displaced, pending } = committedMoves(tx);
  // the crash-window refusal: either the transaction committed, or it stopped inside one rename's
  // write-ahead window. Anything else is still nothing to revert.
  check(Boolean(lastStep(tx.records, 'committed')) || Boolean(pending), NEVER_COMMITTED);
  const outRoot = join(tx.txRoot, 'reverted');
  const backupRoot = join(tx.txRoot, 'backup');
  const stageRoot = join(tx.txRoot, 'stage');
  check(!unsafeTargetReason(stageRoot) && !unsafeTargetReason(backupRoot)
    && !unsafeTargetReason(outRoot), 'unsafe transaction subdirectory');
  // the crash-window refusal. A pending intent has two possible worlds, and the filesystem says
  // which one happened: for a placing intent, whether the target is there; for a
  // displacing one, whether the backup is. The move that did happen is taken into
  // the lists below and undone like any other; the one that did not needs nothing
  // undone, and leaves its staged copy in the stage directory.
  let leftover = 0;
  if (pending) {
    const there = path => Boolean(fs.lstatSync(path, { throwIfNoEntry: false })?.isDirectory());
    const { slot, pkg, target, version, digest, backup } = pending;
    const fulfilled = pending.move === 'placed' ? there(target) : there(backup);
    if (fulfilled && pending.move === 'placed') placed.push({ slot, pkg, target, version, digest });
    if (fulfilled && pending.move === 'displaced') {
      displaced.push({ slot, pkg, target, backup, version });
    }
    leftover = pending.move === 'placed' && fulfilled ? 0 : 1;
    check(!leftover || fs.readdirSync(stageRoot).join() === slot,
      'the staged copy of the interrupted move is not where the journal left it');
  }
  check(fs.lstatSync(stageRoot, { throwIfNoEntry: false })?.isDirectory()
    && fs.readdirSync(stageRoot).length === leftover, 'inconsistent staging directory');
  check(fs.lstatSync(backupRoot, { throwIfNoEntry: false })?.isDirectory()
    && fs.readdirSync(backupRoot).length === displaced.length, 'inconsistent backup directory');
  requireVacant(outRoot);
  for (const record of placed) checkInstalled(prefix, record, force);
  for (const record of displaced) checkBackup(tx.txRoot, record);
  fs.mkdirSync(outRoot, { mode: 0o700 });

  const done = [];
  try {
    // Newest slot first. The loop is driven by the slots this transaction moved,
    // not by the placements alone: after the crash-window refusal a slot can have a displacement
    // with no placement — the crash fell between the two — and that backup has to
    // go back in just the same.
    const slots = [...new Set([...placed, ...displaced].map(r => r.slot))]
      .sort((a, b) => Number(a) - Number(b));
    for (let i = slots.length - 1; i >= 0; i -= 1) {
      const slot = slots[i];
      const record = placed.find(r => r.slot === slot);
      const back = displaced.find(r => r.slot === slot);
      const target = (record || back).target;
      const out = join(outRoot, slot);
      check(fs.realpathSync.native(outRoot) === outRoot && !unsafeTargetReason(outRoot),
        'unsafe revert directory');
      if (back) checkBackup(tx.txRoot, back);
      if (record) {
        requireVacant(out);
        checkInstalled(prefix, record, force);
        fs.renameSync(target, out);
        done.push({ kind: 'placed', target, stagePath: out });
      }
      if (back) {
        checkBackup(tx.txRoot, back);
        checkPreimage(prefix, back, true);
        fs.renameSync(back.backup, target);
        done.push({ kind: 'displaced', target, backupPath: back.backup });
      }
      syncDirectory(dirname(target));
    }
  } catch (error) {
    const errors = undo(done);
    append(tx.txRoot, {
      step: errors.length ? 'revert-incomplete' : 'revert-failed', reason: reasonOf(error), errors
    });
    throw new TransactionError(
      `${reasonOf(error)} — ${errors.length
        ? 'REVERT INCOMPLETE: the prefix is partially reverted'
        : 'the revert was undone and the prefix still holds this transaction'}`,
      { rolledBack: errors.length === 0, cause: error, rollbackErrors: errors }
    );
  }

  append(tx.txRoot, { step: 'reverted', id: tx.id, restored: displaced.length, removed: placed.length });
  return Object.freeze({
    schema: TX_SCHEMA,
    id: tx.id,
    prefix,
    transaction: tx.txRoot,
    journal: join(tx.txRoot, JOURNAL_FILE),
    reverted: true,
    removed: Object.freeze(placed.map((r) => r.pkg)),
    restored: Object.freeze(displaced.map((r) => ({ pkg: r.pkg, version: r.version || null })))
  });
}

/** Where a transaction keeps the trees it displaced. Exported for reporting only. */
export const backupRootOf = (prefix, id) => join(resolve(prefix), TX_DIRECTORY, id, 'backup');
