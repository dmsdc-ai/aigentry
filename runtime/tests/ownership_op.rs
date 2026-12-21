//! C04 / H06 — the JSON boundary of the ownership scheduler, in the dispatch
//! convention. Every identifier is a dummy label; nothing here touches a
//! filesystem, and no path or service name is expected in any answer.

use aigentry_runtime::ownership_op::dispatch;
use aigentry_runtime::route;
use serde_json::{json, Value};

fn capabilities() -> Value {
    json!([
        {"actor": "act-w", "role": "builder", "may_write": true, "may_review": false},
        {"actor": "act-r", "role": "reviewer", "may_write": false, "may_review": true},
        {"actor": "act-w2", "role": "builder", "may_write": true, "may_review": false}
    ])
}

fn row(task: &str, writer: &str, writes: Value) -> Value {
    json!({
        "task_id": task,
        "attempt": {"owner": writer, "seq": 1},
        "writer": writer,
        "reviewer": "act-r",
        "model": "model-a",
        "writes": writes,
        "isolation": {"kind": "proven", "evidence": "sandbox-1"}
    })
}

/// Two independent tasks, both schedulable.
fn sound() -> Value {
    json!({
        "capacities": {"model-a": 2},
        "capabilities": capabilities(),
        "ready": [
            row("t-1", "act-w", json!(["/work/a/one.txt"])),
            row("t-2", "act-w2", json!(["/work/b/two.txt"]))
        ]
    })
}

/// Wave33 item 6: the five fields the field table found unpinned — a ready
/// row's `task_id`, `writer`, `model`, its attempt's `owner`, and the isolation
/// record's `evidence`. Absent, null and a wrong type for each.
#[test]
fn c04_op_the_ready_rows_own_fields_are_pinned() {
    let cases = [
        ("task_id", "schedule-decide/invalid-task-id"),
        ("writer", "schedule-decide/invalid-actor"),
        ("model", "schedule-decide/invalid-model"),
    ];
    for (field, refusal) in cases {
        let mut absent = sound();
        absent["ready"][0].as_object_mut().unwrap().remove(field);
        assert_eq!(err(absent), refusal, "{field} absent");
        let mut null = sound();
        null["ready"][0][field] = json!(null);
        assert_eq!(err(null), refusal, "{field} null");
        for wrong in [json!(7), json!(true), json!([]), json!({}), json!("")] {
            let mut odd = sound();
            odd["ready"][0][field] = wrong;
            assert_eq!(err(odd), refusal, "{field} wrong type");
        }
    }

    // The attempt's `owner`: absent, null or a non-label is the ready row's own
    // refusal — an attempt nobody owns is not scheduled under a blank name.
    let mut absent = sound();
    absent["ready"][0]["attempt"]
        .as_object_mut()
        .unwrap()
        .remove("owner");
    assert_eq!(err(absent), "schedule-decide/invalid-actor");
    let mut null = sound();
    null["ready"][0]["attempt"]["owner"] = json!(null);
    assert_eq!(err(null), "schedule-decide/invalid-actor");
    for wrong in [json!(7), json!(true), json!([])] {
        let mut odd = sound();
        odd["ready"][0]["attempt"]["owner"] = wrong;
        assert_eq!(err(odd), "schedule-decide/invalid-actor");
    }

    // `evidence` inside a `proven` isolation record: absent or null is not a
    // proof, so it is refused rather than read as proven-without-evidence.
    let mut absent = sound();
    absent["ready"][0]["isolation"]
        .as_object_mut()
        .unwrap()
        .remove("evidence");
    assert_eq!(err(absent), "schedule-decide/invalid-isolation");
    let mut null = sound();
    null["ready"][0]["isolation"]["evidence"] = json!(null);
    assert_eq!(err(null), "schedule-decide/invalid-isolation");
    for wrong in [json!(7), json!(true), json!([]), json!("")] {
        let mut odd = sound();
        odd["ready"][0]["isolation"]["evidence"] = wrong;
        assert_eq!(err(odd), "schedule-decide/invalid-isolation");
    }
}

