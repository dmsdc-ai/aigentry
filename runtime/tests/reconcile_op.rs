//! C09 — the JSON boundary of the reconciliation kernel, in the dispatch
//! convention. Every identifier is a dummy label; nothing here runs, resumes
//! or contacts anything, and E2E05 is checked in every answer: when it cannot
//! be decided, zero additional executions.

use aigentry_runtime::reconcile_op::dispatch;
use aigentry_runtime::route;
use serde_json::{json, Value};

fn payload(evidence: Value) -> Value {
    json!({"attempt": "att-1", "evidence": evidence})
}

fn ok(payload: Value) -> Value {
    dispatch("resume-decide", &payload).expect("answered")
}

fn err(payload: Value) -> &'static str {
    dispatch("resume-decide", &payload).expect_err("refused")
}

/// Nothing may be created unless the verdict itself says so.
fn assert_no_execution(answer: &Value) {
    assert_eq!(answer["extra_workers"], 0, "{answer}");
    assert_eq!(answer["may_create_next_attempt"], false, "{answer}");
}

#[test]
fn c09_op_the_route_reaches_the_kernel_and_answers_its_own_names() {
    let answer = route(
        "resume-decide",
        &payload(json!([
            {"kind": "received", "request_id": "req-1"},
            {"kind": "durable_checkpoint", "checkpoint": "cp-1", "stage": "input_verified"},
            {"kind": "prior_writer_stopped", "output_preserved": true}
        ])),
    )
    .expect("routed");
    assert_eq!(answer["section"], "C09");
    assert_eq!(answer["verdict"], "resume_granted");
    assert_eq!(answer["from_stage"], "input_verified");
    assert_eq!(answer["extra_workers"], 1);
    assert_eq!(answer["may_create_next_attempt"], true);
    assert_eq!(answer["grounds"], 3);
}

#[test]
fn c09_op_an_op_it_does_not_own_runs_nothing() {
    assert_eq!(
        dispatch("audit", &payload(json!([]))),
        Err("resume-decide/unsupported-op")
    );
    assert_eq!(
        dispatch("resume-decide", &json!(7)),
        Err("resume-decide/payload-must-be-object")
    );
    assert_eq!(
        dispatch("resume-decide", &json!({"evidence": []})),
        Err("resume-decide/invalid-attempt")
    );
}

/// **The behavioural case E2E05 asks for.** With any of the evidence missing,
/// the answer must not allow a next attempt to be created. Each shape below is
/// one a boundary with an ordinary default would wave through.
#[test]
fn c09_op_missing_evidence_never_authorises_an_execution() {
    // Nothing collected at all — including an absent list, which is not an
    // empty one by accident.
    let answer = ok(payload(json!([])));
    assert_eq!(answer["verdict"], "evidence_insufficient");
    assert_eq!(answer["reason"], "no_evidence");
    assert_no_execution(&answer);

    let answer = ok(json!({"attempt": "att-1"}));
    assert_eq!(answer["reason"], "no_evidence");
    assert_no_execution(&answer);

    // It left the sender, and nothing says it arrived.
    let answer = ok(payload(
        json!([{"kind": "delivered", "request_id": "req-1"}]),
    ));
    assert_eq!(answer["reason"], "delivered_without_receipt");
    assert_no_execution(&answer);

    // A deadline elapsed, and that is all. Never grounds for a rerun.
    let answer = ok(payload(json!([{"kind": "timeout"}])));
    assert_eq!(answer["reason"], "timeout_only");
    assert_no_execution(&answer);

    // It arrived, and no outcome followed.
    let answer = ok(payload(
        json!([{"kind": "received", "request_id": "req-1"}]),
    ));
    assert_eq!(answer["reason"], "received_without_outcome");
    assert_no_execution(&answer);

    // A checkpoint, but nothing about the previous writer: progress exists and
    // resuming is still refused.
    let answer = ok(payload(json!([
        {"kind": "received", "request_id": "req-1"},
        {"kind": "durable_checkpoint", "checkpoint": "cp-1", "stage": "input_verified"}
    ])));
    assert_eq!(answer["verdict"], "blocked_resume");
    assert_eq!(answer["reason"], "prior_writer_not_stopped");
    assert_no_execution(&answer);

    // The writer stopped, and its output is *not* confirmed preserved.
    let answer = ok(payload(json!([
        {"kind": "received", "request_id": "req-1"},
        {"kind": "durable_checkpoint", "checkpoint": "cp-1", "stage": "input_verified"},
        {"kind": "prior_writer_stopped", "output_preserved": false}
    ])));
    assert_eq!(answer["verdict"], "blocked_resume");
    assert_eq!(answer["reason"], "output_not_preserved");
    assert_no_execution(&answer);
}

