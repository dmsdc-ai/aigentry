//! D05 — the handoff record's own lifecycle: four states and no fifth.

use aigentry_runtime::handoff_op::dispatch;
use serde_json::json;

#[test]
fn case1_pending_to_claimed_with_a_claim_proof_is_allowed() {
    let answer = dispatch(
        "handoff",
        &json!({
            "from": "pending",
            "to": "claimed",
            "proof": { "kind": "claim", "agent_session_id": "sess-dummy-1" }
        }),
    )
    .expect("a claim on a pending record decides");
    assert_eq!(answer["decision"], "allowed");
    assert_eq!(answer["persistence"], "not_observed");
}

/// The measured transition table, included as the oracle it is. Cases 2, 3
/// and 5 compare the kernel against this rather than against prose; if the
/// two ever disagree the measurement wins and the kernel is wrong.
/// The file records many other measurements; this test reads only the
/// transition ones, and the rest are not dead code anywhere else.
#[allow(dead_code)]
#[path = "../src/legacy.rs"]
mod legacy;

fn ask(from: &str, to: &str, proof: serde_json::Value) -> Result<serde_json::Value, &'static str> {
    dispatch(
        "handoff",
        &json!({ "from": from, "to": to, "proof": proof }),
    )
}

fn status_change() -> serde_json::Value {
    json!({ "kind": "status_change" })
}

fn claim() -> serde_json::Value {
    json!({ "kind": "claim", "agent_session_id": "sess-dummy-1" })
}

#[test]
fn case2_claimed_to_executing_to_completed_is_allowed_in_sequence() {
    for (from, to) in [("claimed", "executing"), ("executing", "completed")] {
        let answer = ask(from, to, status_change()).expect("decides");
        assert_eq!(
            answer["decision"], "allowed",
            "{from} -> {to} was refused: {}",
            answer["why"]
        );
        assert_eq!(legacy::http_for(from, to), 200, "the measurement disagrees");
    }
}

#[test]
fn case3_failure_is_reachable_from_claimed_and_from_executing() {
    for from in ["claimed", "executing"] {
        let answer = ask(from, "failed", status_change()).expect("decides");
        assert_eq!(
            answer["decision"], "allowed",
            "{from} -> failed was refused"
        );
        assert_eq!(legacy::http_for(from, "failed"), 200);
    }
}

#[test]
fn case5_pending_to_executing_is_not_an_accepted_transition() {
    let answer = ask("pending", "executing", status_change()).expect("decides");
    assert_eq!(answer["decision"], "refused");
    assert_eq!(answer["why"], "handoff/not-an-accepted-transition");
    // The measurement gives 400 for it, which is what this refusal means.
    assert_eq!(legacy::http_for("pending", "executing"), 400);
}

#[test]
fn the_kernel_agrees_with_the_measured_table_everywhere() {
    // Every pair of real statuses, both directions, against the oracle. A
    // kernel that agrees on the spec's three examples but not on the rest
    // would pass the cases above and still be wrong.
    for from in legacy::STATUSES {
        for to in legacy::STATUSES {
            let proof = if from == "pending" && to == "claimed" {
                claim()
            } else {
                status_change()
            };
            let answer = ask(from, to, proof).expect("decides");
            let allowed = answer["decision"] == "allowed";
            assert_eq!(
                allowed,
                legacy::http_for(from, to) == 200,
                "kernel and measurement disagree on {from} -> {to}: {answer}"
            );
        }
    }
}

#[test]
fn case4_nothing_follows_a_terminal_record_and_it_is_refused_by_that_name() {
    for from in ["completed", "failed"] {
        for to in legacy::STATUSES {
            let answer = ask(from, to, status_change()).expect("decides");
            assert_eq!(answer["decision"], "refused", "{from} -> {to} was allowed");
            // By its own name: a settled record is not merely an unlisted
            // pair, and a caller must not retry its way around it.
            assert_eq!(
                answer["why"], "handoff/terminal-already-reached",
                "{from} -> {to} was refused as something other than terminal"
            );
            assert_eq!(legacy::http_for(from, to), 400);
        }
    }
}

