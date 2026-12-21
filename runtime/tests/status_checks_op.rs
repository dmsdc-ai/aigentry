//! A07 — the JSON boundary of the status-check kernel. Every id below is a
//! dummy; nothing is invoked, downloaded or reclaimed here.

use aigentry_runtime::route;
use aigentry_runtime::status_checks_op::dispatch;
use serde_json::{json, Value};

fn payload() -> Value {
    json!({
        "budget_ms": 5000,
        "checks": [
            // a7op2 fixture: the flag is required now, and this check is the
            // locally-installed one. No assertion changed.
            {"id": "terminal", "requirement": "required", "target": "installed_artifact",
             "needs_external_download": false}
        ],
        "observations": [
            {"id": "terminal", "outcome": "present", "elapsed_ms": 10, "outbound": "none"}
        ]
    })
}

fn ok(payload: Value) -> Value {
    dispatch("status-checks", &payload).expect("answered")
}

fn err(payload: Value) -> &'static str {
    dispatch("status-checks", &payload).expect_err("refused")
}

/// Wave23Review: an omitted `needs_external_download` defaulted to `false`
/// (`status_checks_op.rs:101`), so a checker that must fetch something reported
/// `locally_installed` — the reassuring answer, from a fact nobody stated.
///
/// There is no safe default for this one: `true` invents an outbound
/// requirement and `false` hides one, so the caller states it or the row is
/// refused by name.
#[test]
fn a07_op_an_unstated_download_need_is_not_no() {
    for absent in [None, Some(json!(null))] {
        let mut unstated = payload();
        let row = unstated["checks"][0].as_object_mut().unwrap();
        match absent {
            None => {
                row.remove("needs_external_download");
            }
            Some(null) => {
                row.insert("needs_external_download".to_string(), null);
            }
        }
        assert_eq!(
            err(unstated),
            "status-checks/invalid-needs-external-download"
        );
    }

    // Nothing is coerced into it either.
    for wrong in [json!("false"), json!(0), json!([]), json!({})] {
        let mut odd = payload();
        odd["checks"][0]["needs_external_download"] = wrong;
        assert_eq!(err(odd), "status-checks/invalid-needs-external-download");
    }

    // Stated `true` with the very same observation is not `locally_installed`:
    // the flag is what tells the two apart, which is why it may not be guessed.
    let mut stated = payload();
    stated["checks"][0]["needs_external_download"] = json!(true);
    let answer = ok(stated);
    assert_ne!(answer["rows"][0]["reason"], "locally_installed");

    // And stated `false` still reads as it did.
    assert_eq!(ok(payload())["rows"][0]["reason"], "locally_installed");
}

/// Wave33 item 6: the two fields the field table found unpinned —
/// `cancelled_at_ms` and an observation's `owned_child`. One row each for
/// absent, null and a wrong type.
#[test]
fn a07_op_the_cancellation_and_the_owned_child_are_pinned() {
    // `cancelled_at_ms` absent or null is "not cancelled", and the answer is
    // the ordinary one — silence does not cancel a run.
    assert_eq!(ok(payload())["overall"], "ok");
    let mut null = payload();
    null["cancelled_at_ms"] = json!(null);
    assert_eq!(ok(null)["overall"], "ok");
    // Anything that is not a count refuses by its own name, including a
    // negative number and a numeric string.
    for wrong in [json!("500"), json!(-1), json!(1.5), json!(true), json!([])] {
        let mut odd = payload();
        odd["cancelled_at_ms"] = wrong;
        assert_eq!(err(odd), "status-checks/invalid-cancellation");
    }

    // `owned_child` absent is "nothing said about a child", not "no child".
    assert_eq!(ok(payload())["rows"][0]["status"], "complete");
    let mut null = payload();
    null["observations"][0]["owned_child"] = json!(null);
    assert_eq!(ok(null)["rows"][0]["status"], "complete");
    // A string is a child's label, so the wrong types are the non-strings.
    for wrong in [json!(7), json!(true), json!([]), json!({})] {
        let mut odd = payload();
        odd["observations"][0]["owned_child"] = wrong;
        assert_eq!(err(odd), "status-checks/invalid-owned-child");
    }
}

#[test]
fn a07_op_the_route_reaches_the_kernel_and_answers_its_own_names() {
    let answer = route("status-checks", &payload()).expect("routed");
    assert_eq!(answer["section"], "A07");
    assert_eq!(answer["overall"], "ok");
    assert_eq!(answer["rows"][0]["id"], "terminal");
    assert_eq!(answer["rows"][0]["status"], "complete");
    assert_eq!(answer["rows"][0]["reason"], "locally_installed");
    assert_eq!(answer["rows"][0]["next"], "none");
    assert_eq!(answer["external_requests"]["confirmed_none"], true);
}

#[test]
fn a07_op_an_op_it_does_not_own_runs_nothing() {
    assert_eq!(
        dispatch("audit", &payload()),
        Err("status-checks/unsupported-op")
    );
    assert_eq!(
        dispatch("status-checks", &json!("doctor")),
        Err("status-checks/payload-must-be-object")
    );
}

