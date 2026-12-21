//! G07 first half — the decision layer for a downgrade that keeps the records
//! written after the point it returns to.
//!
//! **Classification: every case here is a specified-contract case, not a
//! characterization.** There is no existing downgrade feature to measure
//! against — `G.md:159` says so itself (`기존 다운그레이드 기능은 N/A`) — so
//! these were taken Red against a recorded permissive stub that answers "plan"
//! to everything, and none of them observes a wrong answer from an existing
//! module. The characterization of what the existing modules *do* preserve is
//! in `acceptance/downgrade-plan.test.mjs`, against the real store and backup
//! modules.
//!
//! Everything is synthetic and in-memory: no store, no path, no reader. The
//! capability lists in particular are **invented** — the spec states that the
//! capability data of real older readers is not in the inputs, and this cut
//! does not pretend otherwise.

use aigentry_runtime::downgrade_plan::{
    decide, dispatch, AfterReference, Capabilities, Decision, Facts, Format, Impossible, Observed,
    Preserved, Step,
};
use serde_json::json;

fn capable() -> Capabilities {
    Capabilities {
        layouts: vec![1, 2],
        reads_checkpoints: true,
        reads_delta: true,
        reads_unknown_fields: true,
        reverse_conversion_proven: false,
    }
}

fn verified_copy(slots: u64) -> Preserved {
    Preserved {
        verdict: "verified".to_string(),
        matches: true,
        slots,
    }
}

/// A store of `slots` slots, compacted through `checkpoint`, with every fact
/// observed and a verified copy of the whole of it.
fn facts(slots: u64, checkpoint: Option<u64>, reference: u64) -> Facts {
    Facts {
        format: Format {
            layout: Observed::Present(1),
            checkpoint_through: match checkpoint {
                Some(through) => Observed::Present(through),
                None => Observed::Absent,
            },
            slots: Observed::Present(slots),
            delta_present: Observed::Present(false),
            unknown_fields_present: Observed::Present(false),
        },
        target: Observed::Present(capable()),
        reference_point: Observed::Present(reference),
        preserved: Observed::Present(verified_copy(slots)),
        writers_stopped: Observed::Present(true),
        explicit_choice: Observed::Present(true),
        cancelled: Observed::Present(false),
    }
}

/// G07-N. The target states it reads this format and a verified copy of the
/// whole current state exists: the answer is a plan that builds a **separate**
/// candidate, leaves the original where it is, and stops short of the switch.
#[test]
fn g07_n_a_stated_capability_and_a_verified_copy_yield_a_separate_candidate_plan() {
    match decide(&facts(9, Some(4), 9)) {
        Decision::Plan {
            steps,
            after_reference,
            candidate,
            preserved_reference,
        } => {
            assert_eq!(
                steps,
                vec![
                    Step::PreserveWholeCurrentState,
                    Step::VerifyTargetCapability,
                    Step::BuildSeparateCandidate,
                    Step::ConfirmOldReaderFitness,
                    Step::AwaitApprovedSwitchDeviceNotBuilt,
                ],
                "the spec's order, ending before a switch device that is not built"
            );
            assert_eq!(after_reference.total, 0, "nothing is after the head itself");
            assert_ne!(candidate, preserved_reference, "two separate references");
        }
        other => panic!("expected a plan, got {other:?}"),
    }
}

/// And the plan is not a licence: there is no step that deletes, renumbers or
/// merges anything, and none that switches the active store.
#[test]
fn g07_n_a_plan_can_say_nothing_about_deleting_or_switching() {
    let Decision::Plan { steps, .. } = decide(&facts(9, Some(4), 9)) else {
        panic!("expected a plan");
    };
    for step in &steps {
        let code = step.code();
        for forbidden in ["delete", "renumber", "merge", "activate", "switch-to"] {
            assert!(
                !code.contains(forbidden),
                "a plan step may not say {forbidden:?}: {code}"
            );
        }
    }
    assert!(
        steps.contains(&Step::AwaitApprovedSwitchDeviceNotBuilt),
        "the plan says where it stops, rather than trailing off"
    );
}

/// G07-B. The records written after the reference point are everything written
/// since. Some of them were folded into the checkpoint when the store
/// compacted, and the physical tail is only the rest — reporting the tail as
/// the whole of them is the loss this case exists to prevent.
#[test]
fn g07_b_records_folded_into_the_checkpoint_are_counted_with_the_tail() {
    let Decision::Plan {
        after_reference, ..
    } = decide(&facts(9, Some(6), 2))
    else {
        panic!("expected a plan");
    };
    assert_eq!(
        after_reference,
        AfterReference {
            total: 7,
            in_checkpoint: 4,
            in_tail: 3,
        },
        "slots 3..6 are inside the checkpoint and 7..9 are the tail"
    );
    assert!(
        after_reference.total > after_reference.in_tail,
        "the tail alone is not the whole of the later records"
    );
}

