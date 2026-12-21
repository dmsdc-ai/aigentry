//! F04 — the JSON boundary of the install-step kernel. Every id below is a
//! dummy; nothing is installed, started or stopped here.

use aigentry_runtime::install_steps_op::dispatch;
use aigentry_runtime::route;
use serde_json::{json, Value};

/// A run whose one required step ran, exited 0 and left its artefact.
fn done() -> Value {
    json!({
        "installed": {"version": "1.2.0"},
        "concurrent": "none_in_progress",
        "steps": [{
            "id": "copy-runtime",
            "necessity": "required",
            "fingerprint": "changed",
            "prior": "never_completed",
            "child": {"exited": 0},
            "artefact": "present",
            // f4op2 fixture: the field is required now, and this step does not
            // go near a running service. No assertion changed.
            "touches_service": false
        }]
    })
}

/// Wave23Review: an omitted `touches_service` read as `No`
/// (`install_steps_op.rs:237`), so a step that would stop another owner's
/// service never awaited agreement — the one answer the field exists to
/// prevent, reached by not writing it.
///
/// Nothing here is a safe guess: `true` would stall every ordinary step on a
/// consent it does not need, `false` is the harm. The installer observed it, so
/// the installer states it.
#[test]
fn f04_op_an_unstated_service_touch_is_not_no() {
    for absent in [None, Some(json!(null))] {
        let mut unstated = done();
        let row = unstated["steps"][0].as_object_mut().unwrap();
        match absent {
            None => {
                row.remove("touches_service");
            }
            Some(null) => {
                row.insert("touches_service".to_string(), null);
            }
        }
        assert_eq!(err(unstated), "install-steps/invalid-touches-service");
    }

    // Nothing is coerced into it either.
    for wrong in [json!("false"), json!("no"), json!(0), json!([])] {
        let mut odd = done();
        odd["steps"][0]["touches_service"] = wrong;
        assert_eq!(err(odd), "install-steps/invalid-touches-service");
    }

    // Stated `true` with the same otherwise-clean step awaits agreement; the
    // identical run with a stated `false` is confirmed. That difference is what
    // was being decided by silence.
    let mut touching = done();
    touching["steps"][0]["touches_service"] = json!(true);
    touching["steps"][0]["service"] =
        json!({"name": "aterm", "owner": "other", "healthy": "healthy"});
    let answer = ok(touching);
    assert_eq!(answer["steps"][0]["outcome"], "agreement_needed");
    assert_eq!(answer["succeeded"], false);
    assert_eq!(ok(done())["steps"][0]["outcome"], "confirmed");
}

/// Wave33 item 6: the two fields the field table found unpinned — a child's
/// `signalled` and the installed record's `version`.
#[test]
fn f04_op_the_signal_and_the_installed_version_are_pinned() {
    // A signalled child is observed, and its signal is a label.
    let mut signalled = done();
    signalled["steps"][0]["child"] = json!({"signalled": "SIGKILL"});
    let answer = ok(signalled);
    assert_ne!(answer["steps"][0]["outcome"], "confirmed");
    // A signal that is not a label is refused, not read as "no signal".
    for wrong in [json!(9), json!(true), json!([]), json!({})] {
        let mut odd = done();
        odd["steps"][0]["child"] = json!({"signalled": wrong});
        assert_eq!(err(odd), "install-steps/invalid-child");
    }
    // And an empty child object states nothing about the child at all.
    let mut empty = done();
    empty["steps"][0]["child"] = json!({});
    assert_eq!(err(empty), "install-steps/invalid-child");

    // `installed.version` is required inside a stated record: absent, null or
    // a non-string is `invalid_installed`, never version zero.
    for wrong in [json!({}), json!({"version": null}), json!({"version": 1.2})] {
        let mut odd = done();
        odd["installed"] = wrong;
        assert_eq!(err(odd), "install-steps/invalid-installed");
    }
    // An absent `installed` is "nobody looked" — accepted as not-observed,
    // since it describes an earlier installation rather than this run. It is
    // still not a version: the object form above is the only way to state one.
    let mut absent = done();
    absent.as_object_mut().unwrap().remove("installed");
    assert_eq!(ok(absent)["section"], "F04");
    let mut stated_none = done();
    stated_none["installed"] = json!("none");
    assert_eq!(ok(stated_none)["section"], "F04");
    let mut odd = done();
    odd["installed"] = json!("maybe");
    assert_eq!(err(odd), "install-steps/invalid-installed");
}