/// **The second behavioural case.** The sub-facts whose missing value reads as
/// "go ahead" are refused by name, never defaulted. A boundary that let
/// `output_preserved` default to `true` would authorise an attempt that can
/// overwrite committed data; one that let `durable` default to `true` would
/// report success before storage was confirmed.
#[test]
fn c09_op_a_missing_sub_fact_is_never_the_reassuring_one() {
    let answer = err(payload(json!([{"kind": "prior_writer_stopped"}])));
    assert_eq!(answer, "resume-decide/invalid-evidence");

    let answer = err(payload(json!([
        {"kind": "verified_result", "result_ref": "res-1"}
    ])));
    assert_eq!(answer, "resume-decide/invalid-evidence");

    let answer = err(payload(json!([{"kind": "live_worker"}])));
    assert_eq!(answer, "resume-decide/invalid-evidence");

    // And none of them is coercible from a truthy-looking value.
    for bad in [json!("true"), json!(1), json!("yes"), json!(null)] {
        let answer = err(payload(json!([
            {"kind": "prior_writer_stopped", "output_preserved": bad.clone()}
        ])));
        assert_eq!(answer, "resume-decide/invalid-evidence", "{bad}");
    }

    // An unknown kind is refused, not skipped: a skipped ground is a ground
    // nobody weighed, and the verdict would be computed from a smaller set.
    assert_eq!(
        err(payload(json!([
            {"kind": "received", "request_id": "req-1"},
            {"kind": "looks_fine"}
        ]))),
        "resume-decide/invalid-evidence-kind"
    );
    assert_eq!(
        err(payload(json!([{"request_id": "req-1"}]))),
        "resume-decide/invalid-evidence-kind"
    );
}

/// The verdicts that do authorise something, and the ones that refuse to
/// choose. Each is the kernel's own name, and `extra_workers` follows the
/// verdict rather than the caller.
#[test]
fn c09_op_each_verdict_is_rendered_under_the_kernels_own_name() {
    // A live worker with progress only: reattach, and no new worker.
    let answer = ok(payload(json!([
        {"kind": "received", "request_id": "req-1"},
        {"kind": "live_worker", "progress_only": true}
    ])));
    assert_eq!(answer["verdict"], "reattach");
    assert_no_execution(&answer);

    // A verified, durable result: already complete, nothing re-run.
    let answer = ok(payload(json!([
        {"kind": "received", "request_id": "req-1"},
        {"kind": "verified_result", "result_ref": "res-1", "durable": true, "attempt": "att-1"}
    ])));
    assert_eq!(answer["verdict"], "already_complete");
    assert_no_execution(&answer);
    assert_ne!(answer["result_tag"], Value::Null);

    // Published but never confirmed durable: a human confirms.
    let answer = ok(payload(json!([
        {"kind": "received", "request_id": "req-1"},
        {"kind": "durable_checkpoint", "checkpoint": "cp-1", "stage": "published"},
        {"kind": "prior_writer_stopped", "output_preserved": true}
    ])));
    assert_eq!(answer["verdict"], "publish_confirmation_required");
    assert_no_execution(&answer);

    // Cancellation outranks an automatic resume.
    let answer = ok(payload(json!([
        {"kind": "received", "request_id": "req-1"},
        {"kind": "durable_checkpoint", "checkpoint": "cp-1", "stage": "input_verified"},
        {"kind": "prior_writer_stopped", "output_preserved": true},
        {"kind": "cancelled"}
    ])));
    assert_eq!(answer["verdict"], "cancelled_no_resume");
    assert_no_execution(&answer);

    // An operator authorised a retry of this very attempt: one worker, and the
    // authority is human.
    let answer = ok(payload(json!([
        {"kind": "received", "request_id": "req-1"},
        {"kind": "explicit_retry_authorized", "attempt": "att-1"}
    ])));
    assert_eq!(answer["verdict"], "retry_authorized");
    assert_eq!(answer["extra_workers"], 1);
    assert_eq!(answer["may_create_next_attempt"], true);

    // Two different checkpoint identities at the same stage: refused rather
    // than tie-broken, and the refusal does not depend on arrival order.
    let conflict = |first: &str, second: &str| {
        ok(payload(json!([
            {"kind": "received", "request_id": "req-1"},
            {"kind": "durable_checkpoint", "checkpoint": first, "stage": "input_verified"},
            {"kind": "durable_checkpoint", "checkpoint": second, "stage": "input_verified"},
            {"kind": "prior_writer_stopped", "output_preserved": true}
        ])))
    };
    let one = conflict("cp-1", "cp-2");
    assert_eq!(one["verdict"], "conflicting_checkpoint_identities");
    assert_eq!(one["stage"], "input_verified");
    assert_no_execution(&one);
    assert_eq!(one, conflict("cp-2", "cp-1"), "order changed the refusal");

    // Re-collecting the same ground changes nothing.
    let once = ok(payload(json!([{"kind": "timeout"}])));
    let twice = ok(payload(json!([{"kind": "timeout"}, {"kind": "timeout"}])));
    assert_eq!(once["verdict"], twice["verdict"]);
    assert_eq!(once["reason"], twice["reason"]);
}

