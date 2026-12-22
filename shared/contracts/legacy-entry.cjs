'use strict';

// The legacy-entry TRANSITION table reader.
//
// Hard boundaries, in the convention of compat.cjs:15-30 and entrypoints.cjs:
//   * Node >= 18 builtins only (fs, path). No dependency, no component require.
//   * No network, no socket, no spawn: `child_process` is never required.
//   * No mutation of any kind: 기존 서비스·등록 파일·사용자 편집을
//     자동 교체하지 않는다 — so this module exports no function that writes,
//     registers, migrates or deletes, and hands out only frozen data.
//   * require-safe: requiring this file runs nothing and prints nothing; the
//     table is read on first call, never at import time.
//   * It carries the transition only. The difference table (original consumer,
//     install location, replaceable, …) is entrypoints.json and is NOT restated.
//
// A row is a declaration of a recorded transition. It is never evidence that
// the old name is installed, that its implementation runs, or that any caller
// of it still exists.

const fs = require('fs');
const path = require('path');

const MAX_TABLE_BYTES = 1024 * 1024;
const SCHEMA = 'aigentry.legacy-entry/v1';
const TABLE_FILE = path.join(__dirname, 'legacy-entry.json');

/** "This table says nothing about that name." Never an error, never success. */
const ABSENT = 'absent';
/**
 * "Nobody has established this yet." Distinct from ABSENT (we looked and the
 * table has no row) and from an observed negative (we looked and it is false).
 */
const UNKNOWN = 'unknown';

const ERRORS = Object.freeze({
  NOT_DECLARED: 'legacy_entry/not_declared',
  DUPLICATE_NAME: 'legacy_entry/duplicate_name',
  MISSING_FIELD: 'legacy_entry/missing_field',
  UNKNOWN_NOTICE: 'legacy_entry/unknown_notice_id',
  REPLACEABLE_WITHOUT_LOCATION: 'legacy_entry/replaceable_without_location',
  BAD_SCHEMA: 'legacy_entry/bad_schema'
});

/** Every field a row must carry. A missing one is a refusal, not a default. */
const REQUIRED_FIELDS = Object.freeze([
  'old_bin', 'entrypoints_row', 'entrypoints_row_state', 'old_basis',
  'equivalent_path', 'equivalent_state', 'notice_id', 'location_evidence',
  'callers', 'deletion', 'revision_mix', 'registration_change'
]);

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

function refuse(code, detail) {
  const error = new Error(`${code}: ${detail}`);
  error.code = code;
  error.detail = detail;
  return error;
}

let cached = null;

/** The whole table, frozen. Read once. */
function table() {
  if (cached === null) {
    const stat = fs.statSync(TABLE_FILE);
    if (stat.size > MAX_TABLE_BYTES) {
      throw refuse(ERRORS.NOT_DECLARED, `legacy-entry.json is larger than ${MAX_TABLE_BYTES} bytes`);
    }
    const parsed = JSON.parse(fs.readFileSync(TABLE_FILE, 'utf8'));
    if (parsed.schema !== SCHEMA) throw refuse(ERRORS.BAD_SCHEMA, `expected ${SCHEMA}`);
    cached = deepFreeze(parsed);
  }
  return cached;
}

/** The provisional names of this unit, in the one place they live. */
function PROVISIONAL() {
  return table().provisional;
}

function rowsOf(source) {
  const t = source || table();
  const rows = t.legacy_entries;
  return Array.isArray(rows) ? rows : [];
}

/** The row for an old bin name, or null. Null means "not in this table". */
function rowFor(bin, source) {
  if (typeof bin !== 'string' || bin.length === 0) return null;
  return rowsOf(source).find((row) => row.old_bin === bin) ?? null;
}

/**
 * The one equivalent path for an old name (동일 의미의 경로 하나).
 * ABSENT when the table says nothing; UNKNOWN when the successor has not been
 * decided — never an empty string and never a silent fallback to the new entry.
 */
