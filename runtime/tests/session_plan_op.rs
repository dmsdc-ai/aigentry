//! `session-plan` — the first slice of the session seam.
//!
//! **Provisional work.** The shape is proposed in the session-seam design
//! note and is not a decision already taken.
//!
//! What this op is for: until now **no op reached `host`**, the module that
//! carries C05 and D02–D04 — `grep 'host::' runtime/src/*.rs` outside
//! `host.rs` itself finds nothing. A user command could not start a session
//! through the engine's gates at all. This slice makes exactly one path
//! reachable: route → `create`'s gates → a journaled reservation → an answer
//! naming the one action to perform. **It creates nothing.** No process, no
//! socket, no PTY, no daemon; the op is offline and one-shot like every other.
//!
//! The tests are written against behaviour through `route`, not against the
//! implementation, so they would pass over any correct rendering of it.
//!
//! **Unix-only, like every suite that needs the journal.** The modules this
//! reaches are declared under `#[cfg(unix)]`, so without the same mark here
//! the Windows job gets a compile error for the whole binary — neither a pass
//! nor a fail, and `cargo test` stops — instead of an honest absence.
#![cfg(unix)]

use serde_json::{json, Value};

mod support;
use support::{journal_root, plan_request};

// ---------------------------------------------------------------- the Red

/// Phase 1 answers with **one** action, names the target it was asked for, and
/// says the gate was reserved. Nothing in the answer is a permission: there is
/// no permit, no receipt and no token a second caller could present.
#[test]
fn phase_one_names_the_one_action_and_reserves_the_gate() {
    let root = journal_root("plan-one-action");
    let answer = aigentry_runtime::route("session-plan", &plan_request(&root, "t-1", "a-1"))
        .expect("the route answers");

    assert_eq!(answer["phase"], json!("planned"), "answer was {answer}");
    assert_eq!(answer["action"], json!("start_session"));
    assert_eq!(answer["gate"], json!("reserved"));
    assert_eq!(answer["target"]["session_id"], json!("sess-1"));
    assert_eq!(answer["target"]["generation"], json!(7));

    // The whole answer, field for field. A field added here is a field a
    // caller could start depending on, so the set is pinned.
    let fields: Vec<&String> = answer.as_object().expect("an object").keys().collect();
    assert_eq!(
        fields,
        vec!["action", "attempt", "gate", "phase", "target"],
        "the answer is a report and carries nothing else: {answer}"
    );
    for forbidden in [
        "permit",
        "permitted",
        "verdict",
        "matches",
        "receipt",
        "token",
    ] {
        assert!(
            answer.get(forbidden).is_none(),
            "an answer must never carry {forbidden}"
        );
    }
}

/// **D02-R, the point of the slice.** 생성 직후 확인 응답을 잃으면 … 확인 전
/// 재생성하지 않는다. The caller lost phase 1's answer and asks the identical
/// question again. It must not get a second action.
#[test]
fn a_second_identical_request_after_a_lost_answer_produces_no_second_action() {
    let root = journal_root("plan-d02r");
    let first = aigentry_runtime::route("session-plan", &plan_request(&root, "t-1", "a-1"))
        .expect("the route answers");
    assert_eq!(first["action"], json!("start_session"));

    // The answer above is lost in transit. The same request, byte for byte.
    let second = aigentry_runtime::route("session-plan", &plan_request(&root, "t-1", "a-1"))
        .expect("the route answers");

    assert_eq!(second["phase"], json!("already_reserved"));
    assert_eq!(
        second["gate"],
        json!("pending"),
        "the first reservation is still open and is reported as such"
    );
    assert!(
        second.get("action").is_none(),
        "a second action is exactly what must not happen: {second}"
    );
}

/// A reservation is per `(task, attempt)`, so another attempt is not blocked by
/// the first — otherwise the rule above would be indistinguishable from a
/// journal that simply refuses everything after one call.
#[test]
fn another_attempt_is_not_blocked_by_the_first_reservation() {
    let root = journal_root("plan-other-attempt");
    let _ = aigentry_runtime::route("session-plan", &plan_request(&root, "t-1", "a-1"))
        .expect("the route answers");
    let other = aigentry_runtime::route("session-plan", &plan_request(&root, "t-1", "a-2"))
        .expect("the route answers");
    assert_eq!(other["action"], json!("start_session"));
}

// ------------------------------------------------------------- the settle

