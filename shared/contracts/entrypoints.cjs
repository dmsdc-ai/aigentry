'use strict';

// Reader for the old-entry-point compatibility table.
//
// Hard boundaries, asserted by tests/entrypoints.test.mjs:
//   * Node >= 18 builtins only (fs, path). No dependency, no component required.
//   * No network, no child process, no lifecycle: nothing is installed, started,
//     registered, migrated or deleted. An existing service, registration file or
//     user edit is never replaced automatically, so this module exports no
//     mutating function and hands out only frozen data.
//   * require-safe: requiring this file runs nothing and prints nothing. The
//     table is read from disk on first call, never at import time.
//   * It declares bin NAMES only. Verbs live in the verb vocabulary table and are
//     read by a separate reader; the two tables are asserted disjoint.
//
// A row is a declaration of recorded ownership. It is never evidence that the
// name is installed or that its implementation runs.

const fs = require('fs');
const path = require('path');

/** Sentinel for "this table says nothing about that name". Never an error. */
const ABSENT = 'absent';

const TABLE_FILE = path.join(__dirname, 'entrypoints.json');
const MAX_TABLE_BYTES = 1024 * 1024;

/** Refusal codes. The prefix is the provisional block's `errorPrefix`. */
const ERRORS = Object.freeze({
  NOT_DECLARED: 'entrypoints/not_declared',
  CYCLE_DETECTED: 'entrypoints/cycle_detected',
  DUPLICATE_BIN: 'entrypoints/duplicate_bin',
  ALIAS_TARGET_MISSING: 'entrypoints/alias_target_missing'
});

/** Required per-row fields, read from the shipped table's provisional block. */
const CORE_FIELDS = Object.freeze(['bin', 'pkg', 'implemented_by', 'original_consumer',
  'install_location', 'replaceable', 'alias_of', 'is_installer', 'registration_command']);

let cached = null;

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

function refuse(code, message, detail) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  if (detail) err.detail = Object.freeze({ ...detail });
  return err;
}

/** The shipped table, loaded on first use and frozen. Never loaded at import. */
function table() {
  if (cached === null) {
    const stat = fs.statSync(TABLE_FILE);
    if (stat.size > MAX_TABLE_BYTES) throw refuse(ERRORS.NOT_DECLARED, `entrypoints.json is larger than ${MAX_TABLE_BYTES} bytes`);
    cached = deepFreeze(JSON.parse(fs.readFileSync(TABLE_FILE, 'utf8')));
  }
  return cached;
}

/** The provisional names this table uses, in the one place they live. */
function PROVISIONAL() {
  return table().provisional;
}

function rowsOf(source) {
  const t = source && source.table ? source.table : table();
  const rows = t && Array.isArray(t.entrypoints) ? t.entrypoints : [];
  return rows;
}

/** The single row for `bin`, or null. Throws /duplicate_bin on two claims. */
function rowFor(bin, options) {
  const name = String(bin == null ? '' : bin);
  const matching = rowsOf(options).filter((r) => r && r.bin === name);
  if (matching.length > 1) {
    throw refuse(ERRORS.DUPLICATE_BIN, `${matching.length} rows claim the bin ${name}`, { bin: name, rows: matching.length });
  }
  return matching.length === 1 ? matching[0] : null;
}

/** → { bin, implemented_by, pkg, replaceable, is_installer } or 'absent'. */
function resolve(bin, options) {
  const row = rowFor(bin, options);
  if (row === null) return ABSENT;
  return Object.freeze({
    bin: row.bin,
    implemented_by: row.implemented_by,
    pkg: row.pkg,
    replaceable: row.replaceable,
    is_installer: row.is_installer
  });
}

/**
 * The alias chain starting at `bin`, nearest first. Stops at the first repeated
 * name with exactly ONE /cycle_detected naming both ends, and visits no further
 * name after it.
 */
function aliasChain(bin, options) {
  const onVisit = options && typeof options.onVisit === 'function' ? options.onVisit : null;
  const chain = [];
  const seen = new Set();
  let current = String(bin == null ? '' : bin);
  for (;;) {
    if (seen.has(current)) {
      const from = chain[chain.length - 1];
      throw refuse(ERRORS.CYCLE_DETECTED,
        `the wrappers ${from} and ${current} point at each other; resolution stops here`,
        { from, to: current, chain: chain.slice() });
    }
    seen.add(current);
    chain.push(current);
    if (onVisit) onVisit(current);
    const row = rowFor(current, options);
    if (row === null) {
      if (chain.length === 1) return ABSENT;
      throw refuse(ERRORS.ALIAS_TARGET_MISSING,
        `${chain[chain.length - 2]} is an alias of ${current}, which is not declared`,
        { bin: chain[chain.length - 2], alias_of: current });
    }
    if (row.alias_of === null || row.alias_of === undefined) return Object.freeze(chain);
    current = String(row.alias_of);
  }
}

/** True when the name runs an installer, so a caller can refuse it. */
function isInstaller(bin, options) {
  const row = rowFor(bin, options);
  return row === null ? false : row.is_installer === true;
}

/** The status query for `bin`, or 'absent'. An installer never has one. */
function statusCommand(bin, options) {
  const row = rowFor(bin, options);
  if (row === null || row.is_installer === true) return ABSENT;
  const value = row.status_command;
  return typeof value === 'string' && value.length > 0 ? value : ABSENT;
}

/**
 * What would take over from `bin`, or 'absent'. Always 'absent' for a row marked
 * replaceable: false; this module never performs or plans a replacement.
 */
function successorOf(bin, options) {
  const row = rowFor(bin, options);
  if (row === null || row.replaceable !== true) return ABSENT;
  const value = row.replaced_by;
  return typeof value === 'string' && value.length > 0 ? value : ABSENT;
}

/** All refusals a table earns, worst first; [] when it is sound. */
function validate(source) {
  const rows = rowsOf(source && source.entrypoints ? { table: source } : source);
  const errors = [];
  const counts = new Map();
  for (const row of rows) {
    const name = row && row.bin;
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  for (const [name, count] of counts) {
    if (count > 1) errors.push({ code: ERRORS.DUPLICATE_BIN, message: `${count} rows claim the bin ${name}`, bin: name });
  }
  if (errors.length > 0) return errors;

  for (const row of rows) {
    for (const field of CORE_FIELDS) {
      if (!row || !Object.prototype.hasOwnProperty.call(row, field) || row[field] === undefined) {
        errors.push({ code: ERRORS.NOT_DECLARED, message: `row ${row && row.bin}: ${field} is not declared`, bin: row && row.bin, field });
      }
    }
  }
  if (errors.length > 0) return [errors[0]];

  const reported = new Set();
  for (const row of rows) {
    if (row.alias_of === null || row.alias_of === undefined) continue;
    try {
      aliasChain(row.bin, { table: { entrypoints: rows } });
    } catch (e) {
      const ends = e.detail ? [e.detail.from, e.detail.to].sort().join('|') : row.bin;
      if (reported.has(ends)) continue;
      reported.add(ends);
      errors.push({ code: e.code, message: e.message, bin: row.bin });
    }
  }
  return errors;
}

module.exports = { ERRORS, PROVISIONAL, table, resolve, aliasChain, isInstaller, statusCommand, successorOf, validate };
