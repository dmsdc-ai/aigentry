//! Behavioural checks for the two attempt-evidence ops, through the public
//! route table only: `provider-result` (C05) and `session-check` (D02-04).
//!
//! Everything here is *evidence being read*. No test starts a session, contacts
//! a provider, authenticates, or carries a credential: every payload is an
//! inert JSON document of dummy identifiers, and the only thing asserted is how
//! the engine classifies it. An answer here never means an action happened.

use aigentry_runtime::route;
use serde_json::{json, Value};

/// The op's answer, or the stable error category it refused with.
fn ask(op: &str, payload: Value) -> Result<Value, &'static str> {
    route(op, &payload)
}

/// Assert an op answered exactly this object — no extra keys, ever.
fn answers(op: &str, payload: Value, expected: Value) {
    let got = ask(op, payload).unwrap_or_else(|code| panic!("{op}: refused with {code:?}"));
    assert_eq!(got, expected, "{op}: wrong classification");
}

/// Assert an op refused with exactly this stable category.
fn refuses(op: &str, payload: Value, expected: &str) {
    match ask(op, payload) {
        Err(code) => assert_eq!(code, expected, "{op}: wrong refusal category"),
        Ok(answer) => panic!("{op}: accepted malformed evidence, answered {answer}"),
    }
}

/// No output may echo any part of the evidence back: not a prompt, not provider
/// text, not a screen fragment, not an identifier.
fn carries_no_echo(answer: &Value) {
    let text = answer.to_string();
    for forbidden in [
        "prompt", "text", "detail", "t-1384", "a-7", "sess-1", "rcpt-1",
    ] {
        assert!(
            !text.contains(forbidden),
            "answer leaked {forbidden:?}: {text}"
        );
    }
}

// ===========================================================================
// C05 — `provider-result`
// ===========================================================================

/// A full, ordered, acknowledged run whose terminal names *this* attempt under
/// the receipt that was issued. The one shape that settles anything.
fn complete_run() -> Value {
    json!({
        "task": "t-1384",
        "attempt": "a-7",
        "provider": "dummy-provider",
        "events": [
            {"kind": "ack", "receipt": "rcpt-1"},
            {"kind": "chunk", "receipt": "rcpt-1", "index": 0},
            {"kind": "chunk", "receipt": "rcpt-1", "index": 1},
            {"kind": "terminal", "task": "t-1384", "attempt": "a-7", "receipt": "rcpt-1"},
            {"kind": "exit", "code": 0}
        ]
    })
}

/// Replace just the event list of an otherwise well-formed run.
fn run_with(events: Value) -> Value {
    let mut run = complete_run();
    run["events"] = events;
    run
}

#[test]
fn a_confirmed_terminal_is_the_only_thing_reported_as_observed() {
    let answer = ask("provider-result", complete_run()).expect("well-formed evidence");
    assert_eq!(answer, json!({"status": "terminal_observed"}));
    carries_no_echo(&answer);
}

#[test]
fn a_clean_exit_without_a_terminal_settles_nothing() {
    // Acknowledged, then exit 0. A zero status is not an answer — the C05 core.
    answers(
        "provider-result",
        run_with(json!([
            {"kind": "ack", "receipt": "rcpt-1"},
            {"kind": "exit", "code": 0}
        ])),
        json!({"status": "unknown", "reason": "no_terminal"}),
    );
}

#[test]
fn a_frame_under_another_receipt_does_not_belong_to_this_run() {
    answers(
        "provider-result",
        run_with(json!([
            {"kind": "ack", "receipt": "rcpt-1"},
            {"kind": "chunk", "receipt": "rcpt-9", "index": 0},
            {"kind": "terminal", "task": "t-1384", "attempt": "a-7", "receipt": "rcpt-1"},
            {"kind": "exit", "code": 0}
        ])),
        json!({"status": "unknown", "reason": "receipt_mismatch"}),
    );
}

#[test]
fn a_structured_refusal_is_reported_as_refused_not_as_an_answer() {
    // Reported as the provider's own refusal category, with no login attempted
    // and no other provider tried. This says nothing was authenticated.
    answers(
        "provider-result",
        run_with(json!([
            {"kind": "rejected", "reason": "not_authenticated"},
            {"kind": "exit", "code": 1}
        ])),
        json!({"status": "rejected", "reason": "not_authenticated"}),
    );
}