fn ok(payload: Value) -> Value {
    dispatch("install-steps", &payload).expect("answered")
}

fn err(payload: Value) -> &'static str {
    dispatch("install-steps", &payload).expect_err("refused")
}

#[test]
fn f04_op_the_route_reaches_the_kernel_and_answers_its_own_names() {
    let answer = route("install-steps", &done()).expect("routed");
    assert_eq!(answer["section"], "F04");
    assert_eq!(answer["steps"][0]["step"], "copy-runtime");
    assert_eq!(answer["steps"][0]["outcome"], "confirmed");
    assert_eq!(answer["steps"][0]["settled_well"], true);
    assert_eq!(answer["exit"], "ok");
    assert_eq!(answer["exit_code"], 0);
    assert_eq!(answer["succeeded"], true);
}

#[test]
fn f04_op_an_op_it_does_not_own_runs_nothing() {
    assert_eq!(
        dispatch("audit", &done()),
        Err("install-steps/unsupported-op")
    );
    assert_eq!(
        dispatch("install-steps", &json!("install")),
        Err("install-steps/payload-must-be-object")
    );
}

/// **The behavioural case.** Silence about the child, the artefact, the
/// concurrency check or the user's agreement must not read as fine. A boundary
/// that defaulted the missing child to "exited 0", or the missing concurrency
/// check to "none in progress", would report a successful install nobody
/// observed — and would let a second install of the same version through.
#[test]
fn f04_op_silence_is_never_the_reassuring_value() {
    // The child's result was not collected.
    let mut payload = done();
    payload["steps"][0].as_object_mut().unwrap().remove("child");
    let answer = ok(payload);
    assert_ne!(answer["exit"], "ok");
    assert_eq!(answer["succeeded"], false);
    assert_eq!(answer["steps"][0]["settled_well"], false);
    assert_eq!(answer["success_line"], false);

    // Nobody checked the artefact.
    let mut payload = done();
    payload["steps"][0]
        .as_object_mut()
        .unwrap()
        .remove("artefact");
    let answer = ok(payload);
    assert_eq!(answer["steps"][0]["outcome"], "pending");
    assert_eq!(answer["steps"][0]["reason"], "artefact_not_observed");
    assert_eq!(
        answer["steps"][0]["recovery"]["action"],
        "check_the_artefact"
    );
    assert_eq!(answer["succeeded"], false);

    // Nobody ruled out a second install: the whole run is refused, not run.
    let mut payload = done();
    payload.as_object_mut().unwrap().remove("concurrent");
    let answer = ok(payload);
    assert_eq!(answer["exit"], "refused");
    assert_eq!(answer["refusal"], "concurrency_not_observed");
    assert_eq!(answer["exit_code"], 4);

    // Silence is not agreement for a step that touches a running service.
    let mut payload = done();
    payload["steps"][0]["touches_service"] = json!(true);
    payload["steps"][0]["service"] =
        json!({"name": "aterm", "owner": "other", "healthy": "healthy"});
    let answer = ok(payload);
    assert_eq!(answer["steps"][0]["outcome"], "agreement_needed");
    assert_eq!(
        answer["steps"][0]["recovery"]["action"],
        "ask_about_the_existing_service"
    );
    assert_eq!(answer["succeeded"], false);

    // And whose service it is, left unstated, is not permission to touch it.
    let mut payload = done();
    payload["steps"][0]["touches_service"] = json!(true);
    payload["steps"][0]["service"] = json!({"name": "aterm", "healthy": "healthy"});
    payload["steps"][0]["agreement"] = json!("granted");
    let answer = ok(payload);
    assert_eq!(answer["steps"][0]["reason"], "service_owner_not_observed");
}

