//! U24 — `session-departure`: the adapter's departure record (task 1384).
//!
//! **The gap this closes, exactly:** store9's write-ahead promise and departure
//! mark exist in the engine, but under split-phase the engine has no departure
//! moment, so a row reserved for an action the *product adapter* performs
//! carries no promise — and `dispatch()` therefore answers `Unknown` after a
//! crash, never `NotSent` (`attempt_store.rs:192-198`, `:821-843`;
//! `SessionOps-decision-2.md` amendment 8). The only resolution left is reading
//! a screen that may be gone (`D.md:49`, D03-R). This op lets the adapter be a
//! caller that promises, so the same crash answers `not_sent`, provably.
//!
//! Every case goes through `route`, which is the only way a user command
//! reaches this op. Nothing here starts a process, opens a socket, reaches a
//! service or performs the action it records. All identifiers are dummies.
//!
//! `session-departure` is a **provisional name** and lives in exactly one place
//! in this unit: `departure_op::OP`.
//!
//! **Unix-only, like every suite that needs the journal.** The modules this
//! reaches are declared under `#[cfg(unix)]`, so without the same mark here
//! the Windows job gets a compile error for the whole binary — neither a pass
//! nor a fail, and `cargo test` stops — instead of an honest absence.
#![cfg(unix)]

mod support;

use serde_json::{json, Value};
use support::journal_root;

const TASK: &str = "t-1";
const ATTEMPT: &str = "a-1";
const KIND: &str = "deliver";

fn ask(payload: &Value) -> Result<Value, &'static str> {
    aigentry_runtime::route(aigentry_runtime::departure_op::OP, payload)
}

fn answer(payload: &Value) -> Value {
    ask(payload).expect("the op answers")
}

/// One request. `action` is the only thing cases vary.
fn request(root: &std::path::Path, action: &str) -> Value {
    json!({
        "journal_root": root.to_str().expect("utf-8 root"),
        "run": { "task": TASK, "attempt": ATTEMPT, "kind": KIND },
        "action": action,
    })
}

/// Case 1 — the whole unit in one case. A promise, a kill before the mark,
/// then a query from a process that was not there: **`not_sent`**, provably.
///
/// The "fresh process" is the point and is not simulated: the query goes
/// through a `Journal` opened again from the disk, and `route` holds no state
/// between calls. `tests/departure.test.mjs` runs the same sequence across real
/// OS processes over the JSON Lines wire.
#[test]
fn case1_a_promise_then_a_kill_before_the_mark_answers_not_sent() {
    let root = journal_root("departure-case1");
    assert_eq!(
        answer(&request(&root, "promise")),
        json!({ "dispatch": "not_sent" })
    );
    // ---- the kill lands here: no mark is ever written ----
    assert_eq!(
        answer(&request(&root, "query")),
        json!({ "dispatch": "not_sent" })
    );
}

/// Case 2 — a mark, then a query: **`sent`**. "Possibly performed, settle it by
/// evidence" — never "performed" (`attempt_store.rs:237-239`).
#[test]
fn case2_a_marked_departure_answers_sent() {
    let root = journal_root("departure-case2");
    assert_eq!(
        answer(&request(&root, "promise")),
        json!({ "dispatch": "not_sent" })
    );
    assert_eq!(
        answer(&request(&root, "mark")),
        json!({ "dispatch": "sent" })
    );
    assert_eq!(
        answer(&request(&root, "query")),
        json!({ "dispatch": "sent" })
    );
}

/// Case 3 — a row reserved **without** the promise answers `unknown`, never
/// `not_sent` (`:840-842`). This is the false guarantee store9 was corrected
/// for: the easy implementation reads a missing mark as "nothing left", and the
/// absence of a record nobody promised to write proves nothing.
#[test]
fn case3_a_row_without_a_promise_is_unknown_and_never_not_sent() {
    let root = journal_root("departure-case3");
    // Reserved by some other caller — the engine's own phase 1, say — which
    // makes no promise. This op does not create such rows; it must report them
    // honestly.
    let journal = aigentry_runtime::attempt_store::Journal::open(&root).expect("journal");
    journal
        .reserve(TASK, ATTEMPT, KIND)
        .expect("a plain reservation");

    let answered = answer(&request(&root, "query"));
    assert_eq!(answered, json!({ "dispatch": "unknown" }));
    assert_ne!(answered, json!({ "dispatch": "not_sent" }));
}

/// Case 4 — a mark with no prior promise is refused with
/// `/mark_without_promise`, and **no record is written**. A departure mark
/// without the promise is unreadable: nothing distinguishes "no departure" from
/// "a caller that never marks departures" (store12 fix a), so it is not written
/// at all.
#[test]
fn case4_a_mark_without_a_promise_is_refused_and_writes_nothing() {
    let root = journal_root("departure-case4");
    let journal = aigentry_runtime::attempt_store::Journal::open(&root).expect("journal");
    journal
        .reserve(TASK, ATTEMPT, KIND)
        .expect("a plain reservation");
    let before = entries(&root);

    assert_eq!(
        ask(&request(&root, "mark")),
        Err("departure/mark_without_promise")
    );
    assert_eq!(entries(&root), before, "a refused mark wrote something");
    // And the row's answer is unchanged by the refusal.
    assert_eq!(
        answer(&request(&root, "query")),
        json!({ "dispatch": "unknown" })
    );
}