fn ok(payload: Value) -> Value {
    dispatch("schedule-decide", &payload).expect("answered")
}

fn err(payload: Value) -> &'static str {
    dispatch("schedule-decide", &payload).expect_err("refused")
}

#[test]
fn c04_op_the_route_reaches_the_kernel_and_answers_its_own_names() {
    let answer = route("schedule-decide", &sound()).expect("routed");
    assert_eq!(answer["section"], "C04");
    assert_eq!(answer["granted"].as_array().expect("granted").len(), 2);
    assert_eq!(answer["deferred"].as_array().expect("deferred").len(), 0);
    assert_eq!(answer["granted"][0]["task"], 0);
    assert_eq!(answer["granted"][1]["task"], 1);
    assert_eq!(answer["granted"][0]["scope"][0]["kind"], "write");
}

#[test]
fn c04_op_an_op_it_does_not_own_runs_nothing() {
    assert_eq!(
        dispatch("audit", &sound()),
        Err("schedule-decide/unsupported-op")
    );
    assert_eq!(
        dispatch("schedule-decide", &json!("not an object")),
        Err("schedule-decide/payload-must-be-object")
    );
}

/// **The requirement, as the dispatch states it.** Two writers on one file are
/// never both scheduled — including through a declared alias and through
/// directory nesting, which are the same resource.
#[test]
fn c04_op_two_writers_on_one_file_are_never_both_scheduled() {
    let mut payload = sound();
    payload["ready"] = json!([
        row("t-1", "act-w", json!(["/work/a/one.txt"])),
        row("t-2", "act-w2", json!(["/work/a/one.txt"]))
    ]);
    let answer = ok(payload);
    assert_eq!(answer["granted"].as_array().unwrap().len(), 1);
    assert_eq!(answer["granted"][0]["task"], 0);
    assert_eq!(answer["deferred"][0]["task"], 1);
    assert_eq!(answer["deferred"][0]["reason"], "resource_held");
    assert_eq!(answer["deferred"][0]["holder"], 0);
    assert_eq!(answer["deferred"][0]["key"]["kind"], "write");

    // The same file reached through a caller-declared alias.
    let mut payload = sound();
    payload["aliases"] = json!([{"alias": "/link", "canon": "/work/a"}]);
    payload["ready"] = json!([
        row("t-1", "act-w", json!(["/work/a/one.txt"])),
        row("t-2", "act-w2", json!(["/link/one.txt"]))
    ]);
    let answer = ok(payload);
    assert_eq!(answer["granted"].as_array().unwrap().len(), 1);
    assert_eq!(answer["deferred"][0]["reason"], "resource_held");

    // A directory and a file inside it are one resource, not two.
    let mut payload = sound();
    payload["ready"] = json!([
        row("t-1", "act-w", json!(["/work/a"])),
        row("t-2", "act-w2", json!(["/work/a/one.txt"]))
    ]);
    assert_eq!(ok(payload)["deferred"][0]["reason"], "resource_held");

    // And one shared service is one resource too.
    let mut first = row("t-1", "act-w", json!([]));
    first["services"] = json!(["store-a"]);
    let mut second = row("t-2", "act-w2", json!([]));
    second["services"] = json!(["store-a"]);
    let mut payload = sound();
    payload["ready"] = json!([first, second]);
    let answer = ok(payload);
    assert_eq!(answer["deferred"][0]["reason"], "resource_held");
    assert_eq!(answer["deferred"][0]["key"]["kind"], "service");
}

