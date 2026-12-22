//! U14b — which integrity steps may be `not_applicable`, per target kind.
//!
//! The table is `shared/contracts/integrity-scope.tsv`, encoded as a
//! compile-time constant in [`aigentry_runtime::integrity_scope`]. These cases
//! are the designer's, in order.

use serde_json::{json, Value};

use aigentry_runtime::integrity_op;
use aigentry_runtime::integrity_scope;

const STEPS: [&str; 7] = [
    "path",
    "size_limit",
    "bytes_and_format",
    "record_digest",
    "replay",
    "checkpoint_ledger",
    "manifest_completeness",
];

fn versions() -> Value {
    json!({
        "store_schema": "store-v3", "checkpoint_schema": "ckpt-v2",
        "manifest": "manifest-v7", "journal_layout": "journal-v1"
    })
}

/// `states[i]` is the state of step `i`, in the contract order.
fn request(kind: &str, states: [&str; 7]) -> Value {
    let steps: Vec<Value> = STEPS
        .iter()
        .zip(states.iter())
        .map(|(step, state)| json!({ "step": step, "state": state }))
        .collect();
    json!({
        "target_kind": kind,
        "observed": { "steps": steps, "digests": {}, "versions": versions() },
        "cancelled": false
    })
}

fn ask(payload: &Value) -> Result<Value, &'static str> {
    integrity_op::dispatch(integrity_op::OP_NAME, payload)
}

/// Case 1 — an `entry` with steps 5-7 inapplicable and 1-4 passed is
/// `verified` **carrying the qualifier**, with the kind it was narrowed for.
#[test]
fn scope1_an_entry_narrowed_to_its_first_four_steps_is_qualified() {
    let answer = ask(&request(
        "entry",
        [
            "pass",
            "pass",
            "pass",
            "pass",
            "not_applicable",
            "not_applicable",
            "not_applicable",
        ],
    ))
    .expect("the op answers");
    assert_eq!(answer["verdict"], json!("verified"));
    assert_eq!(
        answer[integrity_op::QUALIFIER_FIELD],
        json!(integrity_op::SCOPE_NARROWED)
    );
    assert_eq!(answer[integrity_op::QUALIFIER_KIND_FIELD], json!("entry"));
}

/// Case 2 — a `backup set` may never skip the manifest comparison: it is the
/// point of a backup check (`G.md:65`).
#[test]
fn scope2_a_backup_set_may_never_skip_the_manifest_comparison() {
    assert_eq!(
        ask(&request(
            "backup set",
            [
                "pass",
                "pass",
                "pass",
                "pass",
                "pass",
                "pass",
                "not_applicable"
            ],
        )),
        Err(integrity_scope::NOT_PERMITTED)
    );
}

/// Case 3 — steps 1-4 may never be inapplicable, for any kind. One case per
/// step, because each has its own tempting excuse.
#[test]
fn scope3_the_first_four_steps_are_never_inapplicable_for_any_kind() {
    for index in 0..4 {
        for kind in integrity_scope::KINDS.iter().map(|row| row.kind) {
            let mut states = ["pass"; 7];
            states[index] = "not_applicable";
            assert_eq!(
                ask(&request(kind, states)),
                Err(integrity_scope::NOT_PERMITTED),
                "{kind} step {}",
                STEPS[index]
            );
        }
    }
}

/// Case 4 — a full-scope `verified` carries **no** qualifier.
#[test]
fn scope4_a_full_scope_verified_is_not_stamped_with_a_qualifier() {
    let answer = ask(&request("backup set", ["pass"; 7])).expect("the op answers");
    assert_eq!(answer["verdict"], json!("verified"));
    assert_eq!(answer[integrity_op::QUALIFIER_FIELD], Value::Null);
    assert_eq!(answer[integrity_op::QUALIFIER_KIND_FIELD], Value::Null);
}

/// Case 5 — the same refusal reached through the kind word the wire speaks
/// today. `backup` and `backup set` are one row, so neither may skip the
/// manifest comparison.
#[test]
fn scope5_the_wire_word_backup_is_the_backup_set_row() {
    assert_eq!(
        ask(&request(
            "backup",
            [
                "pass",
                "pass",
                "pass",
                "pass",
                "pass",
                "pass",
                "not_applicable"
            ],
        )),
        Err(integrity_scope::NOT_PERMITTED)
    );
    assert_eq!(
        integrity_scope::row_for("backup"),
        integrity_scope::row_for("backup set")
    );
}

/// Case 6 — **U14b's own case**: a narrowed scope and an unread `cancelled`
/// flag hold together. Neither alone may be lost, and neither excuses the
/// other, so the answer is `partial` carrying both facts — never `verified`.
#[test]
fn scope6_a_narrowed_scope_with_an_unread_cancel_flag_is_never_verified() {
    let mut payload = request(
        "entry",
        [
            "pass",
            "pass",
            "pass",
            "pass",
            "not_applicable",
            "not_applicable",
            "not_applicable",
        ],
    );
    payload
        .as_object_mut()
        .expect("an object request")
        .remove("cancelled");
    let answer = ask(&payload).expect("the op answers");
    assert_eq!(answer["verdict"], json!("partial"));
    // The narrowing is still stated, not swallowed by the stronger fact.
    assert_eq!(answer[integrity_op::QUALIFIER_KIND_FIELD], json!("entry"));
    let unchecked = answer["not_checked"].as_array().expect("an array");
    assert!(
        unchecked.contains(&json!(integrity_op::CANCELLED_NOT_OBSERVED)),
        "{unchecked:?}"
    );
}