/// The other half of G07-B: a checkpoint nobody looked at is **undetermined**,
/// never an absent one. If "not observed" collapsed into "no checkpoint", the
/// count above would silently become the tail alone — which is exactly the
/// mistake, arrived at by a different road.
#[test]
fn g07_b_a_checkpoint_nobody_observed_is_undetermined_not_an_empty_one() {
    let mut f = facts(9, Some(6), 2);
    f.format.checkpoint_through = Observed::NotObserved;
    match decide(&f) {
        Decision::BlockedUndetermined { missing } => assert!(
            missing.contains("checkpoint"),
            "the missing fact is named: {missing}"
        ),
        other => panic!("expected undetermined, got {other:?}"),
    }
}

/// G07-X. The target says it cannot read checkpoints and nothing proves a
/// reverse conversion is lossless: blocked, and the current store stays active.
#[test]
fn g07_x_a_target_that_cannot_read_checkpoints_is_blocked_and_the_store_stays() {
    let mut f = facts(9, Some(6), 9);
    f.target = Observed::Present(Capabilities {
        reads_checkpoints: false,
        ..capable()
    });
    assert_eq!(
        decide(&f),
        Decision::BlockedLosslessImpossible {
            reason: Impossible::CheckpointNotReadable
        }
    );
    let rendered = dispatch(&json!({ "facts": wire(&f) })).expect("a decision");
    assert_eq!(rendered["currentStoreStaysActive"], json!(true));
    assert_eq!(rendered["decision"], json!("blocked-lossless-impossible"));
}

/// And the only thing that unblocks it is the proof itself — not the absence of
/// a checkpoint being wished for, and not a bigger capability list.
#[test]
fn g07_x_only_a_proven_reverse_conversion_unblocks_a_checkpoint() {
    let mut f = facts(9, Some(6), 9);
    f.target = Observed::Present(Capabilities {
        reads_checkpoints: false,
        layouts: vec![1, 2, 3, 4, 5],
        ..capable()
    });
    assert!(matches!(
        decide(&f),
        Decision::BlockedLosslessImpossible { .. }
    ));
    f.target = Observed::Present(Capabilities {
        reads_checkpoints: false,
        reverse_conversion_proven: true,
        ..capable()
    });
    assert!(
        matches!(decide(&f), Decision::Plan { .. }),
        "a proven reverse conversion is the stated precondition, and the only one"
    );
}

/// A target that never stated anything is undetermined, never assumed capable.
/// The spec is explicit that this data is not in the inputs.
#[test]
fn g07_x_a_target_that_stated_nothing_is_undetermined_not_assumed_capable() {
    let mut f = facts(9, Some(6), 9);
    f.target = Observed::NotObserved;
    match decide(&f) {
        Decision::BlockedUndetermined { missing } => {
            assert!(missing.contains("capabilit"), "{missing}")
        }
        other => panic!("expected undetermined, got {other:?}"),
    }
}

/// Render facts the way the adapter does, so the wire cases exercise the same
/// three-state encoding the adapter sends.
fn wire(f: &Facts) -> serde_json::Value {
    fn u(o: &Observed<u64>) -> serde_json::Value {
        match o {
            Observed::Present(v) => json!({ "observed": true, "value": v }),
            Observed::Absent => json!({ "observed": true, "value": null }),
            Observed::NotObserved => json!({ "observed": false }),
        }
    }
    fn b(o: &Observed<bool>) -> serde_json::Value {
        match o {
            Observed::Present(v) => json!({ "observed": true, "value": v }),
            Observed::Absent => json!({ "observed": true, "value": null }),
            Observed::NotObserved => json!({ "observed": false }),
        }
    }
    let target = match &f.target {
        Observed::Present(c) => json!({ "observed": true, "value": {
            "layouts": c.layouts,
            "readsCheckpoints": c.reads_checkpoints,
            "readsDelta": c.reads_delta,
            "readsUnknownFields": c.reads_unknown_fields,
            "reverseConversionProven": c.reverse_conversion_proven,
        }}),
        Observed::Absent => json!({ "observed": true, "value": null }),
        Observed::NotObserved => json!({ "observed": false }),
    };
    let preserved = match &f.preserved {
        Observed::Present(p) => json!({ "observed": true, "value": {
            "verdict": p.verdict, "matches": p.matches, "slots": p.slots,
        }}),
        Observed::Absent => json!({ "observed": true, "value": null }),
        Observed::NotObserved => json!({ "observed": false }),
    };
    json!({
        "format": {
            "layout": u(&f.format.layout),
            "checkpointThrough": u(&f.format.checkpoint_through),
            "slots": u(&f.format.slots),
            "deltaPresent": b(&f.format.delta_present),
            "unknownFieldsPresent": b(&f.format.unknown_fields_present),
        },
        "target": target,
        "referencePoint": u(&f.reference_point),
        "preserved": preserved,
        "writersStopped": b(&f.writers_stopped),
        "explicitChoice": b(&f.explicit_choice),
        "cancelled": b(&f.cancelled),
    })
}

