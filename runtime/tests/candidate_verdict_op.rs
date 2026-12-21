//! I07 — the JSON boundary of the candidate-verdict kernel. Every revision and
//! check id below is a dummy; nothing is published, signed or installed.

use aigentry_runtime::candidate_verdict_op::dispatch;
use aigentry_runtime::route;
use serde_json::{json, Value};

fn complete() -> Value {
    json!({
        "candidate": "1.2.3",
        "required": ["ci", "signature"],
        "rows": [
            {"check": "ci", "outcome": "passed", "ran_on": "1.2.3"},
            {"check": "signature", "outcome": "passed", "ran_on": "1.2.3"}
        ]
    })
}

fn ok(payload: Value) -> Value {
    dispatch("candidate-verdict", &payload).expect("answered")
}

fn err(payload: Value) -> &'static str {
    dispatch("candidate-verdict", &payload).expect_err("refused")
}

#[test]
fn i07_op_the_route_reaches_the_kernel_and_answers_its_own_names() {
    let answer = route("candidate-verdict", &complete()).expect("routed");
    assert_eq!(answer["section"], "I07");
    assert_eq!(answer["verdict"], "candidate");
    assert_eq!(answer["candidate"], true);
    // Nothing here says released, approved or complete.
    for forbidden in ["released", "approved", "complete"] {
        assert!(
            !answer.to_string().contains(forbidden),
            "{forbidden} reached the answer: {answer}"
        );
    }
}

#[test]
fn i07_op_an_op_it_does_not_own_runs_nothing() {
    assert_eq!(
        dispatch("audit", &complete()),
        Err("candidate-verdict/unsupported-op")
    );
    assert_eq!(
        dispatch("candidate-verdict", &json!([])),
        Err("candidate-verdict/payload-must-be-object")
    );
}

/// **The behavioural case.** A row that states no outcome, and a required
/// check with no row, must not read as fine. A boundary that defaulted a
/// missing outcome to "passed" — or that dropped a row it could not read —
/// would make a candidate out of a record nobody filled in, and the two gaps
/// would be the same gap.
#[test]
fn i07_op_a_missing_outcome_is_not_observed_never_a_pass() {
    let mut payload = complete();
    // "ci" is reported and says nothing; "signature" has no row at all.
    payload["rows"] = json!([{"check": "ci", "ran_on": "1.2.3"}]);
    let answer = ok(payload);
    assert_eq!(answer["verdict"], "undetermined");
    assert_eq!(answer["candidate"], false);
    let pending = answer["pending"].as_array().unwrap().clone();
    assert_eq!(pending.len(), 2);
    assert_eq!(pending[0]["check"], "ci");
    assert_eq!(pending[0]["reason"], "outcome_not_observed");
    assert_eq!(pending[0]["observed"], false);
    assert_eq!(pending[1]["check"], "signature");
    assert_eq!(pending[1]["reason"], "no_row_reported");
    // A reported silence and a missing row are different answers here too.
    assert_ne!(pending[0]["reason"], pending[1]["reason"]);

    // An absent revision is likewise not a pass on this one.
    let mut payload = complete();
    payload["rows"][0].as_object_mut().unwrap().remove("ran_on");
    let answer = ok(payload);
    assert_eq!(answer["verdict"], "undetermined");
    assert_eq!(answer["pending"][0]["reason"], "revision_not_observed");

    // And no rows at all is never a candidate.
    let mut payload = complete();
    payload.as_object_mut().unwrap().remove("rows");
    assert_eq!(ok(payload)["candidate"], false);
}

/// Nothing is coerced: an outcome is one of the stated words, a revision is a
/// string, and each malformed fact is its own named refusal.
#[test]
fn i07_op_malformed_facts_are_named_refusals_and_nothing_is_coerced() {
    for (bad, expected) in [
        (json!(1), "candidate-verdict/invalid-outcome"),
        (json!(true), "candidate-verdict/invalid-outcome"),
        (json!("pass"), "candidate-verdict/invalid-outcome"),
        (json!(["passed"]), "candidate-verdict/invalid-outcome"),
    ] {
        let mut payload = complete();
        payload["rows"][0]["outcome"] = bad.clone();
        assert_eq!(err(payload), expected, "{bad}");
    }

    let mut payload = complete();
    payload["rows"][0]["ran_on"] = json!(123);
    assert_eq!(err(payload), "candidate-verdict/invalid-ran-on");

    let mut payload = complete();
    payload["candidate"] = json!(123);
    assert_eq!(err(payload), "candidate-verdict/invalid-candidate");

    let mut payload = complete();
    payload["required"] = json!(["ci", 7]);
    assert_eq!(err(payload), "candidate-verdict/invalid-required");

    let mut payload = complete();
    payload["required"] = json!(["ci", "  "]);
    assert_eq!(err(payload), "candidate-verdict/invalid-required");

    let mut payload = complete();
    payload["rows"] = json!(["ci"]);
    assert_eq!(err(payload), "candidate-verdict/invalid-row");

    let mut payload = complete();
    payload["rows"][0].as_object_mut().unwrap().remove("check");
    assert_eq!(err(payload), "candidate-verdict/invalid-check");

    let mut payload = complete();
    payload["rows"] = json!("ci");
    assert_eq!(err(payload), "candidate-verdict/invalid-rows");
}

/// A blank candidate label reaches the kernel and is answered there, and the
/// label itself never appears in the answer.
#[test]
fn i07_op_a_blank_candidate_is_answered_and_never_echoed() {
    let mut payload = complete();
    payload["candidate"] = json!("");
    let answer = ok(payload);
    assert_eq!(answer["verdict"], "undetermined");
    assert_eq!(answer["pending"][0]["reason"], "candidate_not_named");

    // The candidate's own label is not echoed, and neither is a row's
    // revision or the id of a check nobody required.
    let mut payload = complete();
    payload["candidate"] = json!("secret-build-42");
    for row in payload["rows"].as_array_mut().unwrap() {
        row["ran_on"] = json!("secret-build-42");
    }
    payload["rows"]
        .as_array_mut()
        .unwrap()
        .push(json!({"check": "private-check", "outcome": "failed", "ran_on": "secret-build-42"}));
    let answer = ok(payload);
    assert_eq!(answer["verdict"], "candidate");
    let rendered = answer.to_string();
    assert!(!rendered.contains("secret-build-42"), "{rendered}");
    assert!(!rendered.contains("private-check"), "{rendered}");
}

/// A required check that failed is named, because the caller declared it.
#[test]
fn i07_op_a_required_failure_is_named_with_its_reason() {
    let mut payload = complete();
    payload["rows"][0]["outcome"] = json!("failed");
    let answer = ok(payload);
    assert_eq!(answer["verdict"], "not_candidate");
    assert_eq!(answer["candidate"], false);
    assert_eq!(answer["blocking"][0]["check"], "ci");
    assert_eq!(answer["blocking"][0]["reason"], "failed");
    assert_eq!(answer["blocking"][0]["observed"], true);
}