/// Case 5 — an orphaned departure mark with no reservation is `corrupt`, never
/// `sent`. A record whose precondition is missing was not written by this code
/// and cannot be believed (`attempt_store.rs:510-528`).
#[test]
fn case5_an_orphaned_departure_mark_is_corrupt_and_never_sent() {
    let root = journal_root("departure-case5");
    // Written by nothing legitimate: an incomplete copy, or tampering.
    std::fs::write(
        root.join(format!("{TASK}%{ATTEMPT}%{KIND}.dispatched")),
        b"aigentry-journal-v1 dispatched\n",
    )
    .expect("plant an orphan");

    let answered = answer(&request(&root, "query"));
    assert_eq!(answered, json!({ "dispatch": "corrupt" }));
    assert_ne!(answered, json!({ "dispatch": "sent" }));
}

/// Case 9 — a second promise for the same key is idempotent: no second record,
/// no error. A promise left by an earlier crash is the same promise.
#[test]
fn case9_a_second_promise_is_idempotent() {
    let root = journal_root("departure-case9");
    assert_eq!(
        answer(&request(&root, "promise")),
        json!({ "dispatch": "not_sent" })
    );
    let after_first = entries(&root);

    assert_eq!(
        answer(&request(&root, "promise")),
        json!({ "dispatch": "not_sent" })
    );
    assert_eq!(
        entries(&root),
        after_first,
        "a second promise wrote a second record"
    );
}

/// Case 10 — an absent root is `/journal_unavailable` and **creates neither the
/// root nor its parent**; a relative root is `/root_not_absolute`, refused
/// before anything is opened at all.
#[test]
fn case10_an_absent_root_creates_nothing_and_a_relative_root_is_refused() {
    let root = journal_root("departure-case10");
    let missing = root.join("parent").join("journal");

    for action in ["promise", "mark", "query"] {
        assert_eq!(
            ask(&request(&missing, action)),
            Err("departure/journal_unavailable"),
            "{action}"
        );
    }
    assert!(!missing.exists(), "the root was created");
    assert!(
        !missing.parent().expect("parent").exists(),
        "the parent was created"
    );

    assert_eq!(
        ask(&request(std::path::Path::new("relative/journal"), "query")),
        Err("departure/root_not_absolute")
    );
    assert!(
        !std::path::Path::new("relative").exists(),
        "a relative root was created"
    );
}

/// Case 11 (UnitReview3 D1) — a second mark on a row that already departed is
/// **its own answer**, not the catch-all. A crash between the mark and the
/// transport's answer leaves exactly this row, and a caller re-driving the run
/// must be able to tell "it already left, read the screen" from "the journal
/// refused": the first is a question about evidence, the second about the disk.
/// The word carries nothing but the fact — no path, no identifier, no value —
/// and the row is left exactly as it was.
#[test]
fn case11_a_second_mark_on_a_departed_row_is_its_own_answer() {
    let root = journal_root("departure-case11");
    answer(&request(&root, "promise"));
    assert_eq!(
        answer(&request(&root, "mark")),
        json!({ "dispatch": "sent" })
    );
    let after_departure = entries(&root);

    let refusal = ask(&request(&root, "mark")).expect_err("a second mark is refused");
    assert_eq!(refusal, "departure/already_departed");
    for leak in [
        root.to_str().expect("utf-8 root"),
        TASK,
        ATTEMPT,
        KIND,
        "sent",
    ] {
        assert!(!refusal.contains(leak), "the refusal echoed {leak}");
    }
    assert_eq!(
        entries(&root),
        after_departure,
        "the refusal wrote something"
    );
    assert_eq!(
        answer(&request(&root, "query")),
        json!({ "dispatch": "sent" }),
        "the row was changed by a refusal"
    );
}

/// Case 12 (UnitReview3 D1, second half) — the other "it is already over"
/// refusal: the row was **completed** by another caller (the engine's phase 2,
/// say) and a mark arrives afterwards. That is not "the journal refused"
/// either: the run is settled, and a caller re-driving it must read the record
/// rather than act. One word per fact, and neither is the catch-all.
#[test]
fn case12_a_mark_on_a_completed_row_is_its_own_answer() {
    let root = journal_root("departure-case12");
    answer(&request(&root, "promise"));
    let journal = aigentry_runtime::attempt_store::Journal::open(&root).expect("journal");
    journal.complete(TASK, ATTEMPT, KIND).expect("completed");
    let after_completion = entries(&root);

    let refusal = ask(&request(&root, "mark")).expect_err("a mark after completion is refused");
    assert_eq!(refusal, "departure/already_completed");
    assert_ne!(
        refusal, "departure/already_departed",
        "two facts, two words"
    );
    for leak in [root.to_str().expect("utf-8 root"), TASK, ATTEMPT, KIND] {
        assert!(!refusal.contains(leak), "the refusal echoed {leak}");
    }
    assert_eq!(
        entries(&root),
        after_completion,
        "the refusal wrote something"
    );
}

/// Every file the journal root holds, so a case can assert that a refusal
/// wrote **nothing** rather than merely "nothing visible".
fn entries(root: &std::path::Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(root)
        .expect("the journal root is readable")
        .map(|entry| {
            entry
                .expect("entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    names.sort();
    names
}