/// **Behavioural case 1.** A missing capacity is not a free model. A boundary
/// with any built-in parallelism number would schedule both rows here; the
/// answer is the kernel's `unsupported_model` for each, and a stated zero is a
/// measured zero rather than "no limit".
#[test]
fn c04_op_a_missing_capacity_is_never_a_free_model() {
    let mut payload = sound();
    payload.as_object_mut().unwrap().remove("capacities");
    let answer = ok(payload);
    assert_eq!(answer["granted"].as_array().unwrap().len(), 0);
    for i in 0..2 {
        assert_eq!(answer["deferred"][i]["reason"], "unsupported_model");
    }

    // A table that names another model says nothing about this one.
    let mut payload = sound();
    payload["capacities"] = json!({"model-b": 4});
    assert_eq!(ok(payload)["deferred"][0]["reason"], "unsupported_model");

    // Stated zero: measured, and respected.
    let mut payload = sound();
    payload["capacities"] = json!({"model-a": 0});
    let answer = ok(payload);
    assert_eq!(answer["granted"].as_array().unwrap().len(), 0);
    assert_eq!(answer["deferred"][0]["reason"], "over_capacity");
    assert_eq!(answer["deferred"][0]["limit"], 0);

    // Stated one: the second row waits on capacity, not on a resource.
    let mut payload = sound();
    payload["capacities"] = json!({"model-a": 1});
    let answer = ok(payload);
    assert_eq!(answer["granted"].as_array().unwrap().len(), 1);
    assert_eq!(answer["deferred"][0]["reason"], "over_capacity");
    assert_eq!(answer["deferred"][0]["limit"], 1);
}

/// **Behavioural case 2.** A missing capability is not a capable writer. The
/// kernel reads silence about an actor as "keeps holding" — a rule about live
/// reservations — so a boundary that simply passed an undescribed writer
/// through would schedule it as if the controller had permitted it. It is
/// refused by name instead, and a described-but-not-permitted writer defers.
#[test]
fn c04_op_a_missing_capability_is_never_a_capable_writer() {
    let mut payload = sound();
    payload["ready"] = json!([row("t-1", "act-unknown", json!(["/work/a/one.txt"]))]);
    assert_eq!(err(payload), "schedule-decide/capability-not-stated");

    // The reviewer counts too: an undescribed independent reviewer is not an
    // independent reviewer.
    let mut payload = sound();
    payload["ready"][0]["reviewer"] = json!("act-nobody");
    assert_eq!(err(payload), "schedule-decide/capability-not-stated");

    // Described, and described as unable to write: that is a deferral with the
    // role named — a label, never authority.
    let mut payload = sound();
    payload["capabilities"] = json!([
        {"actor": "act-w", "role": "analyst", "may_write": false, "may_review": false},
        {"actor": "act-r", "role": "reviewer", "may_write": false, "may_review": true}
    ]);
    payload["ready"] = json!([row("t-1", "act-w", json!(["/work/a/one.txt"]))]);
    let answer = ok(payload);
    assert_eq!(answer["granted"].as_array().unwrap().len(), 0);
    assert_eq!(answer["deferred"][0]["reason"], "writer_not_permitted");
    assert_eq!(answer["deferred"][0]["role"], "analyst");
}

/// **Behavioural case 3.** A missing isolation proof is not isolation, and a
/// worktree is not a boundary. Both defer, and they say which they were.
#[test]
fn c04_op_a_missing_isolation_proof_is_never_isolation() {
    let mut payload = sound();
    payload["ready"][0]
        .as_object_mut()
        .unwrap()
        .remove("isolation");
    let answer = ok(payload);
    assert_eq!(answer["deferred"][0]["task"], 0);
    assert_eq!(answer["deferred"][0]["reason"], "isolation_not_proven");
    assert_eq!(
        answer["deferred"][0]["detail"],
        "no isolation proof supplied"
    );

    let mut payload = sound();
    payload["ready"][0]["isolation"] = json!("worktree_only");
    let answer = ok(payload);
    assert_eq!(answer["deferred"][0]["reason"], "isolation_not_proven");
    assert_eq!(
        answer["deferred"][0]["detail"],
        "worktree separation is not an enforced boundary"
    );

    // And the author may not review their own work.
    let mut payload = sound();
    payload["ready"][0]["reviewer"] = json!("act-w");
    let answer = ok(payload);
    assert_eq!(answer["deferred"][0]["reason"], "reviewer_is_author");
}