function equivalentOf(bin, source) {
  const row = rowFor(bin, source);
  if (row === null) return ABSENT;
  return row.equivalent_path === UNKNOWN ? UNKNOWN : row.equivalent_path;
}

/**
 * The notice an old name prints, composed from this file only (case 9: no
 * inline duplicate anywhere in lib/). ABSENT for a name with no row.
 */
function noticeFor(bin, source) {
  const row = rowFor(bin, source);
  if (row === null) return ABSENT;
  const t = source ? { provisional: table().provisional } : table();
  const text = t.provisional.notices[row.notice_id];
  if (typeof text !== 'string') throw refuse(ERRORS.UNKNOWN_NOTICE, row.notice_id);
  return text.replace('{equivalent_path}', row.equivalent_path);
}

/**
 * May this old entry be deleted? Only with its callers confirmed gone
 * (호출자 잔존이 미확인이면 삭제를 금지한다). The refusal names what is
 * unconfirmed rather than answering a bare false.
 */
function deletionVerdict(bin, source) {
  const row = rowFor(bin, source);
  if (row === null) return Object.freeze({ allowed: false, reason: ABSENT, unconfirmed: ['row'] });
  if (row.callers !== 'none_found') {
    return Object.freeze({
      allowed: false,
      reason: 'callers_' + row.callers,
      unconfirmed: row.callers === 'unconfirmed' ? ['callers'] : []
    });
  }
  return Object.freeze({ allowed: false, reason: 'deletion_not_this_unit', unconfirmed: [] });
}

/**
 * Which path to take when revisions are mixed (판 혼합이 불명확하면
 * 이전 경로를 유지한다). `unclear` keeps the PREVIOUS path — the case the spec
 * says is most likely to be implemented backwards.
 */
function pathForRevisionMix(bin, source) {
  const row = rowFor(bin, source);
  if (row === null) return ABSENT;
  if (row.revision_mix !== 'clear') {
    return Object.freeze({ take: 'previous', because: 'revision_mix_' + row.revision_mix });
  }
  return Object.freeze({ take: 'previous', because: 'transition_is_not_a_migration' });
}

/** A registration change happens only for a separately consented action. */
function registrationChange(bin, consent, source) {
  const row = rowFor(bin, source);
  if (row === null) return ABSENT;
  const consented = consent && consent.action === 'register' && consent.separately_consented === true;
  return Object.freeze({
    performed: false,
    would_require: 'separate_consent',
    consent_seen: Boolean(consented)
  });
}

/** Every refusal a table earns, worst first; [] when it is sound. */
function validate(source) {
  const rows = rowsOf(source);
  const errors = [];
  const seen = new Set();
  for (const row of rows) {
    for (const field of REQUIRED_FIELDS) {
      if (row[field] === undefined) {
        errors.push({ code: ERRORS.MISSING_FIELD, detail: `${row.old_bin ?? '?'}.${field}` });
      }
    }
    // Replaceability needs an observation, not a
    // declaration. A row that permits deleting the old name while the only
    // evidence for where that name lives is somebody's declaration would make
    // an unobserved fact carry a removal.
    if (row.deletion === 'allowed' && row.location_evidence !== 'measured') {
      errors.push({ code: ERRORS.REPLACEABLE_WITHOUT_LOCATION, detail: row.old_bin });
    }
    if (seen.has(row.old_bin)) {
      errors.unshift({ code: ERRORS.DUPLICATE_NAME, detail: row.old_bin });
    }
    seen.add(row.old_bin);
  }
  return Object.freeze(errors);
}

module.exports = {
  ABSENT, UNKNOWN, ERRORS, REQUIRED_FIELDS, SCHEMA, PROVISIONAL,
  table, rowFor, equivalentOf, noticeFor, deletionVerdict, pathForRevisionMix,
  registrationChange, validate
};