/// The settle half records what was observed. A receipt for the exact target
/// completes the gate.
#[test]
fn settle_records_an_observation_and_completes_the_gate() {
    let root = journal_root("plan-settle-observed");
    let _ = aigentry_runtime::route("session-plan", &plan_request(&root, "t-1", "a-1"))
        .expect("the route answers");

    let mut request = plan_request(&root, "t-1", "a-1");
    request["settle"] = json!({
        "observed": { "machine": "m-1", "session_id": "sess-1", "generation": 7 }
    });
    let answer = aigentry_runtime::route("session-plan", &request).expect("the route answers");

    assert_eq!(answer["phase"], json!("settled"));
    assert_eq!(answer["gate"], json!("completed"));
    assert_eq!(answer["observation"], json!("created"));

    // **store12: the row is not the whole record.** A completed `create` row
    // says this attempt created *a* session; the receipt says which one, and
    // the wind-down op's ownership gate rests on it. Each field is the
    // observation's own — `host` the provider endpoint, `machine` the machine.
    assert_eq!(answer["receipt"], json!("written"));
    let receipt = aigentry_runtime::attempt_store::Journal::open(&root)
        .expect("journal opens")
        .receipt("t-1", "a-1")
        .expect("readable")
        .expect("a receipt exists");
    assert_eq!(
        receipt,
        aigentry_runtime::attempt_store::Receipt {
            host: "provider.invalid".to_string(),
            machine: "m-1".to_string(),
            session: "sess-1".to_string(),
            generation: 7,
        }
    );
}

/// A settle for **another** target writes no receipt: nothing was observed to
/// have been created here, so there is nothing to identify.
#[test]
fn a_settle_for_another_target_writes_no_receipt() {
    let root = journal_root("plan-settle-other-receipt");
    let _ = aigentry_runtime::route("session-plan", &plan_request(&root, "t-1", "a-1"))
        .expect("the route answers");

    let mut request = plan_request(&root, "t-1", "a-1");
    request["settle"] = json!({
        "observed": { "machine": "m-1", "session_id": "sess-other", "generation": 7 }
    });
    let answer = aigentry_runtime::route("session-plan", &request).expect("the route answers");
    assert_eq!(answer["observation"], json!("other_target"));
    assert!(
        aigentry_runtime::attempt_store::Journal::open(&root)
            .expect("journal opens")
            .receipt("t-1", "a-1")
            .expect("readable")
            .is_none(),
        "{answer}"
    );
}

/// **The lost answer stays unknown.** `observed: null` is a first-class answer,
/// not a missing field, and it neither completes the gate nor produces another
/// action — the caller is told the outcome is still unknown and nothing is
/// re-sent (D03-R's rule, applied to the create's own acknowledgement).
#[test]
fn settle_with_nothing_observed_stays_unknown_and_sends_nothing() {
    let root = journal_root("plan-settle-unknown");
    let _ = aigentry_runtime::route("session-plan", &plan_request(&root, "t-1", "a-1"))
        .expect("the route answers");

    let mut request = plan_request(&root, "t-1", "a-1");
    request["settle"] = json!({ "observed": Value::Null });
    let answer = aigentry_runtime::route("session-plan", &request).expect("the route answers");

    assert_eq!(answer["phase"], json!("settled"));
    assert_eq!(answer["observation"], json!("unknown"));
    assert_eq!(
        answer["gate"],
        json!("pending"),
        "an unknown outcome leaves the gate open; only a trusted \
         reconciliation may label it, and this op is not one"
    );
    assert!(answer.get("action").is_none(), "nothing is re-sent");

    // And asking again still does not produce an action.
    let again = aigentry_runtime::route("session-plan", &plan_request(&root, "t-1", "a-1"))
        .expect("the route answers");
    assert!(again.get("action").is_none());
}

/// An observation naming a different session answers nothing about this one.
#[test]
fn settle_refuses_an_observation_for_another_target() {
    let root = journal_root("plan-settle-wrong-target");
    let _ = aigentry_runtime::route("session-plan", &plan_request(&root, "t-1", "a-1"))
        .expect("the route answers");

    let mut request = plan_request(&root, "t-1", "a-1");
    request["settle"] = json!({
        "observed": { "machine": "m-1", "session_id": "sess-2", "generation": 7 }
    });
    let answer = aigentry_runtime::route("session-plan", &request).expect("the route answers");
    assert_eq!(answer["observation"], json!("other_target"));
    assert_eq!(answer["gate"], json!("pending"));
}

/// A generation that is not the one asked for is a different session (D03-X),
/// even with the same id.
#[test]
fn settle_refuses_the_same_id_at_another_generation() {
    let root = journal_root("plan-settle-other-generation");
    let _ = aigentry_runtime::route("session-plan", &plan_request(&root, "t-1", "a-1"))
        .expect("the route answers");

    let mut request = plan_request(&root, "t-1", "a-1");
    request["settle"] = json!({
        "observed": { "machine": "m-1", "session_id": "sess-1", "generation": 8 }
    });
    let answer = aigentry_runtime::route("session-plan", &request).expect("the route answers");
    assert_eq!(answer["observation"], json!("other_target"));
}

// --------------------------------------------------- nothing observed

