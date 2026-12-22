/**
 * F02 / U42 — the step record a resumable setup is resumed from.
 *
 * `runtime/src/setup_flow.rs` is a decision kernel that takes "the stored
 * record of earlier steps" as an input and answers which steps are already
 * settled. Nothing in the tree wrote that record, so every resume started from
 * zero and repeated completed steps. This adapter is that writer: it appends
 * one record **before** each step and re-compares it on resume (`F.md:31`,
 * 단계별 입력 지문과 완료 근거만 저장하고 재개 시 다시 대조한다), then calls the
 * op with what it read.
 *
 * It decides nothing. The comparison of a stored fingerprint against a current
 * one is the kernel's (`setup_flow.rs:715`); this file supplies both sides and
 * reports what the kernel said. It installs nothing: no child process, no
 * network, no shell — every operation is a `node:fs` call with an explicit
 * path, the discipline `modules/installer/transaction.mjs` already states.
 *
 * **Durability** is the installer journal's discipline, reused rather than
 * reinvented: append-only, one JSON object per line,
 * `openSync(…, 'a', 0o600)` + `writeFileSync` + `fsyncSync`
 * (`transaction.mjs:205-216`). The *location* is **not** shared: a step
 * fingerprint is a new record kind, and a new kind does not enter the root
 * `transaction.mjs:15` calls "the only authority a revert trusts" without
 * that owner's consent, because a second writer there widens what a crashed
 * or hostile setup can make a later revert believe (review `U42-2`). The
 * record therefore lives under this unit's own root until
 * `units6/U42/REQUEST-store.md` is answered.
 *
 * **Nothing unobserved reads as done.** An absent record, an unreadable record
 * and a record written by a different plan are three different answers and
 * none of them is a resume. An absent fingerprint is not "unchanged", an
 * unanswered question is not consent (`F.md:33`), and a writer nobody checked
 * is not a free one.
 */
import * as fs from 'node:fs';
import { join, resolve } from 'node:path';

import { requestBatch } from './client.mjs';

/**
 * Every public name this unit introduces, in one place. All **provisional**:
 * a public name is the user's decision before any release.
 */
export const PROVISIONAL = Object.freeze({
  /** The product verb that would reach this adapter. Not wired yet. */
  verb: 'setup',
  /** The engine op this calls. On the generic route since JoinLib18. */
  op: 'setup-flow',
  /**
   * **This unit's own root** under the prefix, and the one place it is named.
   *
   * The spec put the record under the installer's transaction root while
   * telling the store owner nothing and claiming no new record kind. Both
   * cannot hold (review `U42-2`): a step fingerprint with completion evidence
   * is **not** one of the installer's kinds — its journal records renames and
   * digests, and `loadTransaction` refuses anything whose first record is not
   * `begin` — so this is a new kind, and a new kind does not go into the root
   * `transaction.mjs:15` calls "the only authority a revert trusts" without
   * that owner's consent. A second writer there widens what a crashed or
   * hostile setup can make a later revert believe.
   *
   * So the record lives here until `units6/U42/REQUEST-store.md` is answered.
   */
  root: '.aigentry-setup',
  /** The record file inside it. */
  file: 'journal',
  /** The record's schema line. */
  schema: 'aigentry.setup.resume/v1',
  /** The record kinds this writer appends. */
  kinds: Object.freeze({ begin: 'begin', step: 'step' })
});

/** This unit's root under the prefix. Nothing of the installer's is touched. */
export const SETUP_DIRECTORY = PROVISIONAL.root;

/** Every answer `readRecord` can give. Only `readable` permits a resume. */
export const RECORD_STATE = Object.freeze({
  absent: 'absent',
  unreadable: 'unreadable',
  otherPlan: 'written_by_a_different_plan',
  readable: 'readable'
});

/** This adapter's own refusals, namespaced and carrying no caller value. */
export const REFUSAL = Object.freeze({
  prefixNotAbsolute: 'setup_resume/prefix_not_absolute',
  tagNotALabel: 'setup_resume/plan_tag_not_a_label',
  stepNotALabel: 'setup_resume/step_not_a_label',
  evidenceUnknown: 'setup_resume/evidence_not_in_vocabulary',
  recordNotResumable: 'setup_resume/record_not_resumable',
  /**
   * U42-3: the record is absent or unreadable, **and the target shows a step
   * already ran**. Neither a resume nor a fresh start — a hold that says what
   * was observed, because re-running a step whose effect is already on disk is
   * the duplicate execution this unit exists to prevent.
   */
  recordMissingTargetChanged: 'setup_resume/record_missing_but_target_changed'
});

