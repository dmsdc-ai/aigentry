//! The JSON boundary that **admits** an attempt into a claim table.
//!
//! Written against [`aigentry_runtime::isolation::ClaimTable`] only, with
//! `MemoryClaimTable` standing in for the durable table being built in
//! `runtime/src/claim_store.rs`. Nothing here names an
//! implementor, so the durable one drops in unchanged. Every id and service
//! label below is a dummy; nothing is started, stopped or claimed.

use serde_json::{json, Value};

use aigentry_runtime::isolation::{ClaimTable, MemoryClaimTable, TableFault};
use aigentry_runtime::isolation_admit_op::{dispatch, Answer};

/// An attempt with every fact stated and every check made — the same shape
/// `tests/isolation_op.rs` calls `clean()`, with the id and claims named.
fn attempt(test_id: &str, claims: &[&str]) -> Value {
    json!({
        "test_id": test_id,
        "platform": {"os": "darwin", "cpu": "arm64"},
        "surface": "cli",
        "separation": {
            "home": "os_sandbox", "prefix": "os_sandbox",
            "cache": "os_sandbox", "binary": "os_sandbox", "ports": "os_sandbox"
        },
        "ports": {"requested": [4100], "occupied": [], "permitted": [4000, 4200],
                  "separation": "os_sandbox"},
        "exposure": {"real_mounts": "clear", "credentials": "clear",
                     "auto_login": "clear", "publish_path": "clear"},
        "services": [],
        "claims": claims,
        "children": {"owned": [], "foreign": []}
    })
}

fn ok(table: &mut dyn ClaimTable, payload: &Value) -> Answer {
    match dispatch("isolation-admit", payload, table) {
        Ok(answer) => answer,
        Err(error) => panic!("expected an answer, got {error}"),
    }
}

#[test]
fn an_adoptable_attempt_takes_its_claims_and_keeps_the_grant() {
    let mut table = MemoryClaimTable::new();
    let answer = ok(&mut table, &attempt("t-1", &["svc-a"]));

    assert_eq!(answer.json["decision"], "adopt");
    assert_eq!(answer.json["recorded"], true);
    let holding = answer.holding.expect("an adoption mints a grant");
    assert_eq!(holding.test_id(), "t-1");
    assert_eq!(
        table.claims().expect("readable").get("svc-a"),
        Some(&"t-1".to_string()),
        "the claim was not recorded"
    );
}

#[test]
fn a_second_attempt_for_a_held_claim_is_refused() {
    let mut table = MemoryClaimTable::new();
    let first = ok(&mut table, &attempt("t-1", &["svc-a"]));
    assert!(first.holding.is_some(), "the first attempt was not adopted");
    let answer = ok(&mut table, &attempt("t-2", &["svc-a"]));

    assert_eq!(answer.json["decision"], "refused");
    assert_eq!(
        answer.json["reasons"],
        json!([{"reason": "resource_already_assigned"}])
    );
    assert_eq!(answer.json["recorded"], false);
    assert!(answer.holding.is_none(), "a refusal minted a grant");
    assert_eq!(
        table.claims().expect("readable").get("svc-a"),
        Some(&"t-1".to_string()),
        "the refused attempt moved the claim"
    );
}

#[test]
fn a_table_that_cannot_be_read_is_a_refusal_not_an_empty_table() {
    let mut table = MemoryClaimTable::unreadable();
    let answer = ok(&mut table, &attempt("t-1", &["svc-a"]));

    assert_eq!(answer.json["decision"], "refused");
    assert_eq!(
        answer.json["reasons"],
        // The fault is named, and `unreadable()` is the damaged one: a
        // table that is there and does not read back. That one *is* a
        // statement about the contents, so recovery is its errand.
        json!([{"reason": "claim_table_fault", "fault": "damaged",
                "contents": "known_wrong"}])
    );
    assert!(answer.holding.is_none());
}

#[test]
fn an_attempt_refused_on_its_own_facts_never_reaches_the_table() {
    let mut table = MemoryClaimTable::new();
    let mut payload = attempt("t-1", &["svc-a"]);
    payload["separation"]["home"] = json!("unproven");

    let answer = ok(&mut table, &payload);
    assert_eq!(answer.json["adopt"], false);
    assert_eq!(
        answer.json["reasons"],
        json!([{"reason": "separation_unproven", "resource": "home"}])
    );
    assert!(answer.holding.is_none());
    assert!(
        table.claims().expect("readable").is_empty(),
        "a refused attempt still took a claim"
    );
}

#[test]
fn the_json_echoes_no_caller_label_and_no_grant() {
    let mut table = MemoryClaimTable::new();
    let rendered = ok(&mut table, &attempt("t-secret", &["svc-secret"]))
        .json
        .to_string();

    assert!(!rendered.contains("t-secret"), "{rendered}");
    assert!(!rendered.contains("svc-secret"), "{rendered}");
    assert!(!rendered.contains("grant"), "{rendered}");
}

#[test]
fn an_op_this_module_does_not_own_is_refused_without_running() {
    let mut table = MemoryClaimTable::new();
    let payload = attempt("t-1", &["svc-a"]);
    for op in ["isolation", "isolation-release", ""] {
        assert!(matches!(
            dispatch(op, &payload, &mut table),
            Err("isolation-admit/unknown-op")
        ));
    }
    assert!(table.claims().expect("readable").is_empty());
}

#[test]
fn a_malformed_attempt_is_a_named_refusal_and_takes_nothing() {
    let mut table = MemoryClaimTable::new();
    let mut no_surface = attempt("t-1", &["svc-a"]);
    no_surface.as_object_mut().unwrap().remove("surface");

    for (payload, error) in [
        (json!(7), "isolation-admit/payload-must-be-object"),
        (no_surface, "isolation/invalid-surface"),
    ] {
        assert!(matches!(
            dispatch("isolation-admit", &payload, &mut table),
            Err(e) if e == error
        ));
    }
    assert!(table.claims().expect("readable").is_empty());
}

/// One word for every fault sends an operator after a damaged file that was
/// never created. Each fault reaches the answer as **itself**, so the five
/// errands stay five errands at the boundary and not only in the kernel.
#[test]
fn the_fault_in_the_answer_is_the_fault_that_happened() {
    for (fault, name, contents) in [
        (TableFault::NeverCreated, "never_created", "absent"),
        (TableFault::NotWritten, "not_written", "not_read"),
        (TableFault::LeaseLost, "lease_lost", "not_read"),
        (
            TableFault::UnsupportedOnPlatform,
            "unsupported_on_platform",
            "not_possible",
        ),
        (TableFault::Damaged, "damaged", "known_wrong"),
        (
            TableFault::PermissionDenied,
            "permission_denied",
            "not_read",
        ),
        (TableFault::StorageFailed, "storage_failed", "not_read"),
        (TableFault::PathNotTrusted, "path_not_trusted", "not_read"),
    ] {
        let mut table = MemoryClaimTable::faulting(fault);
        let answer = ok(&mut table, &attempt("t-1", &["svc-a"]));

        assert_eq!(answer.json["decision"], "refused");
        // The name alone leaves an operator to know eight words. The grouping
        // beside it answers the question they act on: is the table's content
        // in question at all, and is recovery the errand?
        assert_eq!(
            answer.json["reasons"],
            json!([{"reason": "claim_table_fault", "fault": name, "contents": contents}]),
            "{fault:?} is not named in the answer: {}",
            answer.json
        );
        assert!(answer.holding.is_none(), "a fault minted a grant");
    }
}