/// Malformed facts, each its own named refusal, and no caller string echoed.
#[test]
fn c09_op_malformed_facts_are_named_and_no_caller_string_is_echoed() {
    assert_eq!(
        err(payload(json!([
            {"kind": "durable_checkpoint", "checkpoint": "cp-1", "stage": "almost_done"}
        ]))),
        "resume-decide/invalid-stage"
    );
    assert_eq!(
        err(payload(json!([
            {"kind": "durable_checkpoint", "checkpoint": "  ", "stage": "prepared"}
        ]))),
        "resume-decide/invalid-checkpoint"
    );
    assert_eq!(
        err(payload(json!([{"kind": "delivered"}]))),
        "resume-decide/invalid-request-id"
    );
    assert_eq!(
        err(payload(
            json!([{"kind": "verified_result", "durable": true}])
        )),
        "resume-decide/invalid-result-ref"
    );
    assert_eq!(
        err(json!({"attempt": "  ", "evidence": []})),
        "resume-decide/invalid-attempt"
    );
    assert_eq!(
        err(payload(json!({}))),
        "resume-decide/invalid-evidence-list"
    );
    assert_eq!(
        err(payload(json!(["timeout"]))),
        "resume-decide/invalid-evidence-row"
    );

    // Nothing the caller named comes back as itself.
    let answer = ok(json!({
        "attempt": "secret-attempt",
        "evidence": [
            {"kind": "received", "request_id": "secret-request"},
            {"kind": "verified_result", "result_ref": "secret-result", "durable": true, "attempt": "secret-attempt"}
        ]
    }));
    let rendered = answer.to_string();
    for leak in ["secret-attempt", "secret-request", "secret-result"] {
        assert!(
            !rendered.contains(leak),
            "{leak} reached the answer: {answer}"
        );
    }
    // The tag still identifies: the same reference tags the same, a different
    // one does not.
    let again = ok(json!({
        "attempt": "att-1",
        "evidence": [
            {"kind": "received", "request_id": "req-1"},
            {"kind": "verified_result", "result_ref": "secret-result", "durable": true, "attempt": "att-1"}
        ]
    }));
    assert_eq!(answer["result_tag"], again["result_tag"]);
}

/// A durable result settles the attempt the collector tied it to, and no
/// other. The tie is read from the ground; it is never parsed out of the
/// reference, and never assumed to be the attempt being reconciled.
#[test]
fn c09_op_a_durable_result_settles_only_the_attempt_it_was_tied_to() {
    let tied = ok(payload(json!([
        {"kind": "received", "request_id": "req-1"},
        {"kind": "verified_result", "result_ref": "res-1", "durable": true,
         "attempt": "att-1"}
    ])));
    assert_eq!(tied["verdict"], "already_complete", "{tied}");
    assert_ne!(tied["result_tag"], Value::Null);
    assert_no_execution(&tied);

    // Another attempt's result is not this attempt's settled history.
    let other = ok(payload(json!([
        {"kind": "received", "request_id": "req-1"},
        {"kind": "verified_result", "result_ref": "res-1", "durable": true,
         "attempt": "att-9"}
    ])));
    assert_eq!(other["verdict"], "evidence_insufficient", "{other}");
    assert_eq!(other["reason"], "untied_durable_result", "{other}");
    assert_no_execution(&other);
}

/// A collector that cannot say which attempt a result belongs to is allowed
/// to not know. An absent or blank `attempt` is untied — not a refusal, and
/// not quietly read as the attempt being reconciled.
#[test]
fn c09_op_a_ground_that_states_no_attempt_is_untied_and_not_refused() {
    for ground in [
        json!({"kind": "verified_result", "result_ref": "res-1", "durable": true}),
        json!({"kind": "verified_result", "result_ref": "res-1", "durable": true,
               "attempt": ""}),
    ] {
        let answer = ok(payload(json!([
            {"kind": "received", "request_id": "req-1"},
            ground
        ])));
        assert_eq!(answer["verdict"], "evidence_insufficient", "{answer}");
        assert_eq!(answer["reason"], "untied_durable_result", "{answer}");
        assert_no_execution(&answer);
    }
}

/// Two different references claiming one attempt's result is a conflict the
/// answer names, and the references are tagged: a reference may carry a
/// path, and a verdict reports no path.
#[test]
fn c09_op_two_results_claiming_one_attempt_are_a_named_conflict_with_tags() {
    let answer = ok(payload(json!([
        {"kind": "received", "request_id": "req-1"},
        {"kind": "verified_result", "result_ref": "/tmp/secret/res-1", "durable": true,
         "attempt": "att-1"},
        {"kind": "verified_result", "result_ref": "/tmp/secret/res-2", "durable": true,
         "attempt": "att-1"}
    ])));
    assert_eq!(
        answer["verdict"], "conflicting_result_identities",
        "{answer}"
    );
    let tags = answer["result_tags"].as_array().expect("tagged");
    assert_eq!(tags.len(), 2, "{answer}");
    let rendered = answer.to_string();
    for tag in tags {
        assert!(tag.is_string(), "{answer}");
        assert!(!tag.as_str().unwrap().contains("res-"), "{answer}");
    }
    assert!(
        !rendered.contains("/tmp/secret"),
        "a reference was echoed: {rendered}"
    );
    assert_no_execution(&answer);
}