export class SetupResumeError extends Error {
  constructor(code, details = {}) {
    super(code);
    this.name = 'SetupResumeError';
    this.code = code;
    this.details = details;
  }
}

const fail = (code, details) => {
  throw new SetupResumeError(code, details);
};

/** The kernel's own label alphabet (`setup_flow.rs:28-35`), not a path. */
const LABEL_RE = /^[A-Za-z0-9._-]{1,64}$/;

/** The evidence words the op accepts (`setup_flow_op.rs:174-178`). */
const EVIDENCE = Object.freeze(['not_observed', 'not_completed', 'completed']);

/**
 * Where one setup's record lives: under **this unit's own root**, never the
 * installer's transaction root (review `U42-2`; see [`PROVISIONAL.root`]).
 */
export function recordDirectory(prefix, planTag) {
  if (typeof prefix !== 'string' || !prefix || !resolve(prefix).startsWith('/')) {
    fail(REFUSAL.prefixNotAbsolute);
  }
  if (typeof planTag !== 'string' || !LABEL_RE.test(planTag)) fail(REFUSAL.tagNotALabel);
  return join(resolve(prefix), SETUP_DIRECTORY, planTag);
}

/** The record file itself. */
export const recordPath = (prefix, planTag) =>
  join(recordDirectory(prefix, planTag), PROVISIONAL.file);

/**
 * Append one record and fsync it — the installer journal's discipline
 * (`transaction.mjs:205-216`). A crash leaves either no line or a whole one:
 * the line is built in memory, written in one call, and fsynced before this
 * returns.
 */
function append(prefix, planTag, record) {
  const directory = recordDirectory(prefix, planTag);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const line = `${JSON.stringify({
    at: new Date().toISOString(),
    schema: PROVISIONAL.schema,
    plan_tag: planTag,
    ...record
  })}\n`;
  const fd = fs.openSync(join(directory, PROVISIONAL.file), 'a', 0o600);
  try {
    fs.writeFileSync(fd, line);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return record;
}

/**
 * Open the record for one plan. Written once, before the first step.
 * @returns {object} the begin record
 */
export function beginSetup({ prefix, planTag }) {
  return append(prefix, planTag, { kind: PROVISIONAL.kinds.begin });
}

/**
 * Write one step's record **before the step runs** — the fingerprint of its
 * input and, afterwards, the evidence of how it ended. `evidence` must be one
 * of the kernel's three words; `not_observed` is the honest value before a
 * step has reported, and it never reads as done.
 */
export function writeStepRecord({ prefix, planTag, step, fingerprint, evidence = 'not_observed' }) {
  if (typeof step !== 'string' || !LABEL_RE.test(step)) fail(REFUSAL.stepNotALabel);
  if (!EVIDENCE.includes(evidence)) fail(REFUSAL.evidenceUnknown);
  if (fingerprint !== null && typeof fingerprint !== 'string') fail(REFUSAL.stepNotALabel);
  return append(prefix, planTag, {
    kind: PROVISIONAL.kinds.step,
    step,
    fingerprint: fingerprint ?? null,
    evidence
  });
}

/**
 * Read one plan's record. **Four answers, three of which are not a resume**:
 * `absent` (nobody wrote one), `unreadable` (a line is not a whole record, or
 * there is no begin), `written_by_a_different_plan` (a record exists for
 * another plan tag), and `readable`. A caller that cannot tell these apart
 * would resume from a record it never verified.
 *
 * `steps` is the last record per step, in the shape the op's `stored` takes.
 */
export function readRecord({ prefix, planTag }) {
  const file = recordPath(prefix, planTag);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1) {
    return Object.freeze({ state: RECORD_STATE.absent, steps: Object.freeze({}) });
  }
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');
  // A crash mid-write leaves a partial final line and no trailing newline; a
  // whole record always ends in one. The partial line is not read.
  if (lines.pop() !== '') {
    return Object.freeze({
      state: RECORD_STATE.unreadable,
      reason: 'the final record is incomplete',
      steps: Object.freeze({})
    });
  }
  const rows = [];
  for (const line of lines) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      return Object.freeze({
        state: RECORD_STATE.unreadable, reason: 'a record is not valid JSON',
        steps: Object.freeze({})
      });
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      return Object.freeze({
        state: RECORD_STATE.unreadable, reason: 'a record is not an object',
        steps: Object.freeze({})
      });
    }
    rows.push(row);
  }
  if (rows[0]?.kind !== PROVISIONAL.kinds.begin) {
    return Object.freeze({
      state: RECORD_STATE.unreadable, reason: 'the record has no begin',
      steps: Object.freeze({})
    });
  }
  const foreign = rows.find((row) => row.plan_tag !== planTag);
  if (foreign) {
    return Object.freeze({
      state: RECORD_STATE.otherPlan,
      reason: 'a record under this plan was written by another plan',
      steps: Object.freeze({})
    });
  }
  const steps = {};
  for (const row of rows) {
    if (row.kind !== PROVISIONAL.kinds.step) continue;
    steps[row.step] = {
      // An absent fingerprint stays absent: `null` is not "unchanged", and the
      // kernel reads it as `not_observed` (`setup_flow_op.rs:150-155`).
      fingerprint: typeof row.fingerprint === 'string' ? row.fingerprint : null,
      evidence: EVIDENCE.includes(row.evidence) ? row.evidence : 'not_observed'
    };
  }
  return Object.freeze({ state: RECORD_STATE.readable, steps: Object.freeze(steps) });
}

