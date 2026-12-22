// U24 — the adapter's departure record: the two calls around its transport
// call (task 1384).
//
// Under split-phase the product adapter performs the action between the
// engine's phase 1 and phase 2, so the engine has no departure moment. A row
// reserved for such an action carries no write-ahead promise, and store9 is
// explicit about the price: "without it the absence of a departure means
// nothing" (`runtime/src/attempt_store.rs:192-198`). Every adapter action
// therefore answers `unknown` after a crash, never `not_sent`, and the only
// resolution left is reading a screen that may be gone (`D.md:49`, D03-R).
//
// These two calls are the fix: **promise** before the action is possible, and
// **mark** immediately before the IO. Nothing else. This module performs no
// action, retries nothing, re-sends nothing and decides nothing.
//
// It cannot make `sent` mean "the service received it" — only "the action had
// left". The guarantee's limit is exact and is NOT widened here: `not_sent` is
// true only for a caller that marks departure *before* it performs the IO. A
// caller that marks afterwards makes it false, and `tests/departure.test.mjs`
// case 8 documents that misuse rather than hiding it.

/**
 * The engine op this module speaks to. **Provisional name** — a public name is
 * the user's decision before any release — and the one place it lives on the
 * JS side. `runtime/src/departure_op.rs` holds `OP` on the Rust side and the
 * suite pins the two against each other.
 */
export const DEPARTURE_OP = 'session-departure';

/**
 * The one fact this module adds to the op's refusals: **the run's departure is
 * already on the disk**. It is not a success and not a failure to send — the
 * action left once and whether it arrived is a question for the screen, not
 * for this journal. The word is the engine's; `departure_op.rs` holds it in its
 * one place and the suite pins the two against each other.
 */
export const ALREADY_DEPARTED = 'departure/already_departed';

/** The answers the op can give, in the order of increasing knowledge. */
export const DISPATCH = Object.freeze(['not_sent', 'unknown', 'sent', 'corrupt']);

/** A run key: exactly the three components the journal validates. */
function runKey(run) {
  const { task, attempt, kind } = run;
  for (const [name, value] of Object.entries({ task, attempt, kind })) {
    if (typeof value !== 'string' || value.length === 0) {
      throw new TypeError(`departure: run.${name} must be a non-empty string`);
    }
  }
  return { task, attempt, kind };
}

/**
 * The three calls, bound to one engine seam and one journal root.
 *
 * `engine` is the same seam the session adapter already uses
 * (`session-action.mjs` `engineOverWire`): one call, one op, one payload, one
 * answer, each over its own child process. The op is reached over the JSON
 * Lines wire and is **not** on the CLI's generic route: it writes to disk, so
 * it is a route arm only until the engine reviewer says otherwise.
 *
 * @param {object} seam
 * @param {(op: string, payload: object, signal?: AbortSignal) => Promise<object>} seam.engine
 * @param {string} seam.journalRoot  absolute; the op never creates it
 */
export function departureRecorder({ engine, journalRoot }) {
  if (typeof engine !== 'function') throw new TypeError('departure: engine must be a function');
  if (typeof journalRoot !== 'string' || journalRoot.length === 0) {
    throw new TypeError('departure: journalRoot must be a path');
  }
  const call = async (action, run, signal) => {
    const answer = await engine(
      DEPARTURE_OP,
      { journal_root: journalRoot, run: runKey(run), action },
      signal
    );
    return answer.dispatch;
  };
  return {
    journalRoot,
    /** Take the write-ahead promise. Idempotent: a promise left by an earlier
     *  crash is the same promise. */
    promise: (run, signal) => call('promise', run, signal),
    /** Record that the action is leaving NOW. Called after every refusal check
     *  and immediately before the IO — never after it. */
    mark: (run, signal) => call('mark', run, signal),
    /** Read-only. Writes nothing, clears nothing, re-sends nothing. */
    query: (run, signal) => call('query', run, signal)
  };
}

/**
 * The two calls, in order, around one transport call.
 *
 * `perform` is invoked **after** the mark is on the disk and is never invoked
 * if either call refuses: a departure that could not be recorded is a departure
 * that must not happen, because a reader would have no way to tell it from one
 * that never left.
 */
export async function withDeparture({ departure, run, perform, signal }) {
  const promised = await departure.promise(run, signal);
  // UnitReview3 D1. A crash between the mark and the transport's answer leaves
  // the row reading `sent`, and re-driving the run arrives here. The store
  // would refuse the second mark anyway — but then the caller is told only
  // that something was refused. Stopping on the promise's own answer gives it
  // the fact instead: the action already left, and whether it ARRIVED is a
  // question for the screen. Not a success, not a failure to send.
  if (promised === 'sent') {
    const already = new Error(
      'departure: this run already departed; settle it by evidence, not by acting again'
    );
    // The fact and nothing else: no path, no identifier, no stored value.
    already.code = ALREADY_DEPARTED;
    throw already;
  }
  await departure.mark(run, signal);
  return perform();
}

/**
 * Wrap one method of a transport port so the two calls bracket it.
 *
 * This is the whole of the session adapter's pending two-line change, in a
 * form that needs no edit to `session-action.mjs` to be exercised: the port the
 * adapter is handed already records the departure. When the two lines land
 * inline, the behaviour is identical — the calls simply move inside the entry.
 */
export function guardTransport({ port, method, departure, run }) {
  if (typeof port?.[method] !== 'function') {
    throw new TypeError(`departure: the port has no ${method}() to guard`);
  }
  const guarded = {
    ...port,
    [method]: async (call = {}) =>
      withDeparture({
        departure,
        run,
        signal: call.signal,
        perform: () => port[method](call)
      })
  };
  return guarded;
}
