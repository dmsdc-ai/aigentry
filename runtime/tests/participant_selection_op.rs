#![cfg(unix)]
//! Unix-only: it names `participant_selection_op`, which is `#[cfg(unix)]`
//! in `lib.rs` because the selection it confirms rests on the journal.
//! U26 — the JSON boundary of the participant-selection kernel (E08's
//! selection half). Every participant id, task id and topic below is a dummy:
//! no provider is called, no deliberation runs, no speech is aggregated.
//!
//! **Scope.** `U26b-confirmation-record.md` supersedes the `confirm`/`start`
//! half: a confirmation is a durable journal row, and everything about which
//! facts admit a start now lives in `tests/participant_confirmation.rs`. What
//! stays here is the selection half, which needs no store at all —
//! candidates, the minimum, grounds, browser participants, cancel, and the
//! rule that no state claims an approval.
//!
//! The zero-call discipline follows `tests/isolation_op.rs`: what the answer
//! names is a **resource** — a participant id, a requirement — never a caller
//! label. `call_list` is the closed set an external caller may contact, and
//! these cases assert its contents and its emptiness, not a log line.

use aigentry_runtime::participant_selection_op::dispatch;
use aigentry_runtime::route;
use serde_json::{json, Value};

const TOPIC: &str = "whether to adopt the smaller runtime";
/// The lifetime a `confirm` must state. Any dummy value; absence is refused
/// (`tests/participant_confirmation.rs`, case 10).
const LIFETIME_MS: u64 = 900_000;

/// Two participants, both available with grounds and both authenticated.
fn observed_two() -> Value {
    json!({
        "available": [
            {"id": "p1", "grounds": "named in the topic's history"},
            {"id": "p2", "grounds": "owns the affected module"}
        ],
        "authenticated": ["p1", "p2"],
        "browser": []
    })
}

fn payload(action: &str, chosen: Value, observed: Value) -> Value {
    json!({"action": action, "task": "1384", "attempt": "att-1",
           "observed": observed, "selection": {"chosen": chosen},
           "topic": TOPIC, "lifetime_ms": LIFETIME_MS})
}

fn candidates(observed: Value) -> Value {
    route(
        "participant-select",
        &payload("candidates", json!([]), observed),
    )
    .expect("candidates answered")
}

#[test]
fn e08_b_one_participant_does_not_start_a_deliberation() {
    // Neither confirming nor starting a single participant is possible, and
    // the minimum is checked before any store is consulted.
    for action in ["confirm", "start"] {
        assert_eq!(
            route(
                "participant-select",
                &payload(action, json!(["p1"]), observed_two())
            ),
            Err("participant_selection/below_minimum"),
            "{action} accepted one participant"
        );
    }
    // ...and the minimum is **named**, not left to be inferred from a refusal.
    let listed = candidates(observed_two());
    assert!(
        listed["reasons"]
            .as_array()
            .expect("reasons")
            .iter()
            .any(|r| r.as_str() == Some("minimum_participants=2")),
        "the minimum is not named: {}",
        listed["reasons"]
    );
}

#[test]
fn a_confirmation_names_a_row_and_carries_no_credential() {
    let confirmation = route(
        "participant-select",
        &payload("confirm", json!(["p1", "p2"]), observed_two()),
    )
    .expect("confirmed");
    assert_eq!(confirmation["state"], "confirmed");
    // A confirmation contacts nobody.
    assert_eq!(confirmation["call_list"], json!([]));
    // The row is a key, not a secret: task, attempt, topic and the members as
    // a **list**, with nothing joined.
    assert_eq!(
        confirmation["row"],
        json!({"task": "1384", "attempt": "att-1", "topic": TOPIC,
               "members": ["p1", "p2"]})
    );
    // Nothing in the answer stands for a confirmation a caller could present.
    let obj = confirmation.as_object().expect("an object");
    for absent in ["confirmation_token", "token", "signature", "secret"] {
        assert!(!obj.contains_key(absent), "a confirmation carries {absent}");
    }
}

/// p3 is sitting in a browser. They are not available and not authenticated —
/// being in a browser is not being a participant.
fn observed_with_browser() -> Value {
    json!({
        "available": [
            {"id": "p1", "grounds": "named in the topic's history"},
            {"id": "p2", "grounds": "owns the affected module"}
        ],
        "authenticated": ["p1", "p2"],
        "browser": ["p3"]
    })
}

