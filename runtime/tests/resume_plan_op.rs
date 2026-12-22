//! The JSON boundary of the resume-plan kernel.
//!
//! Nothing here touches disk, a socket or a process: every fact is the
//! caller's statement, and the point of the boundary is that a statement
//! nobody made stays a statement nobody made.

use aigentry_runtime::resume_plan_op::dispatch;
use serde_json::{json, Value};

const OP: &str = "resume-plan";

/// A record whose every field is stated, at the step the caller names.
fn record(step: &str) -> Value {
    json!({
        "format": 1,
        "job": "job-1",
        "source_binding": "src-1",
        "target_format": "fmt-1",
        "temporary_identity": "tmp-1",
        "publication_identity": "pub-1",
        "last_durable_step": step,
    })
}

/// Every fact stated, with the record at `step` and the target published.
fn facts(step: &str, published: bool) -> Value {
    json!({
        "facts": {
            "ownership": true,
            "record": record(step),
            "source_binding_now": "src-1",
            "publication_identity_now": "pub-1",
            "published_target": published,
            "cancelled": false,
        }
    })
}

/// **Every step durable and the target published: the job is complete.**
#[test]
fn a_job_published_and_confirmed_is_complete() {
    let answer = dispatch(OP, &facts("publication-confirmed", true)).expect("an answer");

    assert_eq!(answer["decision"], json!("complete"), "{answer}");
    assert_eq!(answer["resumable_at"], Value::Null, "nothing to resume");
    assert_eq!(answer["blocked"], json!([]), "{answer}");
}

/// **Nothing durable yet: the answer names where a resume begins.**
#[test]
fn a_job_with_no_durable_progress_is_not_started_and_names_its_first_step() {
    let answer = dispatch(OP, &facts("not-started", false)).expect("an answer");

    assert_eq!(answer["decision"], json!("not-started"), "{answer}");
    assert_eq!(
        answer["resumable_at"],
        json!("inputs-validated"),
        "a resume continues at the next step, not the last one: {answer}"
    );
    assert_eq!(answer["blocked"], json!([]), "{answer}");
}

/// **A fact nobody looked at blocks; it never permits.**
///
/// The key is not in the payload, so nothing was observed about it. An
/// unobserved source binding cannot be compared with the record's, and an
/// unmade comparison is not a match.
#[test]
fn a_fact_that_was_never_looked_at_blocks_the_resume() {
    let mut payload = facts("inputs-validated", false);
    payload["facts"]
        .as_object_mut()
        .expect("object")
        .remove("source_binding_now");

    let answer = dispatch(OP, &payload).expect("an answer");

    assert_eq!(answer["decision"], json!("blocked"), "{answer}");
    assert_eq!(
        answer["blocked"],
        json!(["source-binding-not-read"]),
        "{answer}"
    );
    assert_eq!(answer["resumable_at"], Value::Null, "no step is offered");
}

/// **Looked at and not there is a different answer from never looked at.**
///
/// `null` says the fact was sought and found missing. That is a binding which
/// is no longer what the record names — drift — and not an unread one.
#[test]
fn a_fact_observed_absent_answers_differently_from_one_never_observed() {
    let mut payload = facts("inputs-validated", false);
    payload["facts"]["source_binding_now"] = Value::Null;

    let answer = dispatch(OP, &payload).expect("an answer");

    assert_eq!(
        answer["blocked"],
        json!(["source-binding-changed"]),
        "{answer}"
    );
    let mut unread = facts("inputs-validated", false);
    unread["facts"]
        .as_object_mut()
        .expect("object")
        .remove("source_binding_now");
    let other = dispatch(OP, &unread).expect("an answer");
    assert_ne!(
        answer, other,
        "absent and unobserved must not share an answer"
    );
}

/// **Ownership that was not re-acquired offers no resume.**
#[test]
fn a_resume_without_reacquired_ownership_is_blocked() {
    let mut payload = facts("inputs-validated", false);
    payload["facts"]["ownership"] = json!(false);

    let answer = dispatch(OP, &payload).expect("an answer");

    assert_eq!(
        answer["blocked"],
        json!(["ownership-not-reacquired"]),
        "{answer}"
    );
    assert_eq!(answer["resumable_at"], Value::Null, "{answer}");
}

