//! F02 — the JSON boundary of the setup-flow kernel. Every label below is a
//! dummy; nothing is written, started or sent.

use aigentry_runtime::route;
use aigentry_runtime::setup_flow_op::dispatch;
use serde_json::{json, Value};

/// A local-only setup with the writer observed free.
fn local() -> Value {
    json!({
        "purposes": ["local_work"],
        "project": "proj-a",
        "allowed_tools": ["service-runner", "network-client"],
        "existing": {"writer": "free", "files": [], "service_running": "no"}
    })
}

/// Wave23Review: `consent_still_valid` was unreachable from the wire.
///
/// The answer publishes `plan_tag` — the digest of the plan fingerprint — and
/// never the fingerprint, which names the files the plan touches. The kernel
/// compared `agreed_plan` against that raw fingerprint
/// (`setup_flow.rs:789-792`), so the only value a caller can hold was never the
/// one that matched and the field was `false` for a plan agreed to a moment
/// earlier. The comparison is now on the tag, and the fingerprint still does not
/// cross the wire.
#[test]
fn f02_op_consent_is_checkable_from_what_the_caller_holds() {
    let first = ok(local());
    let tag = first["plan_tag"].as_str().expect("a plan tag").to_string();
    assert_eq!(first["consent_still_valid"], false, "nothing agreed yet");

    // The same request, re-asked with the tag the caller was given.
    let mut again = local();
    again["agreed_plan"] = json!(tag.clone());
    assert_eq!(
        ok(again)["consent_still_valid"],
        true,
        "the agreed plan is this plan"
    );

    // A different plan does not match that tag: the field still says "ask
    // again" when the plan moved, which is the whole point of it.
    let mut changed = local();
    changed["agreed_plan"] = json!(tag.clone());
    changed["existing"] = json!({
        "writer": "free",
        "files": ["config.json"],
        "service_running": "no"
    });
    let answer = ok(changed);
    assert_ne!(answer["plan_tag"], json!(tag));
    assert_eq!(answer["consent_still_valid"], false);

    // Nothing else is agreement: a tag that is not a string is refused by name,
    // and absent is "nothing agreed", never "agreed".
    for wrong in [json!(7), json!(true), json!([]), json!({})] {
        let mut odd = local();
        odd["agreed_plan"] = wrong;
        assert_eq!(err(odd), "setup-flow/invalid-agreed-plan");
    }
    let mut blank = local();
    blank["agreed_plan"] = json!("");
    assert_eq!(ok(blank)["consent_still_valid"], false);

    // And the fingerprint is still not published under any key.
    let answer = ok(local());
    let printed = serde_json::to_string(&answer).expect("json");
    assert!(
        !printed.contains("f02v1"),
        "the fingerprint itself must not cross the wire: {printed}"
    );
}

fn ok(payload: Value) -> Value {
    dispatch("setup-flow", &payload).expect("answered")
}

fn err(payload: Value) -> &'static str {
    dispatch("setup-flow", &payload).expect_err("refused")
}

fn step<'a>(answer: &'a Value, id: &str) -> &'a Value {
    answer["steps"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["step"] == id)
        .unwrap_or_else(|| panic!("no step {id} in {answer}"))
}

#[test]
fn f02_op_the_route_reaches_the_kernel_and_answers_its_own_names() {
    let answer = route("setup-flow", &local()).expect("routed");
    assert_eq!(answer["section"], "F02");
    assert_eq!(step(&answer, "precheck")["disposition"], "required");
    assert!(answer["plan_tag"].is_string());
    assert!(answer["running_steps"].is_array());
    assert!(answer["status"]["local_ready"].is_boolean());
}

#[test]
fn f02_op_an_op_it_does_not_own_runs_nothing() {
    assert_eq!(
        dispatch("audit", &local()),
        Err("setup-flow/unsupported-op")
    );
    assert_eq!(
        dispatch("setup-flow", &json!("setup")),
        Err("setup-flow/payload-must-be-object")
    );
}

/// **The behavioural case.** Silence must not read as a decision. An absent
/// answer for a deferrable step is `unanswered` — not a no and not a yes — and
/// an unobserved writer blocks rather than reading as free. A boundary that
/// defaulted the missing writer to "free", the obvious happy value, would plan
/// writes over a configuration somebody else holds.
#[test]
fn f02_op_silence_is_neither_a_yes_nor_a_no() {
    let mut payload = local();
    payload["purposes"] = json!(["local_work", "remote_access"]);
    let answer = ok(payload);
    // Nobody answered the remote step: it is unanswered, and listed as such.
    assert_eq!(step(&answer, "register-device")["placement"], "unanswered");
    assert!(answer["status"]["unanswered"]
        .as_array()
        .unwrap()
        .contains(&json!("register-device")));
    assert!(answer["status"]["declined"].as_array().unwrap().is_empty());
    assert!(answer["status"]["deferred"].as_array().unwrap().is_empty());
    assert_eq!(step(&answer, "register-device")["runs_now"], false);

    // An explicit no and an explicit later are different answers again.
    let mut payload = local();
    payload["purposes"] = json!(["local_work", "remote_access"]);
    payload["answers"] = json!({"register-device": "no"});
    let answer = ok(payload);
    assert_eq!(step(&answer, "register-device")["placement"], "declined");

    let mut payload = local();
    payload["purposes"] = json!(["local_work", "remote_access"]);
    payload["answers"] = json!({"register-device": "later"});
    let answer = ok(payload);
    assert_eq!(step(&answer, "register-device")["placement"], "deferred");

    // An unobserved writer blocks the configuration write; it is not "free".
    let mut payload = local();
    payload["existing"] = json!({});
    let answer = ok(payload);
    assert_eq!(step(&answer, "write-local-config")["placement"], "blocked");
    assert_eq!(
        step(&answer, "write-local-config")["reason"],
        "writer_not_observed"
    );
    assert_eq!(step(&answer, "write-local-config")["runs_now"], false);

    // Absent entirely: the same answer, not a free writer.
    let mut payload = local();
    payload.as_object_mut().unwrap().remove("existing");
    assert_eq!(
        step(&ok(payload), "write-local-config")["reason"],
        "writer_not_observed"
    );

    // A step whose fingerprint nobody compared is never skipped as unchanged.
    let mut payload = local();
    payload["stored"] = json!({"write-local-config": {"evidence": "completed"}});
    let answer = ok(payload);
    assert_ne!(
        step(&answer, "write-local-config")["placement"],
        "already_settled"
    );
}

