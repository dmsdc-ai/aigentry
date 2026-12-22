//! `session-departure` — the adapter's departure record (U24, task 1384).
//!
//! **Promise, mark, query. Nothing else.**
//!
//! Under split-phase the engine has no departure moment: the product adapter
//! performs the action between phase 1 and phase 2. A row reserved for such an
//! action therefore carries no write-ahead promise, and store9 is explicit
//! about what that costs — "without it the absence of a departure means
//! nothing" (`attempt_store.rs:192-198`) — so `dispatch()` answers `Unknown`
//! after a crash, never `NotSent` (`:821-843`), and the only resolution is
//! reading a screen that may be gone (`D.md:49`).
//!
//! This op is the missing caller. It lets the Node adapter take the promise
//! before it acts and mark the departure immediately before the IO, so that a
//! reader which was not there can tell **not sent** from **possibly sent**.
//!
//! ## What it is not
//!
//! * It **adds no journal kind and no record body**: every write here is one of
//!   store9's existing calls on [`crate::attempt_store::Journal`].
//! * It **performs no action, no retry and no re-send**, and it decides
//!   nothing. It cannot make `sent` mean "the service received it" — only "the
//!   action had left".
//! * The guarantee's stated limit is restated, never widened: `not_sent` is
//!   true **only** for a caller that marks departure *before* it performs the
//!   IO. A caller that marks afterwards makes it false, and
//!   `tests/departure.test.mjs` documents that misuse rather than hiding it.

use std::path::Path;

use serde_json::{json, Value};

use crate::attempt_store::{Dispatch, Journal, JournalError};

/// The op's name on the route. **Provisional** — a public name is the user's
/// decision before any release — and it lives in exactly this one place.
pub const OP: &str = "session-departure";

/// The request's own keys. An unknown key is a caller mistake, never something
/// this op quietly ignores.
const REQUEST_FIELDS: &[&str] = &["journal_root", "run", "action"];
const RUN_FIELDS: &[&str] = &["task", "attempt", "kind"];

/// Refusal codes, namespaced to this op. A closed set of fixed words: no path,
/// no identifier and no caller text ever appears in one.
const JOURNAL_UNAVAILABLE: &str = "departure/journal_unavailable";
const ROOT_NOT_ABSOLUTE: &str = "departure/root_not_absolute";
const UNKNOWN_ACTION: &str = "departure/unknown_action";
const MARK_WITHOUT_PROMISE: &str = "departure/mark_without_promise";
/// The row's departure is already on the disk (UnitReview3 D1). Not a success
/// and not a failure to send: the action left once, and whether it *arrived* is
/// a question for the screen, never for this journal. A caller re-driving a run
/// after a crash between the mark and the transport's answer gets this word and
/// must stop; folding it into the catch-all tells that caller nothing it can
/// act on. **Provisional, and in this one place.**
const ALREADY_DEPARTED: &str = "departure/already_departed";
/// The row was already settled by another caller, so a departure mark on it
/// means nothing. Its own word for the same reason as the one above: "this is
/// over, read the record" is not "the journal refused".
const ALREADY_COMPLETED: &str = "departure/already_completed";
const PAYLOAD_MUST_BE_OBJECT: &str = "departure/payload_must_be_object";

/// The three actions, in the order a caller performs them.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Action {
    Promise,
    Mark,
    Query,
}

impl Action {
    fn parse(value: Option<&Value>) -> Result<Action, &'static str> {
        match value.and_then(Value::as_str) {
            Some("promise") => Ok(Action::Promise),
            Some("mark") => Ok(Action::Mark),
            Some("query") => Ok(Action::Query),
            _ => Err(UNKNOWN_ACTION),
        }
    }
}

/// One run's key: the three components `attempt_store` validates itself.
struct Run {
    task: String,
    attempt: String,
    kind: String,
}

impl Run {
    fn parse(value: Option<&Value>) -> Result<Run, &'static str> {
        let object = exact_object(value.ok_or(PAYLOAD_MUST_BE_OBJECT)?, RUN_FIELDS)?;
        let field = |name: &str| -> Result<String, &'static str> {
            object
                .get(name)
                .and_then(Value::as_str)
                .map(str::to_string)
                .ok_or(PAYLOAD_MUST_BE_OBJECT)
        };
        Ok(Run {
            task: field("task")?,
            attempt: field("attempt")?,
            kind: field("kind")?,
        })
    }
}

