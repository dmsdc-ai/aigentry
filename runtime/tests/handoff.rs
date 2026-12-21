//! Read-only handoff transition query over the op table.
//!
//! The answer is the measured table in `transport::allowed_targets`, reached
//! through `transport::HandoffStatus::parse`, so the op cannot invent a status
//! the server has no concept of and cannot drift from the transport table.

use aigentry_runtime::route;
use serde_json::json;

fn next_of(status: &str) -> Result<serde_json::Value, &'static str> {
    route("handoff-next", &json!({ "status": status }))
}

#[test]
fn h1_claimed_offers_executing_and_failed() {
    assert_eq!(
        next_of("claimed").unwrap(),
        json!({"next": ["executing", "failed"]})
    );
}

#[test]
fn h2_pending_offers_only_claimed() {
    assert_eq!(next_of("pending").unwrap(), json!({"next": ["claimed"]}));
}

#[test]
fn h3_executing_offers_completed_and_failed() {
    assert_eq!(
        next_of("executing").unwrap(),
        json!({"next": ["completed", "failed"]})
    );
}

#[test]
fn h4_terminal_statuses_offer_nothing() {
    for terminal in ["completed", "failed"] {
        assert_eq!(
            next_of(terminal).unwrap(),
            json!({"next": []}),
            "{terminal}"
        );
    }
}

#[test]
fn h5_unmodelled_status_is_not_invented() {
    assert_eq!(next_of("in_progress"), Err("unknown_status"));
}

#[test]
fn h6_a_missing_or_non_string_status_is_refused_before_the_table() {
    assert_eq!(
        route("handoff-next", &json!({})),
        Err("status_must_be_string")
    );
    assert_eq!(
        route("handoff-next", &json!({"status": 1})),
        Err("status_must_be_string")
    );
    assert_eq!(
        route("handoff-next", &json!([])),
        Err("payload_must_be_object")
    );
}

#[test]
fn h7_the_query_is_read_only_and_repeatable() {
    assert_eq!(next_of("claimed").unwrap(), next_of("claimed").unwrap());
}
