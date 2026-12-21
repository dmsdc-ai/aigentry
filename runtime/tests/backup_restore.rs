//! G02/G03 kernel acceptance — verification and the operation-state decision.
//!
//! The kernel is pure: these cases supply facts and read a state back. No
//! store, no directory, no file, no path and no process is involved anywhere
//! in this file, and the digests are synthetic fixed strings.

use aigentry_runtime::backup::{
    decide, dispatch, expected, verify, Fact, Intent, Observation, Operation, Request, State,
};
use serde_json::json;

fn d(seed: u8) -> String {
    std::iter::repeat_n(format!("{seed:02x}"), 32).collect()
}

/// A dense v1 shape: no checkpoint, `n` slots.
fn dense(n: u64) -> Observation {
    Observation {
        checkpoint: None,
        slots: n,
        bytes: 100 * n,
        digests: (1..=n).map(|i| d(i as u8)).collect(),
    }
}

/// A compacted v2 shape: a checkpoint and the trailing slots after it.
fn compacted(checkpoint: u64, slots: u64) -> Observation {
    Observation {
        checkpoint: Some(checkpoint),
        slots,
        bytes: 500,
        digests: (checkpoint..=slots).map(|i| d(i as u8)).collect(),
    }
}

#[test]
fn n_the_expected_version_follows_from_the_observed_shape() {
    assert_eq!(expected(&dense(3)).schema_version, 1, "no checkpoint is v1");
    assert_eq!(
        expected(&compacted(2, 4)).schema_version,
        2,
        "a checkpoint is v2"
    );
    // The two compose their checksum over different inputs, so one shape's
    // manifest can never be read as the other's.
    assert_ne!(
        expected(&dense(4)).digest,
        expected(&compacted(2, 4)).digest
    );
}

#[test]
fn n_a_matching_manifest_verifies_and_carries_its_digest() {
    for observed in [dense(3), compacted(2, 5)] {
        let manifest = expected(&observed);
        let state = verify(&observed, &manifest);
        assert_eq!(state.label(), "verified", "{observed:?}");
        assert!(state.verified());
        assert_eq!(
            state,
            State::Verified {
                digest: manifest.digest
            }
        );
    }
}

#[test]
fn x_every_disagreement_is_its_own_refusal() {
    let observed = dense(3);
    let good = expected(&observed);

    let mut version = good.clone();
    version.schema_version = 2;
    let mut slots = good.clone();
    slots.slots = 2;
    let mut bytes = good.clone();
    bytes.bytes = 1;
    let mut digests = good.clone();
    digests.digests[0] = d(9);
    let mut checksum = good.clone();
    checksum.digest = d(7);
    let mut checkpoint = good.clone();
    checkpoint.checkpoint = Some(1);

    for (name, manifest, code) in [
        ("version", version, "schema_version_mismatch"),
        ("checkpoint", checkpoint, "checkpoint_mismatch"),
        ("slots", slots, "slot_count_mismatch"),
        ("bytes", bytes, "byte_count_mismatch"),
        ("digests", digests, "digests_mismatch"),
        ("checksum", checksum, "manifest_checksum_mismatch"),
    ] {
        let state = verify(&observed, &manifest);
        assert_eq!(state.label(), "refused", "{name} was not refused");
        assert!(!state.verified(), "{name} reported a verified result");
        match state {
            State::Refused { reason } => assert_eq!(reason.code(), code, "{name}"),
            other => panic!("{name}: {other:?}"),
        }
    }
}

#[test]
fn x_a_backup_missing_only_its_last_slot_is_refused() {
    // The copy replays perfectly — it is simply one slot short of the
    // manifest that describes it.
    let whole = dense(3);
    let manifest = expected(&whole);
    let short = dense(2);
    let state = verify(&short, &manifest);
    assert_eq!(state.label(), "refused");
    match state {
        State::Refused { reason } => assert_eq!(reason.code(), "slot_count_mismatch"),
        other => panic!("{other:?}"),
    }
}