/// An object with exactly these keys — no more, no fewer.
fn exact_object<'a>(
    value: &'a Value,
    allowed: &[&str],
) -> Result<&'a serde_json::Map<String, Value>, &'static str> {
    let object = value.as_object().ok_or(PAYLOAD_MUST_BE_OBJECT)?;
    for key in object.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(PAYLOAD_MUST_BE_OBJECT);
        }
    }
    Ok(object)
}

/// Hand the request to the journal and render its answer field for field.
pub fn dispatch(payload: &Value) -> Result<Value, &'static str> {
    let root = exact_object(payload, REQUEST_FIELDS)?;
    let run = Run::parse(root.get("run"))?;
    let action = Action::parse(root.get("action"))?;
    let journal_root = Path::new(
        root.get("journal_root")
            .and_then(Value::as_str)
            .ok_or(PAYLOAD_MUST_BE_OBJECT)?,
    );
    // A relative root is refused before anything is opened: resolving it would
    // mean journalling under a directory the caller did not name.
    if !journal_root.is_absolute() {
        return Err(ROOT_NOT_ABSOLUTE);
    }
    // This op never creates a journal: a typo must not get its own empty
    // journal in which every attempt looks unstarted.
    let Ok(journal) = Journal::open(journal_root) else {
        return Err(JOURNAL_UNAVAILABLE);
    };

    let outcome = match action {
        // `reserve_write_ahead`, never plain `reserve`: the promise IS the
        // unit. A row taken without it answers `Unknown` forever, which is the
        // gap this op exists to close (`attempt_store.rs:192-198`).
        Action::Promise => journal.reserve_write_ahead(&run.task, &run.attempt, &run.kind),
        Action::Mark => journal.mark_dispatched(&run.task, &run.attempt, &run.kind),
        Action::Query => Ok(()),
    };
    match outcome {
        Ok(()) => {}
        // A promise on a row that is already taken writes nothing and is not an
        // error: a promise left by an earlier crash is the same promise. What
        // the caller then gets is the row's own answer — `not_sent` when the
        // promise really is on the disk, and `unknown` when the row was taken
        // by a caller that made none, because a promise cannot be added to a
        // row after the fact and this op will not pretend otherwise.
        Err(JournalError::AlreadyStarted) if action == Action::Promise => {}
        Err(error) => return Err(category(error)),
    }
    render(journal.dispatch(&run.task, &run.attempt, &run.kind))
}

/// The answer: `Dispatch`, field for field, plus the one error that is an
/// answer about the row rather than about the request.
fn render(outcome: Result<Dispatch, JournalError>) -> Result<Value, &'static str> {
    let word = match outcome {
        Ok(Dispatch::NotSent) => "not_sent",
        Ok(Dispatch::Sent) => "sent",
        Ok(Dispatch::Unknown) => "unknown",
        Err(JournalError::Corrupt(_)) => "corrupt",
        Err(other) => return Err(category(other)),
    };
    Ok(json!({ "dispatch": word }))
}

/// A journal error as this op's own stable word.
fn category(error: JournalError) -> &'static str {
    match error {
        // store12 fix (a), reported as its own word: the mark was refused
        // *because* the row carries no promise, and a caller must be able to
        // tell that from any other refusal.
        JournalError::PromiseMissing => MARK_WITHOUT_PROMISE,
        // UnitReview3 fix (D1): the row already departed. One departure is not
        // two, and the store is what prevents the second — this word is how
        // the caller learns which refusal it was.
        JournalError::AlreadyDispatched => ALREADY_DEPARTED,
        JournalError::AlreadyCompleted => ALREADY_COMPLETED,
        JournalError::Corrupt(_) => "departure/corrupt",
        JournalError::InvalidRoot(_) => JOURNAL_UNAVAILABLE,
        JournalError::InvalidIdentifier(_) => PAYLOAD_MUST_BE_OBJECT,
        _ => "departure/journal_refused",
    }
}