/// **A record ahead of the target suggests no re-copying.**
///
/// The record says the material was published; the target says it is not
/// there. Neither direction is believed, and nothing in the answer invites
/// the copy to be repeated.
#[test]
fn a_record_ahead_of_the_target_offers_no_step() {
    let answer = dispatch(OP, &facts("published", false)).expect("an answer");

    assert_eq!(
        answer["blocked"],
        json!(["progress-record-ahead-of-the-target"]),
        "{answer}"
    );
    assert_eq!(answer["resumable_at"], Value::Null, "no step to repeat");
    assert_eq!(answer["decision"], json!("blocked"), "{answer}");
}

/// **A key the kernel does not know is refused, never ignored.**
///
/// Dropping it silently would answer a question that was not the one asked.
#[test]
fn a_fact_the_kernel_does_not_know_is_refused() {
    let mut payload = facts("inputs-validated", false);
    payload["facts"]["resume_anyway"] = json!(true);

    let answer = dispatch(OP, &payload);

    assert_eq!(answer, Err("resume_plan/unknown_key"), "{answer:?}");
}

/// **A caller that states the decision is refused for stating it.**
///
/// The decision is the kernel's; a request carrying one is not a request for
/// a decision, and the word is not quietly dropped either.
#[test]
fn a_payload_asserting_its_own_decision_is_refused() {
    let mut payload = facts("not-started", false);
    payload["decision"] = json!("complete");

    let refused = dispatch(OP, &payload);
    assert_eq!(refused, Err("resume_plan/unknown_key"), "{refused:?}");

    let mut inside = facts("not-started", false);
    inside["facts"]["decision"] = json!("complete");
    assert_eq!(
        dispatch(OP, &inside),
        Err("resume_plan/unknown_key"),
        "stated among the facts it is still the caller's word"
    );
}

/// **A step is one of the kernel's words, in the kernel's order.**
///
/// A number is not a step, and neither is a word the kernel does not use:
/// the order of the steps is the kernel's and cannot be restated here.
#[test]
fn a_step_that_is_not_one_of_the_kernels_words_is_refused() {
    let mut numeric = facts("not-started", false);
    numeric["facts"]["record"]["last_durable_step"] = json!(3);
    assert_eq!(dispatch(OP, &numeric), Err("resume_plan/not_a_step"));

    let mut unknown = facts("not-started", false);
    unknown["facts"]["record"]["last_durable_step"] = json!("published-and-confirmed");
    assert_eq!(dispatch(OP, &unknown), Err("resume_plan/not_a_step"));

    let mut cased = facts("not-started", false);
    cased["facts"]["record"]["last_durable_step"] = json!("Published");
    assert_eq!(dispatch(OP, &cased), Err("resume_plan/not_a_step"));
}

/// **No error carries any fragment of the payload.**
///
/// Not a field name, not a value, not a length. An error says which rule was
/// broken; what the caller sent is not repeated back to it.
#[test]
fn no_error_repeats_anything_the_caller_sent() {
    let secret = "s3cret-value-9999";
    let mut payloads = Vec::new();
    let mut unknown = facts("not-started", false);
    unknown["facts"][secret] = json!(secret);
    payloads.push(unknown);
    let mut bad_step = facts("not-started", false);
    bad_step["facts"]["record"]["last_durable_step"] = json!(secret);
    payloads.push(bad_step);
    let mut bad_flag = facts("not-started", false);
    bad_flag["facts"]["ownership"] = json!(secret);
    payloads.push(bad_flag);
    payloads.push(json!(secret));
    payloads.push(json!({ "facts": secret }));

    for payload in payloads {
        let message = dispatch(OP, &payload).expect_err("each of these is refused");
        assert!(
            !message.contains(secret) && !message.contains("17") && !message.contains("facts\""),
            "the error repeated something the caller sent: {message}"
        );
        assert!(
            message.starts_with("resume_plan/"),
            "errors are namespaced: {message}"
        );
    }
    assert_eq!(
        dispatch("something-else", &facts("not-started", false)),
        Err("resume_plan/unsupported_op"),
        "an op it does not own runs nothing"
    );
}