/// Nothing is coerced, and every malformed fact is its own named refusal.
#[test]
fn f02_op_malformed_facts_are_named_refusals_and_nothing_is_coerced() {
    let mut payload = local();
    payload["purposes"] = json!("local_work");
    assert_eq!(err(payload), "setup-flow/invalid-purposes");

    let mut payload = local();
    payload["purposes"] = json!(["everything"]);
    assert_eq!(err(payload), "setup-flow/invalid-purpose");

    let mut payload = local();
    payload.as_object_mut().unwrap().remove("project");
    assert_eq!(err(payload), "setup-flow/invalid-project");

    let mut payload = local();
    payload["existing"]["writer"] = json!(true);
    assert_eq!(err(payload), "setup-flow/invalid-writer");

    let mut payload = local();
    payload["existing"]["writer"] = json!("mine");
    assert_eq!(err(payload), "setup-flow/invalid-writer");

    let mut payload = local();
    payload["existing"]["service_running"] = json!(false);
    assert_eq!(err(payload), "setup-flow/invalid-answer");

    let mut payload = local();
    payload["answers"] = json!({"register-device": true});
    assert_eq!(err(payload), "setup-flow/invalid-answer");

    let mut payload = local();
    payload["current"] = json!({"precheck": 7});
    assert_eq!(err(payload), "setup-flow/invalid-fingerprint");

    let mut payload = local();
    payload["stored"] = json!({"precheck": {"evidence": "done"}});
    assert_eq!(err(payload), "setup-flow/invalid-evidence");

    let mut payload = local();
    payload["stored"] = json!({"precheck": {"evidence": {"failed": "gave_up"}}});
    assert_eq!(err(payload), "setup-flow/invalid-cause");

    let mut payload = local();
    payload["stored"] = json!({"precheck": "completed"});
    assert_eq!(err(payload), "setup-flow/invalid-stored");

    let mut payload = local();
    payload["agreed_plan"] = json!(7);
    assert_eq!(err(payload), "setup-flow/invalid-agreed-plan");

    let mut payload = local();
    payload["allowed_tools"] = json!([7]);
    assert_eq!(err(payload), "setup-flow/invalid-allowed-tools");

    // A tool the user did not allow blocks the step that needs it — the
    // boundary passes the allowed set through, it does not widen it.
    let mut payload = local();
    payload["allowed_tools"] = json!([]);
    let answer = ok(payload);
    assert_eq!(step(&answer, "start-local-service")["placement"], "blocked");
    assert_eq!(
        step(&answer, "start-local-service")["reason"],
        "tool_not_allowed"
    );
}

/// A failed stored step resumes with its cause, and the cause is named.
#[test]
fn f02_op_a_failed_step_resumes_with_its_cause() {
    let mut payload = local();
    payload["stored"] = json!({
        "write-local-config": {"fingerprint": "f1", "evidence": {"failed": "service_did_not_start"}}
    });
    payload["current"] = json!({"write-local-config": "f1"});
    let answer = ok(payload);
    assert_eq!(step(&answer, "write-local-config")["placement"], "resume");
    assert_eq!(
        step(&answer, "write-local-config")["cause"],
        "service_did_not_start"
    );
    assert_eq!(answer["resumption"]["cause"], "service_did_not_start");
}

/// The project label is not echoed, and neither is the raw plan fingerprint —
/// only an opaque tag that still tells plans apart.
#[test]
fn f02_op_no_project_label_or_raw_fingerprint_is_echoed() {
    let mut payload = local();
    payload["project"] = json!("proj-private-5");
    payload["current"] = json!({"precheck": "fingerprint-private-8"});
    let answer = ok(payload);
    let rendered = answer.to_string();
    for secret in ["proj-private-5", "fingerprint-private-8"] {
        assert!(!rendered.contains(secret), "{secret} reached {rendered}");
    }

    // The tag still identifies the plan.
    let same = ok(local())["plan_tag"].clone();
    let again = ok(local())["plan_tag"].clone();
    assert_eq!(same, again);
    let mut other = local();
    other["purposes"] = json!(["local_work", "remote_access"]);
    other["answers"] = json!({"register-device": "yes"});
    assert_ne!(same, ok(other)["plan_tag"]);
}
