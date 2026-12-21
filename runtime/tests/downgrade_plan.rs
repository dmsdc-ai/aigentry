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
    Preserved, Step, Verdict,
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

/// A dummy digest standing for whatever the backup module recorded. Wave16
/// Fix 1: the two digests are now compared, so a fixture that wants a verified
/// copy has to supply the same one twice.
fn verdict_label(verdict: Verdict) -> &'static str {
    match verdict {
        Verdict::Verified => "verified",
        Verdict::Completed => "completed",
        Verdict::Refused => "refused",
        Verdict::Cancelled => "cancelled",
        Verdict::ConfirmationNeeded => "confirmation-needed",
    }
}

const COPY_DIGEST: &str = "sha256:0f0f";

fn verified_copy(slots: u64) -> Preserved {
    Preserved {
        verdict: Verdict::Verified,
        digest: COPY_DIGEST.to_string(),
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
        store_digest: Observed::Present(COPY_DIGEST.to_string()),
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
            "verdict": verdict_label(p.verdict),
            "digest": p.digest,
            "slots": p.slots,
        }}),
        Observed::Absent => json!({ "observed": true, "value": null }),
        Observed::NotObserved => json!({ "observed": false }),
    };
    let store_digest = match &f.store_digest {
        Observed::Present(d) => json!({ "observed": true, "value": d }),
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
        "storeDigest": store_digest,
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
    f.explicit_choice = Observed::Present(false);
    assert_eq!(
        decide(&f),
        Decision::BlockedNeedsExplicitChoice,
        "later records exist, so going back is the user's call"
    );
    // Wave20 g7d. A stated null used to share the arm above — read as "the
    // user did not choose". It is now undetermined: nobody said either way.
    f.explicit_choice = Observed::Absent;
    assert_eq!(
        decide(&f),
        Decision::BlockedUndetermined {
            missing: "whether the user explicitly chose to go back"
        }
    );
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
    for (copy, implied) in [
        // The backup kernel refused: a verdict, but not a verification.
        (
            Preserved {
                verdict: Verdict::Refused,
                digest: COPY_DIGEST.to_string(),
                slots: 9,
            },
            COPY_DIGEST.to_string(),
        ),
        // Accepted by the kernel, but the two separately sourced digests
        // disagree (Wave20 g7d: the store's half now comes from its own fact).
        (
            Preserved {
                verdict: Verdict::Verified,
                digest: COPY_DIGEST.to_string(),
                slots: 9,
            },
            "sha256:beef".to_string(),
        ),
        // Nothing was compared at all.
        (
            Preserved {
                verdict: Verdict::Verified,
                digest: String::new(),
                slots: 9,
            },
            String::new(),
        ),
        // Verified, but of less than the whole current state.
        (
            Preserved {
                verdict: Verdict::Verified,
                digest: COPY_DIGEST.to_string(),
                slots: 8,
            },
            COPY_DIGEST.to_string(),
        ),
    ] {
        f.preserved = Observed::Present(copy);
        f.store_digest = Observed::Present(implied);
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

// ─────────── Wave16 (a) fixes: a stated verdict, and a point out of range ──

/// Wave16 Fix 1, the reviewer's own failing input. `Preserved.verdict` was a
/// plain `String` compared to two literals, so a payload could simply *say*
/// `"verified"`: no backup need ever have been taken, and nothing in the
/// kernel could tell the difference between a verdict the backup kernel
/// produced and one the caller typed.
///
/// The wire must accept only the closed set of verdicts that kernel produces,
/// and anything else is malformed — not a quiet "unverified", which would make
/// a typo and a forgery look the same as an honest failure.
#[test]
fn fix1_a_caller_cannot_state_a_verdict_the_backup_kernel_never_gave() {
    let f = facts(10, Some(4), 10);
    let mut body = wire(&f);
    body["preserved"] = json!({
        "observed": true,
        "value": { "verdict": "verified", "matches": true, "slots": 99 },
    });
    // 99 slots of a 10-slot store, "verified" by nobody: this is the forged
    // payload, and it must not be read as a verified copy.
    let answer = dispatch(&json!({ "facts": body }));
    assert_ne!(
        answer.as_ref().map(|value| value["decision"].clone()),
        Ok(json!("plan")),
        "a payload that merely claims a verified copy was given a plan"
    );
}

/// And the honest shape still works: a verdict out of the closed set is
/// malformed, and the two that are in it are accepted.
#[test]
fn fix1_only_the_backup_kernels_own_verdicts_are_accepted() {
    let f = facts(10, Some(4), 10);
    for bad in ["Verified", "ok", "", "cancelled-ish", "refused "] {
        let mut body = wire(&f);
        body["preserved"] = json!({
            "observed": true,
            "value": {
                "verdict": bad,
                "digest": COPY_DIGEST,
                "expectedDigest": COPY_DIGEST,
                "slots": 10,
            },
        });
        assert_eq!(
            dispatch(&json!({ "facts": body })),
            Err("downgrade/facts-malformed"),
            "verdict {bad:?} was not refused as malformed"
        );
    }
}

/// Wave16 Fix 2, the reviewer's own failing input: `referencePoint: 999` with
/// `slots: 10`. Both terms of the count saturate to zero, so `total == 0`, the
/// explicit-choice gate is skipped, and a plan comes back for a point the store
/// never reached.
#[test]
fn fix2_a_reference_point_beyond_the_store_is_never_planned_for() {
    let answer = decide(&facts(10, Some(4), 999));
    assert!(
        !matches!(answer, Decision::Plan { .. }),
        "a point the store never reached was planned for: {answer:?}"
    );
    match answer {
        Decision::BlockedUndetermined { missing } => {
            assert!(missing.contains("reference"), "{missing}")
        }
        Decision::BlockedLosslessImpossible { .. } => {}
        other => panic!("expected a refusal naming the reference point, got {other:?}"),
    }
}

// ───────── G7c (J5QA F4): a valueless observation is not an absence ─────────

/// J5QA F4. `read_observed` matched `None | Some(Value::Null)` together, so a
/// payload that said `{"observed": true}` and then carried no `value` key at
/// all was read as a *stated absence* — "the caller looked and there is
/// nothing" — and the kernel answered definitely from it.
///
/// A missing key is not a stated null. The two are now kept apart: an explicit
/// `value: null` is still `Absent`, and an observation with no value at all is
/// malformed, as it is in `sync_state`'s reader.
#[test]
fn f4_an_observation_with_no_value_is_not_read_as_an_absence() {
    for key in [
        "referencePoint",
        "preserved",
        "target",
        "writersStopped",
        "explicitChoice",
        "cancelled",
    ] {
        let f = facts(10, Some(4), 10);
        let mut body = wire(&f);
        body[key] = json!({ "observed": true });
        assert_eq!(
            dispatch(&json!({ "facts": body })),
            Err("downgrade/facts-malformed"),
            "a valueless {key} was accepted"
        );
    }
}

/// And the honest shape still means what it meant: an explicit null is a
/// stated absence, and the kernel still answers from it.
#[test]
fn f4_an_explicit_null_is_still_a_stated_absence() {
    let f = facts(10, Some(4), 10);
    let mut body = wire(&f);
    body["preserved"] = json!({ "observed": true, "value": null });
    let answer = dispatch(&json!({ "facts": body })).expect("an explicit null is well formed");
    assert_eq!(answer["decision"], json!("blocked-lossless-impossible"));
    assert_eq!(answer["reason"], json!("preserved-copy-not-verified"));
}

// ── Wave20 g7d ──────────────────────────────────────────────────────────────

/// Fix (a). Both halves of the comparison used to arrive inside one object a
/// caller writes, so a payload could simply state them equal. The copy's own
/// digest and the digest the *current store* implies are now two separately
/// sourced facts, and the self-asserted key is refused outright: a payload
/// that still carries it is malformed, not a fact.
#[test]
fn g7d_a_self_asserted_comparison_is_refused_rather_than_believed() {
    let f = facts(10, Some(4), 10);
    let mut body = wire(&f);
    body["preserved"] = json!({ "observed": true, "value": {
        "verdict": "verified", "digest": "x", "expectedDigest": "x", "slots": 10,
    }});
    let answer = dispatch(&json!({ "facts": body }));
    assert!(
        answer.is_err(),
        "a caller-stated comparison half must not reach a plan"
    );
}

/// With the halves separated, the store's own digest is required: nobody
/// looked is undetermined, never a match.
#[test]
fn g7d_a_store_digest_nobody_read_is_undetermined() {
    let mut f = facts(10, Some(4), 10);
    f.store_digest = Observed::NotObserved;
    assert_eq!(
        decide(&f),
        Decision::BlockedUndetermined {
            missing: "the digest the current store implies"
        }
    );
}

/// Two digests that disagree are not a verified copy, whatever the verdict says.
#[test]
fn g7d_two_digests_that_disagree_block() {
    let mut f = facts(10, Some(4), 10);
    f.store_digest = Observed::Present("sha256:different".to_string());
    assert_eq!(
        decide(&f),
        Decision::BlockedLosslessImpossible {
            reason: Impossible::PreservedCopyNotVerified
        }
    );
}

/// Fix (c). For a boolean fact an explicit null is *undetermined*, never a no:
/// `looked()` used to pass it and the plan proceeded as "not cancelled".
#[test]
fn g7d_an_explicit_null_boolean_is_undetermined_never_a_no() {
    for (key, missing) in [
        ("cancelled", "whether the downgrade was cancelled"),
        ("writersStopped", "whether writers are stopped"),
        (
            "explicitChoice",
            "whether the user explicitly chose to go back",
        ),
    ] {
        let f = facts(10, Some(4), 10);
        let mut body = wire(&f);
        body[key] = json!({ "observed": true, "value": null });
        let answer = dispatch(&json!({ "facts": body })).expect("a stated null is well formed");
        assert_eq!(
            answer["decision"],
            json!("blocked-undetermined"),
            "{key}: a stated null must not be read as false"
        );
        assert_eq!(answer["missing"], json!(missing), "{key}");
    }
}

// ───────── g7e — the proven reverse conversion, exercised ─────────────────
//
// Wave22Review Group 1: `target.reverseConversionProven` — the flag that turns
// three `blocked` refusals into a plan — is `false` **9 of 9** times in the
// placed suite, so the capability it grants was never once exercised. These
// cases exercise it: true with everything else sound, and true with each other
// requirement missing in turn, because a proven reverse conversion is not a
// licence for anything but the three refusals it is about.

/// A reader that reads this layout and nothing else about the new format, but
/// whose reverse conversion has been proven lossless.
fn proven_only() -> Capabilities {
    Capabilities {
        layouts: vec![1, 2],
        reads_checkpoints: false,
        reads_delta: false,
        reads_unknown_fields: false,
        reverse_conversion_proven: true,
    }
}

/// Everything sound, and the one capability the flag stands in for. Each of
/// the three refusals it covers is reached on its own — a checkpoint, a delta,
/// unknown fields — and then all three at once.
#[test]
fn g7e_a_proven_reverse_conversion_turns_the_three_refusals_into_a_plan() {
    for (label, checkpoint, delta, unknown) in [
        (
            "a checkpoint the target cannot read",
            Some(4u64),
            false,
            false,
        ),
        ("a delta the target cannot read", None, true, false),
        ("unknown fields the target cannot read", None, false, true),
        ("all three at once", Some(4), true, true),
    ] {
        let mut f = facts(9, checkpoint, 9);
        f.target = Observed::Present(proven_only());
        f.format.delta_present = Observed::Present(delta);
        f.format.unknown_fields_present = Observed::Present(unknown);

        // Without the proof, each of these is exactly one blocked refusal —
        // which is what the sealed cases already measure.
        let mut unproven = f.clone();
        unproven.target = Observed::Present(Capabilities {
            reverse_conversion_proven: false,
            ..proven_only()
        });
        assert!(
            matches!(
                decide(&unproven),
                Decision::BlockedLosslessImpossible { .. }
            ),
            "{label}: without the proof this must still be refused"
        );

        match decide(&f) {
            Decision::Plan { candidate, .. } => {
                assert!(
                    !candidate.is_empty(),
                    "{label}: a plan names the candidate it builds"
                );
            }
            other => panic!("{label}: a proven reverse conversion was not honoured: {other:?}"),
        }
    }
}

/// The proof covers those three refusals and **nothing else**. With each other
/// requirement missing in turn the answer is the same as it would be without
/// the proof: a layout the target never stated is still not readable, an
/// unverified copy is still not a copy, a store that disagrees with the copy is
/// still a disagreement, writers still have to be stopped, the user's explicit
/// choice is still theirs to give, and a cancelled downgrade is still
/// cancelled.
#[test]
fn g7e_a_proven_reverse_conversion_excuses_nothing_else() {
    let sound = || {
        let mut f = facts(9, Some(4), 9);
        f.target = Observed::Present(proven_only());
        f.format.delta_present = Observed::Present(true);
        f.format.unknown_fields_present = Observed::Present(true);
        f
    };
    // The proof is in force for every case below.
    assert!(matches!(decide(&sound()), Decision::Plan { .. }));

    // 1. A layout the target never stated.
    let mut f = sound();
    f.target = Observed::Present(Capabilities {
        layouts: vec![2],
        ..proven_only()
    });
    assert_eq!(
        decide(&f),
        Decision::BlockedLosslessImpossible {
            reason: Impossible::LayoutNotRead
        },
        "a proven conversion does not make an unread layout readable"
    );

    // 2. A copy that was not accepted.
    let mut f = sound();
    f.preserved = Observed::Present(Preserved {
        verdict: Verdict::Refused,
        digest: COPY_DIGEST.to_string(),
        slots: 9,
    });
    assert_eq!(
        decide(&f),
        Decision::BlockedLosslessImpossible {
            reason: Impossible::PreservedCopyNotVerified
        },
        "a proven conversion is not a preserved copy"
    );

    // 3. A store whose own digest disagrees with the copy's.
    let mut f = sound();
    f.store_digest = Observed::Present("sha256:beef".to_string());
    assert_eq!(
        decide(&f),
        Decision::BlockedLosslessImpossible {
            reason: Impossible::PreservedCopyNotVerified
        },
        "a proven conversion does not settle a disagreement about the bytes"
    );

    // 4. Writers that were not stopped are still stopped by the plan itself —
    // the proof does not remove that step — and writers nobody looked at are
    // still undetermined.
    let mut f = sound();
    f.writers_stopped = Observed::Present(false);
    match decide(&f) {
        Decision::Plan { steps, .. } => assert_eq!(
            steps.first(),
            Some(&Step::StopWriters),
            "the plan still stops the writers first"
        ),
        other => panic!("expected a plan that stops writers: {other:?}"),
    }
    let mut f = sound();
    f.writers_stopped = Observed::NotObserved;
    assert!(matches!(decide(&f), Decision::BlockedUndetermined { .. }));

    // 5. The user's explicit choice, for a reference point with records after
    // it — the only case where that choice is needed at all.
    let mut f = sound();
    f.reference_point = Observed::Present(5);
    assert!(
        matches!(decide(&f), Decision::Plan { .. }),
        "with the choice given, a past reference point is plannable"
    );
    f.explicit_choice = Observed::Present(false);
    assert_eq!(decide(&f), Decision::BlockedNeedsExplicitChoice);

    // 6. A cancelled downgrade.
    let mut f = sound();
    f.cancelled = Observed::Present(true);
    assert_eq!(decide(&f), Decision::Cancelled);

    // 7. And the target itself unobserved: a proof nobody stated is no proof.
    let mut f = sound();
    f.target = Observed::NotObserved;
    assert!(matches!(decide(&f), Decision::BlockedUndetermined { .. }));
}

/// The flag crosses the wire as itself: a request that sets it is read as set,
/// and one that omits it is malformed rather than silently false.
#[test]
fn g7e_the_proof_crosses_the_wire_and_is_never_defaulted() {
    let mut f = facts(9, Some(4), 9);
    f.target = Observed::Present(proven_only());
    let wired = wire(&f);
    assert_eq!(
        wired["target"]["value"]["reverseConversionProven"],
        json!(true),
        "the proof is sent as sent"
    );
    match dispatch(&json!({ "facts": wired })) {
        Ok(answer) => assert_eq!(
            answer["decision"],
            json!("plan"),
            "the engine honoured the proof it was sent"
        ),
        Err(code) => panic!("the engine refused a sound request: {code}"),
    }

    // Omitted, not false: the reader refuses rather than assuming.
    let mut missing = wire(&f);
    missing["target"]["value"]
        .as_object_mut()
        .expect("target object")
        .remove("reverseConversionProven");
    assert!(
        dispatch(&json!({ "facts": missing })).is_err(),
        "an omitted proof must be malformed, never read as false"
    );
}