#[test]
fn lost_contact_after_an_acknowledgement_is_not_a_completion() {
    let answer = ask(
        "provider-result",
        run_with(json!([
            {"kind": "ack", "receipt": "rcpt-1"},
            {"kind": "chunk", "receipt": "rcpt-1", "index": 0},
            {"kind": "disconnected"}
        ])),
    )
    .expect("well-formed evidence");
    assert_ne!(
        answer,
        json!({"status": "terminal_observed"}),
        "a disconnect never confirms a terminal"
    );
    assert_eq!(answer["status"], json!("unknown"), "got {answer}");
    carries_no_echo(&answer);
}

#[test]
fn chunk_indices_must_start_at_zero_and_advance_by_one() {
    let answer = ask(
        "provider-result",
        run_with(json!([
            {"kind": "ack", "receipt": "rcpt-1"},
            {"kind": "chunk", "receipt": "rcpt-1", "index": 0},
            {"kind": "chunk", "receipt": "rcpt-1", "index": 2},
            {"kind": "terminal", "task": "t-1384", "attempt": "a-7", "receipt": "rcpt-1"},
            {"kind": "exit", "code": 0}
        ])),
    )
    .expect("well-formed evidence");
    assert_eq!(
        answer,
        json!({"status": "unknown", "reason": "chunk_order_broken"})
    );
}

#[test]
fn a_terminal_naming_another_attempt_settles_nothing_about_this_one() {
    answers(
        "provider-result",
        run_with(json!([
            {"kind": "ack", "receipt": "rcpt-1"},
            {"kind": "terminal", "task": "t-1384", "attempt": "a-8", "receipt": "rcpt-1"},
            {"kind": "exit", "code": 0}
        ])),
        json!({"status": "unknown", "reason": "attempt_mismatch"}),
    );
}

#[test]
fn provider_evidence_is_strict_about_its_own_shape() {
    const CODE: &str = "invalid_provider_evidence";

    // An unexpected top-level field.
    let mut extra = complete_run();
    extra["prompt"] = json!("do the thing");
    refuses("provider-result", extra, CODE);

    // An unexpected field inside an event — notably any carried text.
    refuses(
        "provider-result",
        run_with(json!([
            {"kind": "ack", "receipt": "rcpt-1", "text": "hello"},
            {"kind": "exit", "code": 0}
        ])),
        CODE,
    );

    // A missing required field.
    let mut missing = complete_run();
    assert!(missing
        .as_object_mut()
        .unwrap()
        .remove("provider")
        .is_some());
    refuses("provider-result", missing, CODE);

    // Empty identifiers are not identifiers.
    let mut empty = complete_run();
    empty["attempt"] = json!("");
    refuses("provider-result", empty, CODE);

    // Wrong types, an unknown event kind, and a non-object envelope.
    let mut wrong = complete_run();
    wrong["events"] = json!({"kind": "ack"});
    refuses("provider-result", wrong, CODE);
    refuses(
        "provider-result",
        run_with(json!([{"kind": "whatever"}])),
        CODE,
    );
    refuses("provider-result", json!([]), CODE);
    refuses("provider-result", json!(null), CODE);

    // An index that is not a safe non-negative integer.
    refuses(
        "provider-result",
        run_with(json!([
            {"kind": "ack", "receipt": "rcpt-1"},
            {"kind": "chunk", "receipt": "rcpt-1", "index": -1}
        ])),
        CODE,
    );
}

// ===========================================================================
// D02-04 — `session-check`
// ===========================================================================

/// The six-field target both sides are compared on.
fn target() -> Value {
    json!({
        "task": "t-1384",
        "attempt": "a-7",
        "host": "dummy-host",
        "machine": "dummy-machine",
        "session_id": "sess-1",
        "generation": 3
    })
}

/// Evidence that the session observed *is* the one addressed, owned by this
/// attempt, unprotected and ready.
fn matching(action: &str) -> Value {
    let mut observed = target();
    observed["protected"] = json!(false);
    observed["ready"] = json!("ready");
    json!({"action": action, "expected": target(), "observed": observed})
}

/// The same, with one field of the observed record altered.
fn observed_with(action: &str, key: &str, value: Value) -> Value {
    let mut evidence = matching(action);
    evidence["observed"][key] = value;
    evidence
}

#[test]
fn an_exactly_matching_record_is_reported_as_matched() {
    for action in ["create", "deliver", "submit", "read", "detach", "stop"] {
        let answer = ask("session-check", matching(action)).expect("well-formed evidence");
        assert_eq!(answer, json!({"status": "matched"}), "action {action}");
        carries_no_echo(&answer);
    }
}