#[test]
fn e08_a_browser_participant_is_never_implicit() {
    // Not in the candidate list...
    let listed = candidates(observed_with_browser());
    assert_eq!(listed["candidates"], json!(["p1", "p2"]));
    // ...and refused outright when a request tries to choose one, on both the
    // confirm and the start path, before any store is consulted.
    for action in ["confirm", "start"] {
        assert_eq!(
            route(
                "participant-select",
                &payload(action, json!(["p1", "p3"]), observed_with_browser())
            ),
            Err("participant_selection/browser_not_implicit"),
            "{action} let a browser participant in"
        );
    }
}

#[test]
fn each_candidate_carries_its_own_grounds_and_one_without_any_is_dropped() {
    let listed = candidates(json!({
        "available": [
            {"id": "p1", "grounds": "named in the topic's history"},
            {"id": "p2", "grounds": "owns the affected module"},
            {"id": "p4"},
            {"id": "p5", "grounds": "   "}
        ],
        "authenticated": ["p1", "p2", "p4", "p5"],
        "browser": []
    }));
    // p4 states no grounds and p5 states blank ones: both are dropped, and
    // neither is given a default reason for being a candidate.
    assert_eq!(listed["candidates"], json!(["p1", "p2"]));
    assert_eq!(
        listed["grounds"],
        json!([
            {"participant": "p1", "grounds": "named in the topic's history"},
            {"participant": "p2", "grounds": "owns the affected module"}
        ])
    );
    assert_eq!(listed["call_list"], json!([]));
}

#[test]
fn e08_r_a_cancel_keeps_what_was_received_and_creates_no_consensus() {
    let answer = route(
        "participant-select",
        &json!({"action": "cancel", "task": "1384", "attempt": "att-1",
                "observed": {
                    "available": [{"id": "p1", "grounds": "g1"},
                                  {"id": "p2", "grounds": "g2"}],
                    "authenticated": ["p1", "p2"], "browser": [],
                    "received": ["p1"]},
                "selection": {"chosen": ["p1", "p2"]},
                "topic": TOPIC}),
    )
    .expect("answered");
    assert_eq!(answer["state"], "partial");
    // What was received is preserved...
    assert_eq!(answer["received"], json!(["p1"]));
    // ...nothing is re-requested: a cancel contacts nobody...
    assert_eq!(answer["call_list"], json!([]));
    // ...and there is **no consensus field at all**, not an empty one.
    let obj = answer.as_object().expect("an object");
    for absent in ["consensus", "result", "agreement", "conclusion"] {
        assert!(!obj.contains_key(absent), "{absent} exists on a cancel");
    }
}

#[test]
fn no_reachable_state_claims_an_approval_or_a_deployment() {
    // Every state reachable without a journal row. `started` is unreachable
    // here by construction — that is the point of the whole revision — and is
    // covered in `tests/participant_confirmation.rs`.
    for (expected, action) in [
        ("candidates", "candidates"),
        ("confirmed", "confirm"),
        ("partial", "cancel"),
    ] {
        let answer = route(
            "participant-select",
            &payload(action, json!(["p1", "p2"]), observed_two()),
        )
        .expect("answered");
        assert_eq!(answer["state"], expected);
        let obj = answer.as_object().expect("an object");
        for forbidden in ["approved", "release", "deploy", "commit", "merge"] {
            assert!(!obj.contains_key(forbidden), "{expected} has {forbidden}");
        }
        assert!(
            !answer.to_string().contains("approve"),
            "{expected} mentions approval: {answer}"
        );
        // No state but `started` may carry a call list, and `started` needs a
        // durable row no caller can fabricate.
        assert_eq!(answer["call_list"], json!([]), "{expected} has a call list");
    }
}

#[test]
fn the_same_facts_answer_identically() {
    for action in ["candidates", "confirm", "cancel", "start"] {
        let request = payload(action, json!(["p1", "p2"]), observed_two());
        assert_eq!(
            route("participant-select", &request),
            route("participant-select", &request),
            "{action} answered differently the second time"
        );
    }
}

#[test]
fn an_op_it_does_not_own_runs_nothing_and_a_non_object_is_refused() {
    assert_eq!(
        dispatch("audit", &json!({"action": "candidates"})),
        Err("participant_selection/unsupported-op")
    );
    assert_eq!(
        dispatch("participant-select", &json!([])),
        Err("participant_selection/payload_must_be_object")
    );
}
