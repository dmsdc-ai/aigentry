/**
 * U15 — the adapter surface of the replay unit (G03 / REC05 step 3).
 *
 * Two things live here and nowhere else:
 *
 * 1. `SUBVERB` — the **provisional** public name of the product subverb. The
 *    final name is the user's decision before any release; one place means one
 *    edit.
 * 2. `VERDICT` — the names U15 reads out of U14's answer. U14 states its wire
 *    shape once, in `runtime/src/integrity_op.rs` (`ANSWER_FIELDS`,
 *    `VERSION_FIELDS`); this object is the single JavaScript-side echo of it,
 *    and `tests/replay.test.mjs` pins the two against each other by reading
 *    that Rust source, so a rename in U14 breaks a test instead of drifting
 *    silently.
 *
 * This file performs no IO of its own: it hands the caller's own arguments to
 * `modules/recovery/replay.mjs`, which is where the work is.
 */

/** Provisional. Named here only. */
export const SUBVERB = 'backup replay';

/** U14's answer, by name. Never re-spell these words elsewhere. */
export const VERDICT = Object.freeze({
  field: 'verdict',
  verified: 'verified',
  versions: 'versions',
  // U14 states these on every answer. A verdict that does not state one of
  // them came from an older or foreign kernel and is not this one's
  // `verified`: both facts are load-bearing here, not merely displayed.
  orderNotObserved: 'order_not_observed',
  declared: 'not_applicable_declared_by_caller',
  qualifier: 'qualifier',
  /**
   * The qualifiers this gate will replay on. **Empty on purpose**: while the
   * per-target-kind table of what may be `not_applicable` is still the gap
   * architect's, a narrowed `verified` is nobody's licence to replay. Adding a
   * name here is a deliberate act with its own case.
   */
  replayableQualifiers: Object.freeze([]),
  versionFields: Object.freeze([
    'store_schema', 'checkpoint_schema', 'manifest', 'journal_layout',
  ]),
});

/**
 * The adapter entry point. It adds no decision of its own: every refusal, the
 * `held` state and the counts come from the module.
 */
export async function runReplay(request) {
  const { replay } = await import(new URL('../../modules/recovery/replay.mjs', import.meta.url).href);
  return replay(request);
}