/// **With no adapter bound, a named not-observed answer — never a simulated
/// success.**
///
/// This case was found by the implementation, not predicted: the first version
/// of the op supplied its own version strings to the D01 report and the engine
/// refused the create `preflight_not_established`, because `enabled_for`
/// (`transport.rs:519`) requires both versions and a generation, all of them
/// observations of a daemon. The op has no daemon to ask. Inventing the
/// strings would have been fabricating an observation to get past a gate, so
/// the request carries them instead and `null` is answered honestly.
#[test]
fn with_no_daemon_observed_the_answer_names_the_unobserved_fact() {
    let root = journal_root("plan-no-daemon");
    let mut request = plan_request(&root, "t-1", "a-1");
    request["observations"]["daemon"] = Value::Null;

    let answer = aigentry_runtime::route("session-plan", &request).expect("the route answers");

    assert_eq!(answer["phase"], json!("not_observed"));
    assert_eq!(answer["not_observed"]["fact"], json!("reachability"));
    assert_eq!(answer["not_observed"]["reason"], json!("no_adapter_bound"));
    assert!(
        answer.get("action").is_none(),
        "an unobserved fact never yields an action: {answer}"
    );
}

/// And it reserves nothing, so the caller may ask again once an adapter is
/// bound. An unobserved fact must not consume the attempt's one create gate.
#[test]
fn an_unobserved_daemon_reserves_no_gate() {
    let root = journal_root("plan-no-daemon-no-gate");
    let mut blind = plan_request(&root, "t-1", "a-1");
    blind["observations"]["daemon"] = Value::Null;
    let _ = aigentry_runtime::route("session-plan", &blind).expect("the route answers");

    let later = aigentry_runtime::route("session-plan", &plan_request(&root, "t-1", "a-1"))
        .expect("the route answers");
    assert_eq!(
        later["action"],
        json!("start_session"),
        "the gate was never spent: {later}"
    );
}

/// A refused decision is the engine's to make, and its code is passed through
/// unchanged rather than re-worded here.
#[test]
fn an_unapproved_create_is_refused_in_the_kernels_own_words() {
    let root = journal_root("plan-unapproved");
    let mut request = plan_request(&root, "t-1", "a-1");
    request["approvals"]["create"] = Value::Null;

    let answer = aigentry_runtime::route("session-plan", &request).expect("the route answers");
    assert_eq!(answer["phase"], json!("refused"));
    assert!(
        answer.get("action").is_none(),
        "a refusal never carries an action: {answer}"
    );
    assert_ne!(
        answer["reason"],
        json!("planned"),
        "the reason is the kernel's code: {answer}"
    );
}

// ------------------------------------------------------------ the request

/// The payload is an allow-list: an unknown field is refused rather than
/// ignored, so a caller cannot smuggle one in and have it silently dropped.
#[test]
fn an_unknown_request_field_is_refused() {
    let root = journal_root("plan-unknown-field");
    let mut request = plan_request(&root, "t-1", "a-1");
    request["verdict"] = json!("allowed");
    assert_eq!(
        aigentry_runtime::route("session-plan", &request).err(),
        Some("invalid_request")
    );
}

/// **No caller-supplied verdict, anywhere.** Each of these is a fact the kernel
/// is supposed to observe or decide; naming one in the request is refused by
/// the allow-list above, which is what keeps this op from becoming the hole
/// earlier reviews rejected in the decision kernels.
#[test]
fn no_request_field_may_carry_a_verdict_a_match_or_a_permission() {
    let root = journal_root("plan-no-verdict");
    for field in [
        "verdict",
        "matches",
        "permitted",
        "allowed",
        "permit",
        "reachable",
        "approved",
        "decision",
    ] {
        let mut request = plan_request(&root, "t-1", "a-1");
        request[field] = json!(true);
        assert_eq!(
            aigentry_runtime::route("session-plan", &request).err(),
            Some("invalid_request"),
            "{field} must not be accepted from a caller"
        );
    }
}

/// A missing journal root is refused, not invented: the op never makes a
/// journal directory, because a typo would otherwise get its own empty journal
/// in which every attempt looks unstarted (`attempt_store.rs:360-368`).
#[test]
fn an_absent_journal_root_is_refused_and_never_created() {
    let root = journal_root("plan-absent-root");
    let missing = root.join("not-there");
    let mut request = plan_request(&root, "t-1", "a-1");
    request["journal_root"] = json!(missing.to_str().expect("utf-8"));

    let answer = aigentry_runtime::route("session-plan", &request).expect("the route answers");
    assert_eq!(answer["phase"], json!("refused"));
    assert_eq!(answer["reason"], json!("journal_unavailable"));
    assert!(!missing.exists(), "the op must not create a journal root");
}

/// The reservation is a real row on disk, not a flag this op keeps in memory:
/// phase 1 is a separate process from phase 2 in production, and the whole
/// design rests on the journal being what crosses that boundary.
#[test]
fn the_reservation_is_a_real_record_under_the_journal_root() {
    let root = journal_root("plan-real-record");
    let before = std::fs::read_dir(&root).expect("readable").count();
    let _ = aigentry_runtime::route("session-plan", &plan_request(&root, "t-1", "a-1"))
        .expect("the route answers");
    let after = std::fs::read_dir(&root).expect("readable").count();
    assert!(
        after > before,
        "phase 1 wrote nothing to {root:?}: the gate would not survive the \
         process boundary"
    );
}