#[test]
fn no_record_at_all_leaves_identity_unconfirmed() {
    // Not a refusal and certainly not a match: nothing was observed, so the
    // live session's identity — and its protection — are simply unknown.
    answers(
        "session-check",
        json!({"action": "read", "expected": target(), "observed": null}),
        json!({"status": "unknown", "reason": "identity_unconfirmed"}),
    );
}

#[test]
fn a_record_this_attempt_did_not_create_is_not_owned() {
    // The recorded creator is another attempt of the same task. A different
    // attempt is a different scope, re-checked from scratch — never widened.
    answers(
        "session-check",
        observed_with("read", "attempt", json!("a-8")),
        json!({"status": "refused", "reason": "not_owned"}),
    );
    answers(
        "session-check",
        observed_with("read", "task", json!("t-9999")),
        json!({"status": "refused", "reason": "not_owned"}),
    );
}

#[test]
fn a_session_somewhere_else_is_refused_not_matched() {
    answers(
        "session-check",
        observed_with("read", "machine", json!("other-machine")),
        json!({"status": "refused", "reason": "machine_mismatch"}),
    );
    answers(
        "session-check",
        observed_with("read", "host", json!("other-host")),
        json!({"status": "refused", "reason": "machine_mismatch"}),
    );
}

#[test]
fn the_same_id_at_another_generation_is_not_the_same_session() {
    answers(
        "session-check",
        observed_with("read", "generation", json!(4)),
        json!({"status": "refused", "reason": "generation_mismatch"}),
    );
}

#[test]
fn a_protected_session_is_refused_even_with_ownership_evidence() {
    for action in ["deliver", "submit", "read", "detach", "stop"] {
        answers(
            "session-check",
            observed_with(action, "protected", json!(true)),
            json!({"status": "refused", "reason": "protected_session"}),
        );
    }
}

#[test]
fn readiness_is_required_for_delivery_and_submission_only() {
    for action in ["deliver", "submit"] {
        for ready in ["not_ready", "unknown"] {
            answers(
                "session-check",
                observed_with(action, "ready", json!(ready)),
                json!({"status": "refused", "reason": "readiness_unknown"}),
            );
        }
    }
    // Reading, detaching and stopping do not depend on readiness, so an
    // unknown one is not allowed to block them.
    for action in ["create", "read", "detach", "stop"] {
        answers(
            "session-check",
            observed_with(action, "ready", json!("unknown")),
            json!({"status": "matched"}),
        );
    }
}

#[test]
fn session_evidence_is_strict_about_its_own_shape() {
    const CODE: &str = "invalid_session_evidence";

    // An action that is not one of the six.
    let mut unknown_action = matching("read");
    unknown_action["action"] = json!("launch");
    refuses("session-check", unknown_action, CODE);

    // Unexpected fields, at either level.
    let mut extra = matching("read");
    extra["cwd"] = json!("/tmp");
    refuses("session-check", extra, CODE);
    let mut extra_observed = matching("read");
    extra_observed["observed"]["screen"] = json!("...");
    refuses("session-check", extra_observed, CODE);

    // A missing field of the six, on either side.
    let mut missing = matching("read");
    missing["expected"]
        .as_object_mut()
        .unwrap()
        .remove("session_id");
    refuses("session-check", missing, CODE);

    // Generations must be positive safe integers; readiness must be the enum;
    // `protected` must be a boolean.
    for bad in [json!(0), json!(-1), json!("3"), json!(1.5)] {
        refuses(
            "session-check",
            observed_with("read", "generation", bad),
            CODE,
        );
    }
    refuses(
        "session-check",
        observed_with("read", "ready", json!("yes")),
        CODE,
    );
    refuses(
        "session-check",
        observed_with("read", "protected", json!("false")),
        CODE,
    );

    // Empty identifiers, and an envelope that is not an object.
    refuses(
        "session-check",
        observed_with("read", "host", json!("")),
        CODE,
    );
    refuses("session-check", json!("read"), CODE);
}

#[test]
fn neither_op_is_a_way_to_make_anything_happen() {
    // Both ops are pure readings of supplied evidence: the same payload read
    // twice gives the same answer, and reading one never authorizes, starts,
    // contacts or stops anything. Nothing here can observe an action because
    // no action is reachable from a JSON document.
    for (op, payload) in [
        ("provider-result", complete_run()),
        ("session-check", matching("stop")),
    ] {
        let first = ask(op, payload.clone());
        let second = ask(op, payload);
        assert!(first.is_ok(), "{op} did not read its evidence at all");
        assert_eq!(first, second, "{op} is not a pure reading of its evidence");
    }
}