/**
 * Resume one setup: read the record, hand it to the kernel as `stored`
 * alongside the caller's `current` fingerprints, and return what the kernel
 * said together with the record state it was read from.
 *
 * The adapter does not decide which steps are settled — it re-compares by
 * handing both sides to the op, which is where the comparison lives
 * (`setup_flow.rs:715`). Nothing is installed or started here.
 *
 * @param {object} input
 * @param {object} input.artifact the engine artifact (`runtime.mjs` shape)
 * @param {string} input.prefix   the install prefix holding the record
 * @param {string} input.planTag  the plan whose record to resume from
 * @param {object} input.request  the rest of the op payload (purposes, project,
 *   allowed_tools, existing, current, answers, agreed_plan)
 * @param {boolean} [input.requireResumable=true] refuse rather than plan from
 *   zero when the record is not readable. Pass `false` only to deliberately
 *   start over.
 * @returns {Promise<object>} `{ record_state, stored, answer }`
 */
export async function resumeSetup(input) {
  // **Defaults to refusing.** A record that could not be read is not a record
  // saying nothing was done: planning from zero on one re-runs steps whose
  // effect may already be on disk, which is the duplicate execution this unit
  // exists to prevent. A caller that genuinely wants a plan from zero has to
  // pass `requireResumable: false` and own that choice.
  const { artifact, prefix, planTag, request, requireResumable = true, run } = input;
  const record = readRecord({ prefix, planTag });
  // **U42-3.** The record cannot be read, but the target says a step already
  // ran. An absent record must not read as "nothing done, start from zero"
  // when the filesystem disagrees: planning from zero would re-run a step
  // whose effect is on disk, which is the duplicate execution this unit
  // exists to prevent. Neither resume nor fresh start — hold, and say what
  // was observed. The op is not reached.
  if (record.state !== RECORD_STATE.readable) {
    const observedFiles = request?.existing?.files ?? [];
    if (observedFiles.length > 0) {
      fail(REFUSAL.recordMissingTargetChanged, {
        record_state: record.state,
        ...(record.reason ? { record_reason: record.reason } : {}),
        // Labels the kernel itself names; no path, no value.
        observed_files: [...observedFiles]
      });
    }
  }
  // The target shows nothing applied, so the specific hold above does not
  // fire. The record is still not readable, and by default that is a refusal
  // rather than an empty plan.
  if (requireResumable && record.state !== RECORD_STATE.readable) {
    fail(REFUSAL.recordNotResumable, {
      record_state: record.state,
      ...(record.reason ? { record_reason: record.reason } : {})
    });
  }
  // Only a readable record is resumed from. The other three answers carry no
  // steps, so the kernel is told nothing was observed — never that a step is
  // done.
  const stored = record.state === RECORD_STATE.readable ? record.steps : {};
  const batch = await requestBatch({
    artifact,
    cwd: input.cwd ?? process.cwd(),
    requests: [{
      version: 1,
      id: `setup-${planTag}`,
      op: PROVISIONAL.op,
      payload: { ...request, stored }
    }],
    ...(run ? { run } : {})
  });
  const [settlement] = batch.settlements;
  return Object.freeze({
    record_state: record.state,
    ...(record.reason ? { record_reason: record.reason } : {}),
    stored,
    settlement,
    answer: settlement?.resultText ? JSON.parse(settlement.resultText) : null
  });
}