/// **The behavioural case.** An invoked check whose outbound requests nobody
/// watched must not read as "nothing left this host". A boundary that defaulted
/// the missing report to zero — the obvious integer default — would let the run
/// claim an offline guarantee the harness never made.
#[test]
fn a07_op_an_unwatched_outbound_report_is_not_a_zero() {
    let mut p = payload();
    p["observations"][0]
        .as_object_mut()
        .unwrap()
        .remove("outbound");
    let answer = ok(p);
    assert_eq!(answer["external_requests"]["reported"], 0);
    assert_eq!(answer["external_requests"]["partly_unknown"], true);
    assert_eq!(
        answer["external_requests"]["confirmed_none"], false,
        "a zero with part of it unknown is not a confirmed none"
    );
    assert_eq!(answer["rows"][0]["reason"], "outbound_unconfirmed");

    // Watched and none is a different answer, and only it is confirmed.
    let answer = ok(payload());
    assert_eq!(answer["external_requests"]["confirmed_none"], true);

    // And a check with no observation at all is not a pass: the kernel answers
    // `unconfirmed` for a required check that never came back.
    let mut p = payload();
    p.as_object_mut().unwrap().remove("observations");
    let answer = ok(p);
    assert_eq!(answer["rows"][0]["reason"], "unconfirmed");
    assert_eq!(answer["rows"][0]["status"], "timed_out");
    assert_eq!(answer["overall"], "unconfirmed");
}

/// Nothing is coerced, and every malformed fact is its own named refusal.
#[test]
fn a07_op_malformed_facts_are_named_refusals_and_nothing_is_coerced() {
    let mut p = payload();
    p["observations"][0]["outcome"] = json!("ok");
    assert_eq!(err(p), "status-checks/invalid-outcome");

    let mut p = payload();
    p["observations"][0]["outcome"] = json!(true);
    assert_eq!(err(p), "status-checks/invalid-outcome");

    let mut p = payload();
    p["observations"][0]["elapsed_ms"] = json!("10");
    assert_eq!(err(p), "status-checks/invalid-elapsed");

    let mut p = payload();
    p["observations"][0]["outbound"] = json!("zero");
    assert_eq!(err(p), "status-checks/invalid-outbound");

    let mut p = payload();
    p["observations"][0]["outbound"] = json!(-1);
    assert_eq!(err(p), "status-checks/invalid-outbound");

    let mut p = payload();
    p["checks"][0]["requirement"] = json!("nice_to_have");
    assert_eq!(err(p), "status-checks/invalid-requirement");

    let mut p = payload();
    p["checks"][0]["target"] = json!("read_anything");
    assert_eq!(err(p), "status-checks/invalid-target");

    let mut p = payload();
    p["checks"][0]["needs_external_download"] = json!("yes");
    assert_eq!(err(p), "status-checks/invalid-needs-external-download");

    // The budget has no default: a made-up one decides time-outs.
    let mut p = payload();
    p.as_object_mut().unwrap().remove("budget_ms");
    assert_eq!(err(p), "status-checks/invalid-budget");

    let mut p = payload();
    p["budget_ms"] = json!("5s");
    assert_eq!(err(p), "status-checks/invalid-budget");

    assert_eq!(
        err(json!({"budget_ms": 1, "checks": "terminal"})),
        "status-checks/invalid-checks"
    );
    assert_eq!(
        err(json!({"budget_ms": 1, "checks": ["terminal"]})),
        "status-checks/invalid-check-row"
    );
}

/// A declaration for something a status check may not do is refused by name,
/// never dropped — dropping it would turn a refusal into a pass.
#[test]
fn a07_op_a_forbidden_target_is_refused_by_name() {
    let mut p = payload();
    p["checks"][0]["target"] = json!("registry_request");
    let answer = ok(p);
    // The row is settled against the declaration itself; nothing was invoked,
    // so the run establishes nothing and is `unconfirmed` overall.
    assert_eq!(answer["overall"], "unconfirmed");
    assert_eq!(answer["rows"][0]["reason"], "outside_permitted_vocabulary");
    assert_eq!(answer["rows"][0]["forbidden"], "registry_request");
    assert_eq!(answer["rows"][0]["next"], "withdraw_declaration");
    assert_eq!(answer["rows"][0]["invoked"], false);
}

/// A rejected id is never echoed — not in the row, not in `unfinished`, not in
/// `reclaim`.
#[test]
fn a07_op_a_rejected_id_is_never_echoed() {
    let mut p = payload();
    p["checks"][0]["id"] = json!("../../etc/passwd");
    p["observations"][0]["id"] = json!("../../etc/passwd");
    let answer = ok(p);
    assert_eq!(answer["rows"][0]["reason"], "id_not_a_label");
    // The kernel substitutes its own fixed placeholder, and the boundary
    // renders that rather than anything the caller sent.
    assert_eq!(answer["rows"][0]["id"], "unnamed");
    assert_eq!(answer["overall"], "refused");
    let rendered = answer.to_string();
    assert!(!rendered.contains("passwd"), "{rendered}");
    assert!(!rendered.contains("etc"), "{rendered}");
}
