//! `session-deliver` and `session-observe` — the third session slice.
//!
//! Nothing here starts a process, opens a socket or touches a live session.
//! Every case goes through `route`, which is the only way a user command
//! reaches either op.
//!
//! **At-most-once per delivery is this op's rule, not the store's.** The tester
//! measured that the store accepts a new slot for the same delivery, so the
//! store cannot be what prevents a second send: this op names the slot from the
//! delivery itself, and a slot that already has a row is never reserved twice.

mod support;

use aigentry_runtime::attempt_store::Stage;
use serde_json::{json, Value};
use support::journal_root;

const TASK: &str = "t-1";
const ATTEMPT: &str = "a-1";

fn ask(op: &str, payload: &Value) -> Value {
    aigentry_runtime::route(op, payload).expect("the op answers")
}

/// A complete phase-1 delivery request. Every value is a dummy.
fn deliver(root: &std::path::Path, text: &str) -> Value {
    let mut base = support::plan_request(root, TASK, ATTEMPT);
    let object = base.as_object_mut().expect("object");
    object.insert("delivery".to_string(), json!({ "id": "d-1", "text": text }));
    object.insert("link".to_string(), json!([{ "kind": "link_opened" }]));
    base
}

fn journal(root: &std::path::Path) -> aigentry_runtime::attempt_store::Journal {
    aigentry_runtime::attempt_store::Journal::open(root).expect("journal opens")
}

/// The slot a delivery's row lives in, read back from the journal.
fn slot_stage(root: &std::path::Path, slot: &str) -> Stage {
    journal(root)
        .status_slot(TASK, ATTEMPT, "deliver", slot)
        .expect("readable")
}

// ----------------------------------------------------------------- deliver

/// Phase 1 names the delivery, reserves **one slot for it**, and marks the
/// departure before the transport call is handed back.
#[test]
fn a_delivery_reserves_its_own_slot_and_marks_its_departure() {
    let root = journal_root("deliver-phase-one");
    let answer = ask("session-deliver", &deliver(&root, "hello"));

    assert_eq!(answer["phase"], "action", "{answer}");
    assert_eq!(answer["action"]["verb"], "deliver");
    assert_eq!(answer["gate"]["kind"], "deliver");
    let slot = answer["gate"]["slot"].as_str().expect("a slot").to_string();
    assert_eq!(slot_stage(&root, &slot), Stage::Pending);
    assert_eq!(
        journal(&root)
            .dispatch_slot(TASK, ATTEMPT, "deliver", &slot)
            .expect("readable"),
        aigentry_runtime::attempt_store::Dispatch::Sent,
        "the departure is marked before the transport call, never after"
    );
}

/// **At-most-once, enforced here.** The same delivery asked twice does not get
/// a second slot: the first row is found and the answer says the send already
/// left, rather than sending again.
#[test]
fn the_same_delivery_is_never_sent_twice() {
    let root = journal_root("deliver-at-most-once");
    let first = ask("session-deliver", &deliver(&root, "hello"));
    let slot = first["gate"]["slot"].as_str().expect("a slot").to_string();

    let second = ask("session-deliver", &deliver(&root, "hello"));
    assert_eq!(second["phase"], "already_sent", "{second}");
    assert!(
        second.get("action").is_none(),
        "no action may be named a second time"
    );
    assert_eq!(
        second["gate"]["slot"],
        json!(slot),
        "the same slot, not a new one"
    );
    assert_eq!(
        journal(&root)
            .unsettled_slots(TASK, ATTEMPT, "deliver")
            .expect("readable")
            .len(),
        1,
        "and exactly one row exists for this delivery"
    );
}

/// A **different** delivery is a different slot. At-most-once is per delivery,
/// not per attempt.
#[test]
fn another_delivery_gets_another_slot() {
    let root = journal_root("deliver-two");
    let first = ask("session-deliver", &deliver(&root, "hello"));
    let mut other = deliver(&root, "hello");
    other["delivery"]["id"] = json!("d-2");
    let second = ask("session-deliver", &other);

    assert_eq!(second["phase"], "action", "{second}");
    assert_ne!(first["gate"]["slot"], second["gate"]["slot"]);
}

/// The typing gate is decided in **phase 1**, before any row is taken: a
/// delivery the kernel will not permit reserves nothing at all.
#[test]
fn a_delivery_the_kernel_refuses_reserves_nothing() {
    let root = journal_root("deliver-refused");
    let mut payload = deliver(&root, "hello");
    // Nothing was ever observed of this link, so the entry has no permitted
    // typing part to deliver under.
    payload["link"] = json!([{ "kind": "link_closed" }]);
    let answer = ask("session-deliver", &payload);

    assert_eq!(answer["phase"], "refused", "{answer}");
    assert_eq!(
        journal(&root)
            .unsettled_slots(TASK, ATTEMPT, "deliver")
            .expect("readable")
            .len(),
        0,
        "the refusal came before the reservation"
    );
}