#[test]
fn case6_a_status_change_carrying_a_claim_proof_is_refused() {
    // The agent id matches nothing and proves nothing here: the move is a
    // status change, so a claim is the wrong kind whatever it names.
    let answer = ask("claimed", "executing", claim()).expect("decides");
    assert_eq!(answer["decision"], "refused");
    assert_eq!(answer["why"], "handoff/wrong-proof-kind");

    // And the reverse: taking an unclaimed record needs an identity.
    let other = ask("pending", "claimed", status_change()).expect("decides");
    assert_eq!(other["decision"], "refused");
    assert_eq!(other["why"], "handoff/wrong-proof-kind");

    // A status change that smuggles an id in is the same refusal.
    let smuggled = ask(
        "claimed",
        "executing",
        json!({ "kind": "status_change", "agent_session_id": "sess-dummy-1" }),
    );
    assert_eq!(smuggled, Err("handoff/wrong-proof-kind"));
}

#[test]
fn case7_hostile_names_the_record_cannot_hold_are_unknown_never_mapped() {
    // Both were measured as targets callers send. Neither is a status, and
    // neither is read as the nearest real one.
    for word in ["in_progress", "cancelled"] {
        assert_eq!(
            ask("claimed", word, status_change()),
            Err("handoff/unknown-status-name"),
            "{word} was accepted as a status"
        );
        assert_eq!(
            ask(word, "failed", status_change()),
            Err("handoff/unknown-status-name")
        );
        // Named in the measured PATCH targets, and absent from the statuses:
        // that is exactly why they must not map.
        assert!(legacy::PATCH_TARGETS.contains(&word));
        assert!(!legacy::STATUSES.contains(&word));
    }
}

#[test]
fn case8_hostile_asserting_persistence_does_not_make_it_observed() {
    // Stated is not observed. The assertion is refused rather than ignored,
    // so a caller cannot believe it was taken into account.
    let asserted = dispatch(
        "handoff",
        &json!({
            "from": "claimed", "to": "executing",
            "proof": { "kind": "status_change" },
            "persisted": true
        }),
    );
    assert_eq!(
        asserted,
        Err("handoff/persistence-is-observed-not-asserted")
    );

    // Absent, it stays not observed — on an allowed answer too, because an
    // accepted transition is not evidence of durability.
    let answer = ask("claimed", "executing", status_change()).expect("decides");
    assert_eq!(answer["decision"], "allowed");
    assert_eq!(answer["persistence"], "not_observed");

    // Only an observation moves it, and it still gates nothing by itself.
    let observed = dispatch(
        "handoff",
        &json!({
            "from": "claimed", "to": "executing",
            "proof": { "kind": "status_change" },
            "observed_persistence": "in_memory"
        }),
    )
    .expect("decides");
    assert_eq!(observed["persistence"], "in_memory");
    assert_eq!(observed["decision"], "allowed");
}

#[test]
fn case9_hostile_a_missing_result_is_not_a_new_record() {
    let answer = dispatch(
        "handoff",
        &json!({
            "from": "pending", "to": "claimed",
            "proof": { "kind": "claim", "agent_session_id": "sess-dummy-1" },
            "recreate_missing_result": true
        }),
    );
    assert_eq!(answer, Err("handoff/missing-result-is-not-a-new-record"));
}

#[test]
fn case10_no_answer_grants_permission_to_run_anything() {
    let answer = ask("pending", "claimed", claim()).expect("decides");
    // Field by field: the answer is about recorded state, and there is no key
    // through which a command, a path or an argument could be returned.
    let object = answer.as_object().expect("an object");
    let mut keys: Vec<&str> = object.keys().map(String::as_str).collect();
    keys.sort_unstable();
    assert_eq!(
        keys,
        vec![
            "decision",
            "from",
            "persistence",
            "persistence_note",
            "proof_kind",
            "required_proof_kind",
            "to"
        ],
        "the answer gained a field; check it cannot name something to run"
    );
    for forbidden in [
        "command", "cmd", "exec", "argv", "args", "shell", "path", "run",
    ] {
        assert!(
            !object.contains_key(forbidden),
            "the answer carries a {forbidden} field"
        );
    }
}
