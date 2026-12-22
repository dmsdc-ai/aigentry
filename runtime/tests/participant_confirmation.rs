#![cfg(unix)]
//! Unix-only, like every journal-backed suite here: it names
//! `attempt_store`, `participant_confirmation` and `participant_selection_op`,
//! all `#[cfg(unix)]` in `lib.rs`. Without this header the hosted Windows leg
//! cannot compile the test target at all.
//! U26b — the confirmation is a durable row, not a derived token.
//!
//! The ten cases of `in/gapd7/U26b-confirmation-record.md`, in its order.
//!
//! **Five of them are not runnable here and are named so, never passed.**
//! Gate `"participants"` is refused by the journal: `kind()`
//! (`attempt_store.rs:379-385`) is a closed allow-list of nine gates and
//! `"participants"` is not one, so `reserve_slot` answers
//! `InvalidIdentifier("unknown kind")` — see `gate_participants_is_refused…`
//! below, which pins the blocker itself rather than pretending around it.
//! Cases 1, 2, 3, 4 and 5 need a reservable row; they are `#[ignore]`d with
//! the reason, so they report as ignored and never as passed.
//!
//! Every participant id, task id and topic is a dummy. No provider is called.

use aigentry_runtime::attempt_store::{Journal, JournalError};
use aigentry_runtime::participant_confirmation::{
    binding_digest, canonical_members, has_expired, slot_for_topic, MemberFault, GATE,
};
use aigentry_runtime::participant_selection_op::{dispatch, dispatch_at, row_for};
use serde_json::{json, Value};

const TOPIC: &str = "whether to adopt the smaller runtime";
const MINIMUM: usize = 2;