/// Phase 2 hands back the observation and settles the delivery's own slot.
#[test]
fn phase_two_hands_back_the_observation_and_settles_the_slot() {
    let root = journal_root("deliver-settle");
    let first = ask("session-deliver", &deliver(&root, "hello"));
    let slot = first["gate"]["slot"].as_str().expect("a slot").to_string();

    let mut settle = deliver(&root, "hello");
    settle["settle"] = json!({
        "binding": first["binding"],
        "observed": "delivered"
    });
    let answer = ask("session-deliver", &settle);
    assert_eq!(answer["phase"], "settled", "{answer}");
    assert_eq!(answer["observed"], "delivered");
    assert_eq!(slot_stage(&root, &slot), Stage::Completed);
}

// ----------------------------------------------------------------- observe

/// **`read` is not a kind and writes no row of its own.** It settles the
/// delivery row it resolves, and nothing else.
#[test]
fn a_read_writes_no_row_of_its_own() {
    let root = journal_root("observe-no-row");
    let first = ask("session-deliver", &deliver(&root, "hello"));
    let slot = first["gate"]["slot"].as_str().expect("a slot").to_string();

    let mut payload = support::plan_request(&root, TASK, ATTEMPT);
    payload["link"] = json!([{ "kind": "link_opened" }]);
    payload["observe"] = json!({ "slot": slot, "observed": "delivered" });
    let answer = ask("session-observe", &payload);

    assert_eq!(answer["phase"], "settled", "{answer}");
    assert_eq!(
        answer["settles"],
        json!({ "kind": "deliver", "slot": slot })
    );
    assert_eq!(slot_stage(&root, &slot), Stage::Completed);
    assert!(
        journal(&root)
            .status(TASK, ATTEMPT, "read")
            .map(|stage| stage == Stage::Absent)
            .unwrap_or(true),
        "a read takes no gate of its own, under any name"
    );
}

/// **Reading twice stays possible.** A read is not an action and is not
/// at-most-once: the second read answers the same settled row.
#[test]
fn reading_twice_stays_possible() {
    let root = journal_root("observe-twice");
    let first = ask("session-deliver", &deliver(&root, "hello"));
    let slot = first["gate"]["slot"].as_str().expect("a slot").to_string();

    let mut payload = support::plan_request(&root, TASK, ATTEMPT);
    payload["link"] = json!([{ "kind": "link_opened" }]);
    payload["observe"] = json!({ "slot": slot, "observed": "delivered" });
    let once = ask("session-observe", &payload);
    let twice = ask("session-observe", &payload);

    assert_eq!(once["phase"], "settled");
    assert_eq!(twice["phase"], "settled", "{twice}");
    assert_eq!(slot_stage(&root, &slot), Stage::Completed);
}

/// A read that resolves **nothing** records the slot unresolved rather than
/// leaving it Pending — the same rule as every other phase 2 (amendment 8).
#[test]
fn a_read_with_nothing_observed_leaves_the_slot_unresolved() {
    let root = journal_root("observe-nothing");
    let first = ask("session-deliver", &deliver(&root, "hello"));
    let slot = first["gate"]["slot"].as_str().expect("a slot").to_string();

    let mut payload = support::plan_request(&root, TASK, ATTEMPT);
    payload["link"] = json!([{ "kind": "link_opened" }]);
    payload["observe"] = json!({ "slot": slot, "observed": Value::Null });
    let answer = ask("session-observe", &payload);

    assert_eq!(answer["phase"], "not_observed", "{answer}");
    assert_eq!(slot_stage(&root, &slot), Stage::Unresolved);
}

/// A read naming a slot that was never reserved settles nothing and invents
/// nothing.
#[test]
fn a_read_of_an_unknown_slot_settles_nothing() {
    let root = journal_root("observe-unknown");
    let mut payload = support::plan_request(&root, TASK, ATTEMPT);
    payload["link"] = json!([{ "kind": "link_opened" }]);
    payload["observe"] = json!({ "slot": "no-such-slot", "observed": "delivered" });
    let answer = ask("session-observe", &payload);

    assert_eq!(answer["phase"], "refused", "{answer}");
    assert_eq!(answer["reason"], "no_such_delivery");
}