#[test]
fn r_a_stop_before_publication_is_a_cancellation_not_a_backup() {
    let state = decide(&Request {
        operation: Operation::Backup,
        intent: Intent::Fresh,
        stopped_before_publish: Fact::Yes,
        stopped_after_publish: Fact::No,
        destination_unusable: Fact::No,
        destination_occupied: Fact::No,
        source: Some(dense(2)),
        target: None,
    });
    assert_eq!(state, State::Cancelled);
    assert!(!state.verified(), "a stop is never a complete backup");
}

#[test]
fn r_a_publication_without_an_answer_is_decided_by_comparison() {
    // CHANGED in G23b: comparing is what a *recovery confirmation* does, and
    // only it; a fresh request never compares. `completed` here means the
    // target is verified equal to the source now.
    let source = dense(3);
    // The target matches: the interrupted run did finish.
    let same = decide(&Request {
        operation: Operation::Backup,
        intent: Intent::RecoveryConfirmation,
        stopped_before_publish: Fact::Yes,
        stopped_after_publish: Fact::No,
        destination_unusable: Fact::No,
        destination_occupied: Fact::No,
        source: Some(source.clone()),
        target: Some(source.clone()),
    });
    assert_eq!(same.label(), "completed");
    assert!(same.verified());

    // One slot short: incomplete, and a person decides.
    let short = decide(&Request {
        operation: Operation::Backup,
        intent: Intent::RecoveryConfirmation,
        stopped_before_publish: Fact::No,
        stopped_after_publish: Fact::No,
        destination_unusable: Fact::No,
        destination_occupied: Fact::No,
        source: Some(source.clone()),
        target: Some(dense(2)),
    });
    assert_eq!(short.label(), "confirmation-needed");
    assert!(!short.verified());

    // Same shape, different content: divergent, and never overwritten here.
    let mut divergent = source.clone();
    divergent.digests[1] = d(200);
    let differs = decide(&Request {
        operation: Operation::Backup,
        intent: Intent::RecoveryConfirmation,
        stopped_before_publish: Fact::No,
        stopped_after_publish: Fact::No,
        destination_unusable: Fact::No,
        destination_occupied: Fact::No,
        source: Some(source),
        target: Some(divergent),
    });
    match differs {
        State::ConfirmationNeeded { reason } => {
            assert_eq!(reason.code(), "target_differs_from_source")
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn x_an_occupied_destination_or_an_unverifiable_source_refuses() {
    let occupied = decide(&Request {
        operation: Operation::Backup,
        intent: Intent::Fresh,
        stopped_before_publish: Fact::No,
        stopped_after_publish: Fact::No,
        destination_unusable: Fact::No,
        destination_occupied: Fact::Yes,
        source: Some(dense(1)),
        target: None,
    });
    match occupied {
        State::Refused { reason } => assert_eq!(reason.code(), "destination_not_empty"),
        other => panic!("{other:?}"),
    }

    let unreadable = decide(&Request {
        operation: Operation::Backup,
        intent: Intent::Fresh,
        stopped_before_publish: Fact::No,
        stopped_after_publish: Fact::No,
        destination_unusable: Fact::No,
        destination_occupied: Fact::No,
        source: None,
        target: None,
    });
    match unreadable {
        State::Refused { reason } => assert_eq!(reason.code(), "source_unverifiable"),
        other => panic!("{other:?}"),
    }
}

#[test]
fn b_the_route_answers_facts_and_never_a_path() {
    let observed = dense(2);
    let manifest = expected(&observed);
    let payload = json!({
        "source": {
            "checkpoint": null,
            "slots": observed.slots,
            "bytes": observed.bytes,
            "digests": observed.digests
        },
        "manifest": {
            "schemaVersion": manifest.schema_version,
            "slots": manifest.slots,
            "bytes": manifest.bytes,
            "checkpoint": null,
            "digests": manifest.digests,
            "digest": manifest.digest
        },
        "intent": "fresh",
        // All four adverse facts, stated. This case used to send none of them
        // and still be answered `verified`; an unstated adverse fact is now
        // refused by name, so a caller that means "none of these happened"
        // says so.
        "stoppedBeforePublish": false,
        "stoppedAfterPublish": false,
        "destinationUnusable": false,
        "destinationOccupied": false,
        // A path handed in anyway is simply not a field this route reads.
        "directory": "/Users/someone/private/store"
    });
    let answer = aigentry_runtime::route("backup-state", &payload).expect("a routed answer");
    assert_eq!(answer["state"], json!("verified"));
    assert_eq!(answer["verified"], json!(true));
    let text = answer.to_string();
    for leak in ["Users", "someone", "private", "/"] {
        assert!(!text.contains(leak), "the answer leaked {leak}: {text}");
    }

    // A malformed fact is a refusal category, never a guess.
    let bad = json!({ "intent": "fresh", "source": { "slots": "three" } });
    assert!(aigentry_runtime::route("backup-state", &bad).is_ok());
    let empty = aigentry_runtime::route("backup-state", &json!([]));
    assert_eq!(empty, Err("backup/malformed-request"));

    // B1: the intent is closed and required. Neither absence nor a plausible
    // invention is read as a confirmation.
    for payload in [
        json!({ "source": { "checkpoint": null, "slots": 0, "bytes": 0, "digests": [] } }),
        json!({ "intent": "confirm", "source": null }),
        json!({ "intent": true, "source": null }),
    ] {
        assert_eq!(
            aigentry_runtime::route("backup-state", &payload),
            Err("backup/intent-malformed"),
            "{payload}"
        );
    }
}

#[test]
fn b1_a_fresh_request_against_an_occupied_destination_never_compares() {
    let source = dense(3);
    // The destination holds a store byte-identical to the source, built
    // elsewhere. A fresh request refuses on that fact alone.
    let state = decide(&Request {
        operation: Operation::Backup,
        intent: Intent::Fresh,
        stopped_before_publish: Fact::No,
        stopped_after_publish: Fact::No,
        destination_unusable: Fact::No,
        destination_occupied: Fact::Yes,
        source: Some(source.clone()),
        target: Some(source.clone()),
    });
    match state {
        State::Refused { reason } => assert_eq!(reason.code(), "destination_not_empty"),
        other => panic!("a request that copied nothing answered {other:?}"),
    }
    assert!(
        !decide(&Request {
            operation: Operation::Restore,
            intent: Intent::Fresh,
            stopped_before_publish: Fact::No,
            stopped_after_publish: Fact::No,
            destination_unusable: Fact::No,
            destination_occupied: Fact::No,
            source: Some(source.clone()),
            target: Some(source.clone()),
        })
        .verified(),
        "a restore is refused on the same fact"
    );

    // The same two sides, asked as a recovery confirmation, do compare.
    let confirmed = decide(&Request {
        operation: Operation::Backup,
        intent: Intent::RecoveryConfirmation,
        stopped_before_publish: Fact::No,
        stopped_after_publish: Fact::No,
        destination_unusable: Fact::No,
        destination_occupied: Fact::Yes,
        source: Some(source.clone()),
        target: Some(source),
    });
    assert_eq!(confirmed.label(), "completed");
    assert!(confirmed.verified());
}

#[test]
fn fix1_and_fix2_have_their_own_answers() {
    let source = dense(2);
    let base = Request {
        operation: Operation::Backup,
        intent: Intent::Fresh,
        stopped_before_publish: Fact::No,
        stopped_after_publish: Fact::No,
        destination_unusable: Fact::No,
        destination_occupied: Fact::No,
        source: Some(source.clone()),
        target: None,
    };

    // Fix 1: a destination that could not be created or written is not a
    // source problem.
    let unusable = decide(&Request {
        destination_unusable: Fact::Yes,
        ..base.clone()
    });
    match unusable {
        State::Refused { reason } => assert_eq!(reason.code(), "destination_unusable"),
        other => panic!("{other:?}"),
    }

    // Fix 2: a stop after publish is neither cancelled nor a finish, even when
    // the published target matches the source exactly.
    let after = decide(&Request {
        intent: Intent::RecoveryConfirmation,
        stopped_after_publish: Fact::Yes,
        target: Some(source.clone()),
        ..base.clone()
    });
    assert_eq!(after.label(), "confirmation-needed");
    assert!(!after.verified());
    match after {
        State::ConfirmationNeeded { reason } => {
            assert_eq!(reason.code(), "stopped_after_publish")
        }
        other => panic!("{other:?}"),
    }

    // And a confirmation where nothing was published invents nothing.
    let nothing = decide(&Request {
        intent: Intent::RecoveryConfirmation,
        ..base
    });
    match nothing {
        State::Refused { reason } => assert_eq!(reason.code(), "nothing_to_confirm"),
        other => panic!("{other:?}"),
    }
}

// ----------- Sweep1 backup.rs:434, :448-451 — four adverse facts -----------

/// The payload the adapter sends for a fresh backup whose source verified.
/// `flags` is spliced in so a case can omit one, or send something that is not
/// a boolean at all.
fn state_payload(flags: serde_json::Value) -> serde_json::Value {
    let source = dense(2);
    let manifest = expected(&source);
    let mut map = serde_json::Map::new();
    map.insert("operation".into(), json!("backup"));
    map.insert("intent".into(), json!("fresh"));
    map.insert(
        "source".into(),
        json!({
            "checkpoint": source.checkpoint,
            "slots": source.slots,
            "bytes": source.bytes,
            "digests": source.digests,
        }),
    );
    map.insert(
        "manifest".into(),
        json!({
            "schemaVersion": manifest.schema_version,
            "slots": manifest.slots,
            "bytes": manifest.bytes,
            "checkpoint": manifest.checkpoint,
            "digests": manifest.digests,
            "digest": manifest.digest,
        }),
    );
    for (key, value) in flags.as_object().expect("an object of flags") {
        map.insert(key.clone(), value.clone());
    }
    serde_json::Value::Object(map)
}

const ADVERSE: [&str; 4] = [
    "stoppedBeforePublish",
    "stoppedAfterPublish",
    "destinationUnusable",
    "destinationOccupied",
];

/// All four adverse facts, every one of them explicitly false.
fn all_false() -> serde_json::Value {
    let mut map = serde_json::Map::new();
    for key in ADVERSE {
        map.insert(key.to_string(), json!(false));
    }
    serde_json::Value::Object(map)
}

/// The Red. Each of the four adverse facts defaults to benign when it is
/// missing: `map.get(key).and_then(as_bool).unwrap_or(false)` reads "nobody
/// said" as "it did not happen", so a payload that simply leaves one out gets a
/// **go** answer and the refusal that fact exists to raise never fires.
///
/// Missing is not observed. The decision that rests on it is refused by name.
#[test]
fn adverse_a_missing_adverse_fact_is_not_observed_and_never_a_go_answer() {
    for omitted in ADVERSE {
        let mut flags = all_false();
        flags.as_object_mut().unwrap().remove(omitted);
        let answer = dispatch(&state_payload(flags)).expect("a decision");
        assert_eq!(
            answer["state"], "refused",
            "{omitted} was missing and the request was still answered \
             {:?} — a go answer over a fact nobody stated",
            answer["state"]
        );
        assert_eq!(
            answer["reason"], "adverse_fact_not_observed",
            "and the refusal names why, for {omitted}"
        );
    }
}

/// The second half: a value that is not a boolean is **malformed**, not false.
/// The string `"true"` is the obvious trap — it is truthy to a reader and
/// `None` to `as_bool`, so it used to land on the benign default and say "this
/// did not happen" about a fact whose sender believed it did.
#[test]
fn adverse_a_non_boolean_adverse_fact_is_malformed_and_refused() {
    for key in ADVERSE {
        for bad in [
            json!("true"),
            json!("false"),
            json!(1),
            json!(0),
            json!(null),
        ] {
            let mut flags = all_false();
            flags
                .as_object_mut()
                .unwrap()
                .insert(key.to_string(), bad.clone());
            assert_eq!(
                dispatch(&state_payload(flags)),
                Err("backup/adverse-fact-malformed"),
                "{key} = {bad} was not refused as malformed"
            );
        }
    }
}

/// And the honest payload — all four stated, all four false — still gets its
/// answer, so the rule above costs a correct caller nothing.
#[test]
fn adverse_all_four_stated_false_is_still_verified() {
    let answer = dispatch(&state_payload(all_false())).expect("a decision");
    assert_eq!(answer["state"], "verified");
}
