//! Route-level checks for the G04 migration precheck (task 1384).
//!
//! These exercise the published op table only: `route("precheck", …)`. They
//! say nothing about files, paths or any CLI/MCP/SDK/HTTP surface, and the
//! plan they ask for never authorises a write.

use std::io::BufReader;

use serde_json::{json, Map, Value};

const DENSE: &str = include_str!("../fixtures/dense.json");
const EMPTY: &str = include_str!("../fixtures/empty.json");

const AXES: [&str; 9] = [
    "checkpoint",
    "conflicts",
    "delta",
    "editorIntent",
    "idempotencyKeys",
    "journalLayout",
    "jsonCanonical",
    "safeIntegers",
    "unknownFields",
];

fn parse(text: &str) -> Value {
    serde_json::from_str(text).expect("fixture parses")
}

fn all_caps() -> Value {
    let mut caps = Map::new();
    for axis in AXES {
        caps.insert(axis.to_string(), Value::Bool(true));
    }
    Value::Object(caps)
}

fn request(snapshot: Value, target: Value) -> Value {
    json!({
        "snapshot": snapshot,
        "source": { "rootIdentity": "root-synthetic-a", "space": "space-a" },
        "destination": { "rootIdentity": "root-synthetic-b", "space": "space-b" },
        "target": target,
    })
}

/// The op reaches the precheck module and comes back as a versioned plan.
#[test]
fn the_route_serves_precheck_and_returns_a_plan() {
    let plan = aigentry_runtime::route("precheck", &request(parse(DENSE), all_caps()))
        .expect("route serves precheck");
    assert_eq!(plan["op"], json!("precheck"));
    assert_eq!(plan["planVersion"], json!(1));
    assert_eq!(plan["status"], json!("ready"));
    assert_eq!(plan["writeAuthorized"], json!(false));
}

/// Undeclared reader capabilities block through the route as well: an empty
/// source is never routed into a "compatible" answer.
#[test]
fn the_route_blocks_an_undeclared_target() {
    let plan = aigentry_runtime::route("precheck", &request(parse(EMPTY), Value::Null))
        .expect("route serves precheck");
    assert_eq!(plan["status"], json!("blocked"));
    assert_eq!(
        plan["blockers"],
        json!(["precheck/target-capabilities-undeclared"])
    );
}

/// The module's own errors travel out of the route unchanged; the table does
/// not rewrite another module's answer.
#[test]
fn the_route_passes_the_precheck_error_through() {
    let mut malformed = request(parse(DENSE), all_caps());
    malformed["apply"] = json!(true);
    assert_eq!(
        aigentry_runtime::route("precheck", &malformed),
        Err("precheck/malformed-request")
    );
}

/// Routing is by op name only: a neighbouring op is still not the precheck.
#[test]
fn an_unknown_migration_op_is_still_unknown() {
    assert_eq!(
        aigentry_runtime::route("migrate", &request(parse(DENSE), all_caps())),
        Err("unknown_op")
    );
}

/// A plan echoed back for revalidation, as the route produced it.
fn stored_plan(request: &Value) -> Value {
    aigentry_runtime::route("precheck", request).expect("route serves precheck")
}

/// M1: a stored plan that is valid in every other way but carries no
/// `cancelled` key must be refused as malformed before anything indexes it.
/// Dropping the key is not a way to make a cancellation disappear.
#[test]
fn m1_a_stored_plan_without_cancelled_is_malformed() {
    let base = request(parse(DENSE), all_caps());
    let mut plan = stored_plan(&base);
    plan.as_object_mut()
        .expect("plan object")
        .remove("cancelled");

    let mut resumed = base.clone();
    resumed["plan"] = plan;
    assert_eq!(
        aigentry_runtime::route("precheck", &resumed),
        Err("precheck/stored-plan-malformed")
    );
}

/// M1: a non-boolean `cancelled` in a stored plan is not "not cancelled". It
/// is a malformed plan and must be refused rather than silently passing.
#[test]
fn m1_a_stored_plan_with_a_nonboolean_cancelled_is_malformed() {
    let base = request(parse(DENSE), all_caps());
    for bogus in [json!("true"), json!(1), json!(null), json!({})] {
        let mut plan = stored_plan(&base);
        plan["cancelled"] = bogus.clone();
        let mut resumed = base.clone();
        resumed["plan"] = plan;
        assert_eq!(
            aigentry_runtime::route("precheck", &resumed),
            Err("precheck/stored-plan-malformed"),
            "cancelled = {bogus} must not pass as a boolean"
        );
    }
}

/// M1: the refusal travels the wire as one error frame and the stream stays
/// open — a malformed stored plan must not take the serve loop down with it.
#[test]
fn m1_a_malformed_stored_plan_does_not_end_the_stream() {
    let base = request(parse(DENSE), all_caps());
    let mut plan = stored_plan(&base);
    plan.as_object_mut()
        .expect("plan object")
        .remove("cancelled");
    let mut resumed = base.clone();
    resumed["plan"] = plan;

    let input = format!(
        "{}\n{}\n",
        json!({ "version": 1, "id": "a", "op": "precheck", "payload": resumed }),
        json!({ "version": 1, "id": "b", "op": "echo", "payload": { "ok": true } })
    );
    let mut out: Vec<u8> = Vec::new();
    aigentry_runtime::serve(
        BufReader::new(input.as_bytes()),
        &mut out,
        |op, payload| match op {
            "echo" => Ok(payload.clone()),
            other => aigentry_runtime::route(other, payload),
        },
    )
    .expect("serve must not fail on an in-memory stream");

    let lines: Vec<Value> = String::from_utf8(out)
        .expect("UTF-8")
        .lines()
        .map(|line| serde_json::from_str(line).expect("a response per line"))
        .collect();
    assert_eq!(lines.len(), 2, "the second frame must still be served");
    assert_eq!(lines[0]["id"], json!("a"));
    assert_eq!(lines[0]["error"], json!("precheck/stored-plan-malformed"));
    assert_eq!(lines[1]["id"], json!("b"));
    assert_eq!(lines[1]["result"], json!({ "ok": true }));
}

/// S4: two independent things moved since the plan — the source observation
/// and the destination — with capabilities unchanged. Both are real blockers
/// and both must be reported, in a deterministic order; neither suppresses
/// the other.
#[test]
fn s4_a_moved_source_and_a_moved_destination_are_both_reported() {
    let base = request(parse(DENSE), all_caps());
    let plan = stored_plan(&base);

    let mut resumed = request(parse(EMPTY), all_caps());
    resumed["destination"] = json!({ "rootIdentity": "root-synthetic-c", "space": "space-c" });
    resumed["plan"] = plan;

    let replan = aigentry_runtime::route("precheck", &resumed).expect("route serves precheck");
    assert_eq!(replan["status"], json!("blocked"));
    assert_eq!(
        replan["blockers"],
        json!([
            "precheck/source-binding-changed-since-the-plan",
            "precheck/destination-changed-since-the-plan"
        ])
    );
}