/// G07-R. A cancel recorded before the switch ends it: the active reference and
/// the preserved copy stay as they are, and nothing switches by itself.
#[test]
fn g07_r_a_cancel_before_the_switch_keeps_the_active_reference_and_the_copy() {
    let mut f = facts(9, Some(6), 9);
    f.cancelled = Observed::Present(true);
    assert_eq!(decide(&f), Decision::Cancelled);
    let rendered = dispatch(&json!({ "facts": wire(&f) })).expect("a decision");
    assert_eq!(rendered["decision"], json!("cancelled"));
    assert_eq!(rendered["currentStoreStaysActive"], json!(true));
    assert_eq!(rendered["preservedCopyUnchanged"], json!(true));
}

/// And a cancel is answered even where the downgrade would otherwise be
/// blocked: "it was called off" and "it was impossible" are different answers,
/// and the second would invite a retry the user did not ask for.
#[test]
fn g07_r_a_cancel_is_not_reported_as_a_block() {
    let mut f = facts(9, Some(6), 9);
    f.target = Observed::Present(Capabilities {
        reads_checkpoints: false,
        ..capable()
    });
    f.cancelled = Observed::Present(true);
    assert_eq!(decide(&f), Decision::Cancelled);
}

/// A past backup is never activated without the user's explicit choice: where
/// records exist after the reference point, silence blocks.
#[test]
fn g07_a_past_reference_point_needs_the_users_explicit_choice() {
    let mut f = facts(9, Some(6), 2);
    for silence in [Observed::Present(false), Observed::Absent] {
        f.explicit_choice = silence;
        assert_eq!(
            decide(&f),
            Decision::BlockedNeedsExplicitChoice,
            "later records exist, so going back is the user's call"
        );
    }
    f.explicit_choice = Observed::NotObserved;
    assert!(
        matches!(decide(&f), Decision::BlockedUndetermined { .. }),
        "and nobody having asked is a different answer again"
    );
}

/// An unverified preserved copy blocks before any capability is considered: it
/// is the copy that everything else would be risking.
#[test]
fn g07_an_unverified_preserved_copy_blocks_before_anything_else() {
    let mut f = facts(9, Some(6), 9);
    for copy in [
        Preserved {
            verdict: "refused".to_string(),
            matches: true,
            slots: 9,
        },
        Preserved {
            verdict: "verified".to_string(),
            matches: false,
            slots: 9,
        },
        // Verified, but of less than the whole current state.
        Preserved {
            verdict: "verified".to_string(),
            matches: true,
            slots: 8,
        },
    ] {
        f.preserved = Observed::Present(copy);
        assert_eq!(
            decide(&f),
            Decision::BlockedLosslessImpossible {
                reason: Impossible::PreservedCopyNotVerified
            }
        );
    }
    f.preserved = Observed::NotObserved;
    assert!(matches!(decide(&f), Decision::BlockedUndetermined { .. }));
}

/// Writers that are not yet stopped are not a blocker — stopping them is the
/// plan's first step, as the spec's transition order has it.
#[test]
fn g07_writers_still_running_become_the_plans_first_step() {
    let mut f = facts(9, Some(4), 9);
    f.writers_stopped = Observed::Present(false);
    let Decision::Plan { steps, .. } = decide(&f) else {
        panic!("expected a plan");
    };
    assert_eq!(steps.first(), Some(&Step::StopWriters));
    f.writers_stopped = Observed::NotObserved;
    assert!(
        matches!(decide(&f), Decision::BlockedUndetermined { .. }),
        "but nobody having checked is undetermined"
    );
}

/// The wire keeps the three states apart, and a malformed request is refused
/// rather than defaulted.
#[test]
fn g07_the_wire_keeps_not_observed_apart_from_absent() {
    let f = facts(9, Some(6), 2);
    let ok = dispatch(&json!({ "facts": wire(&f) })).expect("a decision");
    assert_eq!(ok["decision"], json!("plan"));
    assert_eq!(ok["afterReference"]["inCheckpoint"], json!(4));
    assert_eq!(ok["afterReference"]["inTail"], json!(3));
    assert_eq!(ok["switchesActiveStore"], json!(false));

    let mut body = wire(&f);
    body["format"]["checkpointThrough"] = json!({ "observed": false });
    let unobserved = dispatch(&json!({ "facts": body })).expect("a decision");
    assert_eq!(unobserved["decision"], json!("blocked-undetermined"));

    assert_eq!(dispatch(&json!([])), Err("downgrade/not-an-object"));
    assert_eq!(dispatch(&json!({})), Err("downgrade/malformed-request"));
    let mut broken = wire(&f);
    broken["format"]["slots"] = json!(9);
    assert_eq!(
        dispatch(&json!({ "facts": broken })),
        Err("downgrade/facts-malformed"),
        "a bare value is not an observation and is not guessed to be one"
    );
}