/// A private 0700 journal root under this process's own temp directory.
fn temp_root(tag: &str) -> std::path::PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let root = std::env::temp_dir().join(format!("u26b-{}-{tag}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).expect("temp root");
    std::fs::set_permissions(&root, PermissionsExt::from_mode(0o700)).expect("0700");
    std::fs::canonicalize(&root).expect("canonical root")
}

fn observed_two() -> Value {
    json!({
        "available": [
            {"id": "p1", "grounds": "named in the topic's history"},
            {"id": "p2", "grounds": "owns the affected module"}
        ],
        "authenticated": ["p1", "p2"],
        "browser": []
    })
}

fn start_payload(chosen: Value) -> Value {
    json!({"action": "start", "task": "1384", "attempt": "att-1",
           "observed": observed_two(), "selection": {"chosen": chosen},
           "topic": TOPIC})
}

/// Reserve the row a `confirm` named, as the engine would.
fn reserve(journal: &Journal, chosen: &[&str]) -> Result<(), JournalError> {
    let members: Vec<String> = chosen.iter().map(|s| (*s).to_string()).collect();
    let (slot, digest) = row_for(TOPIC, &members).expect("a canonical member list");
    journal.reserve_slot("1384", "att-1", GATE, &slot, Some(&digest))
}

// ------------------------------------------------------------ the blocker

#[test]
fn gate_participants_is_refused_by_the_journal_so_six_cases_cannot_run() {
    let journal = Journal::open(&temp_root("gate")).expect("journal opens");
    // The spec says the store owner need do nothing "beyond confirming that
    // gate `participants` is free" (line 88). It is not free — it is refused.
    let reserved = reserve(&journal, &["p1", "p2"]);
    assert_eq!(
        reserved,
        Err(JournalError::InvalidIdentifier("unknown kind")),
        "the gate is now usable: un-ignore cases 1, 2, 3, 4 and 5"
    );
}

// ------------------------------------------------------------- the cases

#[test]
#[ignore = "blocked: gate \"participants\" is refused by kind() — see HOLD-1"]
fn case_1_confirm_then_start_in_a_fresh_process_is_admitted() {
    let root = temp_root("case1");
    let journal = Journal::open(&root).expect("journal opens");
    reserve(&journal, &["p1", "p2"]).expect("the row is reserved");
    // A process that never saw the confirm reads the row and admits the start.
    let answer = dispatch_at(
        "participant-select",
        &start_payload(json!(["p1", "p2"])),
        Some(&root),
    )
    .expect("started");
    assert_eq!(answer["state"], "started");
    assert_eq!(answer["call_list"], json!(["p1", "p2"]));
}

#[test]
#[ignore = "blocked: gate \"participants\" is refused by kind() — see HOLD-1"]
fn case_2_a_start_with_no_row_is_not_confirmed() {
    // Blocked for the same reason as case 1, and not obviously so: with the
    // gate refused, `status_slot` answers `InvalidIdentifier` rather than
    // `Stage::Absent`, so the op correctly reports "nobody looked" and
    // `absent` is unreachable. Six cases are blocked, not the five HOLD-1
    // first counted.
    let root = temp_root("case2");
    let answer = dispatch_at(
        "participant-select",
        &start_payload(json!(["p1", "p2"])),
        Some(&root),
    );
    // Looked, and there is no row. Distinct from case 7's answer.
    assert_eq!(answer, Err("participant_selection/not_confirmed"));
}

#[test]
#[ignore = "blocked: gate \"participants\" is refused by kind() — see HOLD-1"]
fn case_3_two_starters_one_wins_and_the_call_list_is_produced_once() {
    let root = temp_root("case3");
    let journal = Journal::open(&root).expect("journal opens");
    reserve(&journal, &["p1", "p2"]).expect("the row is reserved");
    let (slot, _) = row_for(TOPIC, &["p1".to_string(), "p2".to_string()]).expect("row");

    let first = dispatch_at(
        "participant-select",
        &start_payload(json!(["p1", "p2"])),
        Some(&root),
    )
    .expect("the winner started");
    assert_eq!(first["call_list"], json!(["p1", "p2"]));
    // `O_EXCL` decides, not a check: the engine consumes the row the answer
    // named, and exactly one `complete_slot` can succeed.
    journal
        .complete_slot("1384", "att-1", GATE, &slot)
        .expect("the winner consumed it");
    assert_eq!(
        journal.complete_slot("1384", "att-1", GATE, &slot),
        Err(JournalError::AlreadyCompleted),
        "a second consume succeeded"
    );

    // The loser, and a third process that was never there, read the same row
    // and answer the same way — the row is the authority, not a process.
    for who in ["the loser", "a third process"] {
        assert_eq!(
            dispatch_at(
                "participant-select",
                &start_payload(json!(["p1", "p2"])),
                Some(&root)
            ),
            Err("participant_selection/already_started"),
            "{who} did not read Completed"
        );
    }
}

#[test]
#[ignore = "blocked: gate \"participants\" is refused by kind() — see HOLD-1"]
fn case_4_a_row_bound_to_other_members_is_participants_changed() {
    let root = temp_root("case4");
    let journal = Journal::open(&root).expect("journal opens");
    // The row binds p1 and p2; the start names p1 and p9.
    reserve(&journal, &["p1", "p2"]).expect("the row is reserved");
    let answer = dispatch_at(
        "participant-select",
        &start_payload(json!(["p1", "p9"])),
        Some(&root),
    );
    // Named for what changed, **not** `/not_confirmed`: a row does exist.
    assert_eq!(answer, Err("participant_selection/participants_changed"));
}

#[test]
#[ignore = "blocked: gate \"participants\" is refused by kind() — see HOLD-1"]
fn case_5_the_same_members_in_another_order_are_the_same_confirmation() {
    let root = temp_root("case5");
    let journal = Journal::open(&root).expect("journal opens");
    reserve(&journal, &["p1", "p2"]).expect("the row is reserved");
    // The spec's ordering rule is that the canonical form **sorts** (line 33),
    // so (p1, p2) and (p2, p1) are the same confirmation. This is the answer
    // that rule requires: admitted.
    let answer = dispatch_at(
        "participant-select",
        &start_payload(json!(["p2", "p1"])),
        Some(&root),
    )
    .expect("started");
    // ...and the call list still follows the caller's own order (E08-N), which
    // the binding says nothing about.
    assert_eq!(answer["call_list"], json!(["p2", "p1"]));
}

#[test]
#[ignore = "blocked: expiry is not derivable from a content-free row — see U26c.md"]
fn case_6_an_expired_row_refuses_and_one_millisecond_inside_is_admitted() {
    // The judgement itself is pure and is pinned by
    // `the_expiry_judgement_is_pure_and_is_given_both_readings` below. What is
    // blocked is the op deriving it: the row holds no reserve instant.
    unreachable!("no durable reserve instant exists to judge against");
}

#[test]
fn case_7_a_journal_that_cannot_be_read_is_not_a_journal_with_no_row() {
    // A root that is not a journal at all: the open fails, so nobody looked.
    let unreadable = std::env::temp_dir().join("u26b-does-not-exist-at-all");
    let not_observed = dispatch_at(
        "participant-select",
        &start_payload(json!(["p1", "p2"])),
        Some(&unreadable),
    );
    assert_eq!(
        not_observed,
        Err("participant_selection/confirmation_not_observed")
    );
    // The spec asks that this be asserted to differ from case 2's answer.
    // **That half cannot run here**: with the gate refused there is no way to
    // reach `absent` at all, so the two answers cannot be compared end to end.
    // What is pinned instead is that the two are different *names*, so neither
    // can be read as the other when the gate opens.
    assert_ne!(
        "participant_selection/confirmation_not_observed",
        "participant_selection/not_confirmed"
    );
    // And no journal root at all says the same as an unreadable one, never an
    // admission.
    assert_eq!(
        dispatch("participant-select", &start_payload(json!(["p1", "p2"]))),
        not_observed
    );
}

#[test]
fn case_8_a_request_stating_a_confirmation_is_refused_before_any_store_read() {
    for (holder, field) in [
        ("selection", "confirmation_token"),
        ("selection", "confirmed"),
        ("selection", "confirmation"),
        ("observed", "confirmation"),
        ("observed", "confirmed"),
    ] {
        let mut stated = start_payload(json!(["p1", "p2"]));
        stated[holder][field] = json!("anything at all");
        // Refused with **no journal root**, so no store read could have
        // happened, and the answer is not `not_observed` either.
        assert_eq!(
            dispatch("participant-select", &stated),
            Err("participant_selection/confirmation_in_request"),
            "{holder}.{field} was accepted from the request"
        );
    }
}

#[test]
fn case_9_no_function_remains_that_a_caller_could_compute_into_admission() {
    // A source-level assertion, as the spec asks: the module that used to mint
    // the token computes no digest at all, and the names are gone.
    let kernel = include_str!("../src/participant_selection.rs");
    for gone in [
        "token_for",
        "confirmed_in",
        "fn digest",
        "psel1",
        "0x1000_0000_01b3",
    ] {
        assert!(!kernel.contains(gone), "`{gone}` is still in the kernel");
    }
    // The one digest in the unit binds a row **only the store can reserve**,
    // which is why recomputing it buys nothing: a caller holding the right
    // digest and no row is refused.
    let root = temp_root("case9");
    let (_, digest) = row_for(TOPIC, &["p1".to_string(), "p2".to_string()]).expect("row");
    assert_eq!(
        digest,
        binding_digest(
            &canonical_members(&["p1".to_string(), "p2".to_string()], MINIMUM,).expect("canonical")
        )
    );
    // (With the gate refused this reads as "nobody looked" rather than "no
    // row"; either way the right digest alone admits nobody, which is the
    // assertion that matters.)
    assert!(dispatch_at(
        "participant-select",
        &start_payload(json!(["p1", "p2"])),
        Some(&root)
    )
    .is_err());
}

#[test]
fn case_10_a_confirm_with_no_lifetime_is_refused_at_confirm_time() {
    let mut payload = start_payload(json!(["p1", "p2"]));
    payload["action"] = json!("confirm");
    // No `lifetime_ms`: refused, not defaulted to a row that never expires.
    assert_eq!(
        dispatch("participant-select", &payload),
        Err("participant_selection/lifetime_absent")
    );
    // Stated: the confirm answers the row to reserve.
    payload["lifetime_ms"] = json!(900_000);
    let answer = dispatch("participant-select", &payload).expect("confirmed");
    assert_eq!(answer["state"], "confirmed");
    assert_eq!(answer["call_list"], json!([]));
}

// ------------------------------------------- the pure half, measured in full

#[test]
fn the_canonical_form_trims_sorts_and_de_duplicates() {
    let members = ["  p2 ".to_string(), "p1".to_string(), "p2".to_string()];
    assert_eq!(
        canonical_members(&members, MINIMUM).expect("canonical"),
        vec!["p1".to_string(), "p2".to_string()]
    );
    // Order is not part of the binding: both orders bind one row.
    let a = ["p1".to_string(), "p2".to_string()];
    let b = ["p2".to_string(), "p1".to_string()];
    assert_eq!(
        binding_digest(&canonical_members(&a, MINIMUM).expect("a")),
        binding_digest(&canonical_members(&b, MINIMUM).expect("b"))
    );
    // One topic, one slot, every time, and it is a legal journal identifier.
    let slot = slot_for_topic(TOPIC);
    assert_eq!(slot, slot_for_topic(TOPIC));
    assert_ne!(slot, slot_for_topic("another topic entirely"));
    assert!(slot.len() <= 64 && !slot.starts_with('.'));
    assert!(slot
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-'));
}

#[test]
fn a_member_id_carrying_the_separator_has_no_canonical_form() {
    // U26-2's shape, in the new design: if `"a\u{1f}b"` were allowed, it would
    // bind the same row as `["a", "b"]` — one confirmed id standing for two
    // participants again. The spec's canonicalisation does not say this, and
    // without it the canonical form is not injective.
    assert_eq!(
        canonical_members(&["a\u{1f}b".to_string(), "c".to_string()], MINIMUM),
        Err(MemberFault::SeparatorInMember)
    );
    let mut payload = start_payload(json!(["a\u{1f}b", "c"]));
    payload["observed"]["authenticated"] = json!(["a\u{1f}b", "c"]);
    assert_eq!(
        dispatch("participant-select", &payload),
        Err("participant_selection/member_not_nameable")
    );
    // Two copies of one person is not two participants: the minimum is counted
    // after de-duplication.
    assert_eq!(
        canonical_members(&["p1".to_string(), " p1 ".to_string()], MINIMUM),
        Err(MemberFault::BelowMinimum)
    );
    assert_eq!(
        dispatch("participant-select", &start_payload(json!(["p1", "p1"]))),
        Err("participant_selection/below_minimum")
    );
}

#[test]
fn the_expiry_judgement_is_pure_and_is_given_both_readings() {
    // One millisecond inside the lifetime, and one past it.
    assert!(!has_expired(1_000, 1_000 + 900_000, 900_000));
    assert!(has_expired(1_000, 1_000 + 900_001, 900_000));
    // A reading that went backwards is not elapsed time: the engine does not
    // trust a clock to be monotonic just because it was promised one.
    assert!(!has_expired(5_000, 1_000, 10));
}