/// Nothing is coerced, and every malformed fact is its own named refusal.
#[test]
fn f04_op_malformed_facts_are_named_refusals_and_nothing_is_coerced() {
    let mut payload = done();
    payload["steps"][0]["child"] = json!(0);
    assert_eq!(err(payload), "install-steps/invalid-child");

    let mut payload = done();
    payload["steps"][0]["child"] = json!({"exited": "0"});
    assert_eq!(err(payload), "install-steps/invalid-child");

    let mut payload = done();
    payload["steps"][0]["child"] = json!("exited");
    assert_eq!(err(payload), "install-steps/invalid-child");

    let mut payload = done();
    payload["steps"][0]["artefact"] = json!(true);
    assert_eq!(err(payload), "install-steps/invalid-artefact");

    let mut payload = done();
    payload["steps"][0]["necessity"] = json!("needed");
    assert_eq!(err(payload), "install-steps/invalid-necessity");

    let mut payload = done();
    payload["steps"][0]
        .as_object_mut()
        .unwrap()
        .remove("necessity");
    assert_eq!(err(payload), "install-steps/invalid-necessity");

    let mut payload = done();
    payload["steps"][0]["fingerprint"] = json!("same");
    assert_eq!(err(payload), "install-steps/invalid-fingerprint");

    let mut payload = done();
    payload["steps"][0]["prior"] = json!(1);
    assert_eq!(err(payload), "install-steps/invalid-prior");

    let mut payload = done();
    payload["steps"][0]["agreement"] = json!(true);
    assert_eq!(err(payload), "install-steps/invalid-agreement");

    let mut payload = done();
    payload["steps"][0]["touches_service"] = json!("yes");
    assert_eq!(err(payload), "install-steps/invalid-touches-service");

    let mut payload = done();
    payload["steps"][0]["service"] = json!({"name": "aterm", "owner": "mine"});
    assert_eq!(err(payload), "install-steps/invalid-service-owner");

    let mut payload = done();
    payload["installed"] = json!("1.2.0");
    assert_eq!(err(payload), "install-steps/invalid-installed");

    let mut payload = done();
    payload["concurrent"] = json!(false);
    assert_eq!(err(payload), "install-steps/invalid-concurrent");

    assert_eq!(
        err(json!({"steps": "copy-runtime"})),
        "install-steps/invalid-steps"
    );
    assert_eq!(
        err(json!({"steps": ["copy-runtime"]})),
        "install-steps/invalid-step-row"
    );
}

/// A failing child is reported as a failure with its recovery, and a missing
/// tool names the tool the kernel was given.
#[test]
fn f04_op_a_failure_is_reported_with_its_recovery() {
    let mut payload = done();
    payload["steps"][0]["child"] = json!({"exited": 3});
    let answer = ok(payload);
    assert_eq!(answer["steps"][0]["outcome"], "failed");
    assert_eq!(answer["steps"][0]["reason"], "child_exited_non_zero");
    assert_eq!(answer["steps"][0]["recovery"]["action"], "rerun_step");
    assert_eq!(answer["exit"], "failed");
    assert_eq!(answer["exit_code"], 1);

    let mut payload = done();
    payload["steps"][0]["child"] = json!({"not_started_missing_tool": "tar"});
    let answer = ok(payload);
    assert_eq!(answer["steps"][0]["reason"], "tool_missing");
    assert_eq!(answer["steps"][0]["recovery"]["missing_tool"], "tar");
    assert_eq!(
        answer["steps"][0]["recovery"]["action"],
        "install_missing_tool_then_rerun_step"
    );

    let mut payload = done();
    payload["steps"][0]["child"] = json!("timed_out");
    let answer = ok(payload);
    assert_eq!(answer["steps"][0]["reason"], "timed_out");
    assert_eq!(
        answer["steps"][0]["recovery"]["action"],
        "rerun_step_with_more_time"
    );
}

/// An id that is not a label is refused by the kernel and never echoed.
#[test]
fn f04_op_a_non_label_id_is_refused_without_being_echoed() {
    let mut payload = done();
    payload["steps"][0]["id"] = json!("../../etc/passwd");
    let answer = ok(payload);
    assert_eq!(answer["steps"][0]["outcome"], "refused");
    assert_eq!(answer["steps"][0]["field"], "step_id");
    let rendered = answer.to_string();
    assert!(!rendered.contains("passwd"), "{rendered}");
}