/// Nothing is coerced, and each malformed fact is its own named refusal.
#[test]
fn c04_op_malformed_facts_are_named_refusals_and_nothing_is_coerced() {
    for bad in [json!("2"), json!(2.5), json!(-1), json!(true), json!(null)] {
        let mut payload = sound();
        payload["capacities"] = json!({"model-a": bad.clone()});
        assert_eq!(err(payload), "schedule-decide/invalid-capacity", "{bad}");
    }
    let mut payload = sound();
    payload["capacities"] = json!([["model-a", 2]]);
    assert_eq!(err(payload), "schedule-decide/invalid-capacities");

    let mut payload = sound();
    payload["capabilities"][0]
        .as_object_mut()
        .unwrap()
        .remove("may_write");
    assert_eq!(err(payload), "schedule-decide/invalid-capability");
    let mut payload = sound();
    payload["capabilities"][0]["may_review"] = json!("no");
    assert_eq!(err(payload), "schedule-decide/invalid-capability");
    let mut payload = sound();
    payload["capabilities"][0]["role"] = json!("coder");
    assert_eq!(err(payload), "schedule-decide/invalid-role");
    let mut payload = sound();
    payload["capabilities"][0]["actor"] = json!("  ");
    assert_eq!(err(payload), "schedule-decide/invalid-actor");
    let mut payload = sound();
    payload["capabilities"] = json!([
        {"actor": "act-w", "role": "builder", "may_write": true, "may_review": false},
        {"actor": "act-w", "role": "tester", "may_write": false, "may_review": false}
    ]);
    assert_eq!(err(payload), "schedule-decide/duplicate-capability");

    let mut payload = sound();
    payload["ready"][0]["isolation"] = json!({"kind": "proven"});
    assert_eq!(err(payload), "schedule-decide/invalid-isolation");
    let mut payload = sound();
    payload["ready"][0]["isolation"] = json!("proven");
    assert_eq!(err(payload), "schedule-decide/invalid-isolation");
    let mut payload = sound();
    payload["ready"][0]["attempt"]["seq"] = json!("1");
    assert_eq!(err(payload), "schedule-decide/invalid-attempt");
    let mut payload = sound();
    payload["ready"][0]["writes"] = json!("/work/a/one.txt");
    assert_eq!(err(payload), "schedule-decide/invalid-write");
    let mut payload = sound();
    payload["ready"] = json!({});
    assert_eq!(err(payload), "schedule-decide/invalid-ready");
    let mut payload = sound();
    payload["aliases"] = json!([{"alias": "/link"}]);
    assert_eq!(err(payload), "schedule-decide/invalid-alias");
}

/// No caller string is echoed: not a task id, not a path, not a service name,
/// not an actor id.
#[test]
fn c04_op_no_caller_string_is_echoed_back() {
    let mut payload = sound();
    payload["ready"] = json!([
        row(
            "secret-task",
            "act-w",
            json!(["/Users/somebody/private.txt"])
        ),
        row(
            "other-task",
            "act-w2",
            json!(["/Users/somebody/private.txt"])
        )
    ]);
    let answer = ok(payload);
    let rendered = answer.to_string();
    for leak in [
        "secret-task",
        "other-task",
        "somebody",
        "private.txt",
        "act-w",
    ] {
        assert!(
            !rendered.contains(leak),
            "{leak} reached the answer: {answer}"
        );
    }
    // The key still identifies itself: the same key is the same tag, and a
    // different key is a different one.
    let held = answer["deferred"][0]["key"]["tag"].clone();
    assert_eq!(answer["granted"][0]["scope"][0]["tag"], held);
    assert_ne!(held, Value::Null);
}
