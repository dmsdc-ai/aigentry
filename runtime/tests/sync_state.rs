//! G08 — the sync journal's durable state, reading side (task 1384).
//!
//! **Classification.** Every case in this file is a *specified-contract* case:
//! it checks the new decision layer against the contract in `G.md` G08, from
//! facts supplied directly. It is not a characterization of
//! `modules/sync/journal.mjs` — that module is unchanged and is characterized
//! end to end in `acceptance/sync-state.test.mjs` — and none of these cases
//! observes a wrong answer from the existing module. Where the existing module
//! answers the same question, it answers it correctly; see `out/Store25.md`.
//!
//! What is not claimed here, because the spec did not read it: transport,
//! authentication and the coordinator's internals. Publishing under an
//! exclusive writer is P7 and is not in this cut.

use aigentry_runtime::sync_state::{
    decide, dispatch, resolve_token, Decision, Document, Facts, Observed, Recovery, Seq, Slot,
    Token, TokenAnswer,
};
use serde_json::json;

/// The journal's change identity shape: 32 lowercase hex (`journal.mjs:80`).
fn identity(seed: u8) -> String {
    (0..16)
        .map(|i| format!("{:02x}", seed.wrapping_add(i)))
        .collect()
}

fn digest(seed: u8) -> String {
    (0..32)
        .map(|i| format!("{:02x}", seed.wrapping_add(i)))
        .collect()
}

fn doc(seq: u64) -> Document {
    Document {
        seq: Seq(seq),
        digest: digest(b'a'),
        identity: identity(b'a'),
        admits: Observed::Present(Vec::new()),
    }
}

/// An isolated layout-1 journal holding sequence 4 at head 4.
fn healthy() -> Facts {
    Facts {
        layout: Observed::Present(1),
        isolated: Observed::Present(true),
        expected_head: Observed::Present(4),
        head: Observed::Present(4),
        last_seq: Observed::Present(Seq(4)),
        by_seq: Observed::Absent,
        committed_identity: Observed::NotObserved,
        discarded: Observed::Present(Vec::new()),
        recovery: Observed::Absent,
    }
}

// ------------------------------------------------------------ G08-N

#[test]
fn g08_n_a_greater_sequence_at_a_matching_head_may_commit() {
    let facts = healthy();
    assert_eq!(
        decide(&facts, &doc(5)),
        Decision::Commit {
            base: 4,
            seq: Seq(5)
        }
    );
    // Layout 2 is the compact denial representation, not a different contract.
    let compact = Facts {
        layout: Observed::Present(2),
        ..healthy()
    };
    assert_eq!(
        decide(&compact, &doc(5)),
        Decision::Commit {
            base: 4,
            seq: Seq(5)
        }
    );
}

#[test]
fn g08_n_an_empty_journal_commits_its_first_sequence_against_head_zero() {
    let facts = Facts {
        expected_head: Observed::Present(0),
        head: Observed::Absent,
        last_seq: Observed::Absent,
        ..healthy()
    };
    assert_eq!(
        decide(&facts, &doc(1)),
        Decision::Commit {
            base: 0,
            seq: Seq(1)
        }
    );
}

// ------------------------------------------------------------ G08-R

/// After a lost response the caller resends the same document. Its sequence is
/// no longer greater than the last committed one, so a stale check performed
/// first would refuse a write that in fact landed. The already-committed
/// question therefore comes first, and the answer carries the token to re-read.
#[test]
fn g08_r_a_sequence_the_journal_already_holds_is_never_committed_again() {
    let token = Token("receipt:7:0123456789abcdef".into());
    // J4QA F1: the journal holds this sequence **and** says what it holds
    // there, and it is the document being offered. Without that second half the
    // question cannot be answered at all — see the F1 cases below.
    let facts = Facts {
        by_seq: Observed::Present(token.clone()),
        committed_identity: Observed::Present(identity(b'a')),
        ..healthy()
    };
    for seq in [4, 5, 1] {
        assert_eq!(
            decide(&facts, &doc(seq)),
            Decision::AlreadyCommitted {
                token: token.clone(),
                seq: Seq(seq)
            },
            "seq {seq} was not recognised as already committed"
        );
    }
    // And it outranks a moved head and a stale sequence alike: a document that
    // is already in the journal is not re-decided on either ground.
    let moved = Facts {
        head: Observed::Present(9),
        by_seq: Observed::Present(token.clone()),
        committed_identity: Observed::Present(identity(b'a')),
        ..healthy()
    };
    assert!(matches!(
        decide(&moved, &doc(4)),
        Decision::AlreadyCommitted { .. }
    ));
}

#[test]
fn g08_r_a_restart_that_cannot_look_up_the_sequence_does_not_guess() {
    // Behind the journal, and nobody looked for it: "already committed" and
    // "stale" are both consistent with these facts, so neither is answered.
    let facts = Facts {
        by_seq: Observed::NotObserved,
        ..healthy()
    };
    assert_eq!(
        decide(&facts, &doc(4)),
        Decision::CannotDecide {
            missing: "a lookup by sequence"
        }
    );
    // Ahead of the journal, the lookup is not needed and the commit stands.
    assert!(matches!(decide(&facts, &doc(5)), Decision::Commit { .. }));
}

// ------------------------------------------------------------ G08-B / X

/// G08-B. A syntactically valid token the journal never issued resolves to "no
/// receipt" — never to a guessed one — and that is a different answer from a
/// journal that could not be replayed at all, which the existing module raises
/// as an exception rather than a null.
#[test]
fn g08_b_an_unissued_token_is_no_receipt_and_damage_is_not_the_same_answer() {
    assert_eq!(
        resolve_token(&Observed::Present(Slot(7))),
        TokenAnswer::Receipt { slot: Slot(7) }
    );
    assert_eq!(resolve_token(&Observed::Absent), TokenAnswer::NoReceipt);
    assert_eq!(
        resolve_token(&Observed::NotObserved),
        TokenAnswer::CannotDecide
    );
    assert_ne!(
        resolve_token(&Observed::Absent),
        resolve_token(&Observed::NotObserved),
        "an unissued token and an unreadable journal are the same answer"
    );
}

#[test]
fn g08_x_a_moved_head_is_refused_and_no_commit_is_offered() {
    let facts = Facts {
        head: Observed::Present(6),
        ..healthy()
    };
    assert_eq!(
        decide(&facts, &doc(5)),
        Decision::RefuseMovedHead {
            expected: 4,
            observed: 6
        }
    );
}

#[test]
fn g08_x_an_unsupported_layout_and_a_non_isolated_store_are_refused_on_their_own() {
    for layout in [0, 3, 99] {
        assert_eq!(
            decide(
                &Facts {
                    layout: Observed::Present(layout),
                    ..healthy()
                },
                &doc(5)
            ),
            Decision::RefuseUnsupportedLayout { layout }
        );
    }
    // The store it is in is checked before the layout, so a non-isolated store
    // is refused as such even when the layout is also unsupported.
    for isolated in [Observed::Present(false), Observed::Absent] {
        assert_eq!(
            decide(
                &Facts {
                    isolated,
                    layout: Observed::Present(9),
                    ..healthy()
                },
                &doc(5)
            ),
            Decision::RefuseNonIsolatedStore
        );
    }
    assert_eq!(
        decide(
            &Facts {
                isolated: Observed::NotObserved,
                ..healthy()
            },
            &doc(5)
        ),
        Decision::CannotDecide {
            missing: "whether this is the isolated metadata store"
        }
    );
}

#[test]
fn g08_x_a_stale_sequence_is_refused_and_names_both_numbers() {
    for offered in [1, 3, 4] {
        assert_eq!(
            decide(&healthy(), &doc(offered)),
            Decision::RefuseStaleSequence {
                offered: Seq(offered),
                committed: Seq(4)
            }
        );
    }
}

// ---------------------------- discarded state, and seq is not a slot -------

/// G.md:175 — a restart is not a review. A document that would re-admit a
/// device the journal durably holds as discarded is refused by name, and an
/// unobserved discard list is never read as an empty one.
#[test]
fn a_restart_never_turns_a_discarded_device_into_an_approved_one() {
    let admitting = Document {
        admits: Observed::Present(vec!["d:beta".into(), "d:gamma".into()]),
        ..doc(5)
    };
    let facts = Facts {
        discarded: Observed::Present(vec!["d:gamma".into()]),
        ..healthy()
    };
    assert_eq!(
        decide(&facts, &admitting),
        Decision::RefuseDiscardedStateReversed {
            device: "d:gamma".into()
        }
    );
    // A document that admits nobody the journal discarded is unaffected.
    let clean = Document {
        admits: Observed::Present(vec!["d:beta".into()]),
        ..doc(5)
    };
    assert!(matches!(decide(&facts, &clean), Decision::Commit { .. }));

    // And an unobserved list is not an empty list.
    let blind = Facts {
        discarded: Observed::NotObserved,
        ..healthy()
    };
    assert_eq!(
        decide(&blind, &admitting),
        Decision::CannotDecide {
            missing: "the discarded device state"
        }
    );
    // With nothing to admit, that fact is not needed and is not demanded.
    assert!(matches!(decide(&blind, &doc(5)), Decision::Commit { .. }));
}

/// A sequence and a slot number are different things and this module cannot
/// mix them up: they are separate types with no conversion. The test is that
/// the two travel independently — a token naming slot 7 resolves to slot 7
/// while the document it belongs to carries sequence 4.
#[test]
fn a_sequence_and_a_slot_number_are_never_the_same_number() {
    let token = Token("receipt:7:0123456789abcdef".into());
    let facts = Facts {
        by_seq: Observed::Present(token.clone()),
        committed_identity: Observed::Present(identity(b'a')),
        ..healthy()
    };
    let Decision::AlreadyCommitted { seq, .. } = decide(&facts, &doc(4)) else {
        panic!("expected already-committed");
    };
    assert_eq!(seq, Seq(4), "the answer carries the document's sequence");
    assert_eq!(
        resolve_token(&Observed::Present(Slot(7))),
        TokenAnswer::Receipt { slot: Slot(7) },
        "and the token's slot is its own number"
    );
    // Seq(4) and Slot(4) are not interchangeable values: this would not
    // compile if they were one type, which is the point.
    assert_eq!(Seq(4).0, Slot(4).0);
}

// ---------------------------------------------------------------- the wire

/// The three observation states cross the wire as `{observed:false}`,
/// `{observed:true, x:null}` and `{observed:true, x:<value>}`. A bare null is
/// not an abbreviation for "nobody looked", and neither is an absent key.
#[test]
fn the_wire_keeps_the_three_observation_states_apart() {
    let facts = |head: serde_json::Value| {
        json!({
            "layout": { "observed": true, "layout": 1 },
            "isolated": { "observed": true, "isolated": true },
            "expectedHead": { "observed": true, "expectedHead": 4 },
            "head": head,
            "lastSeq": { "observed": true, "lastSeq": 4 },
            "bySeq": { "observed": true, "bySeq": null },
            "committedIdentity": { "observed": false },
            "discarded": { "observed": true, "discarded": [] }
        })
    };
    let document = json!({ "seq": 5, "digest": digest(b'a'), "identity": identity(b'a'),
        "admits": { "observed": true, "admits": [] } });
    let ask =
        |head: serde_json::Value| dispatch(&json!({ "document": document, "facts": facts(head) }));

    assert_eq!(
        ask(json!({ "observed": true, "head": 4 })).unwrap()["decision"],
        "commit"
    );
    assert_eq!(
        ask(json!({ "observed": false })).unwrap()["decision"],
        "cannot-decide"
    );
    // A head that was looked up and was not there is head 0, not "unknown".
    assert_eq!(
        ask(json!({ "observed": true, "head": null })).unwrap()["decision"],
        "refuse-moved-head"
    );
    // Shapes that try to abbreviate are refused outright.
    for bad in [
        json!(null),
        json!(4),
        json!({ "head": 4 }),
        json!({ "observed": false, "head": 4 }),
        json!({ "observed": true }),
    ] {
        assert_eq!(ask(bad.clone()), Err("sync/facts-malformed"), "{bad}");
    }
}

#[test]
fn the_wire_answers_a_token_question_separately_and_refuses_malformed_requests() {
    let ask = |token: serde_json::Value| dispatch(&json!({ "token": token }));
    assert_eq!(
        ask(json!({ "observed": true, "slot": 7 })).unwrap(),
        json!({ "answer": "receipt", "slot": 7 })
    );
    assert_eq!(
        ask(json!({ "observed": true, "slot": null })).unwrap(),
        json!({ "answer": "no-receipt" })
    );
    assert_eq!(
        ask(json!({ "observed": false })).unwrap(),
        json!({ "answer": "cannot-decide" })
    );
    for (payload, expected) in [
        (json!([]), "sync/not-an-object"),
        (json!({}), "sync/malformed-request"),
        (
            json!({ "token": {}, "facts": {} }),
            "sync/malformed-request",
        ),
        (
            json!({ "document": json!({ "seq": 1, "digest": "nope", "identity": identity(b'a'),
                "admits": { "observed": true, "admits": [] } }),
                    "facts": json!({}) }),
            "sync/document-malformed",
        ),
    ] {
        assert_eq!(dispatch(&payload), Err(expected), "{payload}");
    }
}

// ---------------------------------- J4QA F1 and the two defaulted facts ----

/// J4QA F1. A held sequence is answered `already-committed` only when the
/// document offered **is** the one the journal holds there. The three cases are
/// distinct answers, and only the first may carry the token.
#[test]
fn f1_already_committed_compares_the_document_and_not_only_the_sequence() {
    let token = Token("receipt:7:0123456789abcdef".into());
    let held = |committed: Observed<String>| Facts {
        by_seq: Observed::Present(token.clone()),
        committed_identity: committed,
        ..healthy()
    };

    // The same document: a genuine resend after a lost response.
    assert_eq!(
        decide(&held(Observed::Present(identity(b'a'))), &doc(4)),
        Decision::AlreadyCommitted {
            token: token.clone(),
            seq: Seq(4)
        }
    );

    // A different document at the same sequence: refused by name, and the
    // answer carries no token at all — that receipt belongs to another write.
    let answer = decide(&held(Observed::Present(digest(b'z'))), &doc(4));
    assert_eq!(
        answer,
        Decision::RefuseDifferentDocumentAtSequence { seq: Seq(4) }
    );
    assert!(
        !format!("{answer:?}").contains("receipt:7"),
        "the stored receipt must not reach a refusal: {answer:?}"
    );

    // The journal holds the sequence but cannot say what it holds there.
    for unknown in [Observed::NotObserved, Observed::Absent] {
        assert_eq!(
            decide(&held(unknown), &doc(4)),
            Decision::CannotDecide {
                missing: "the identity committed at that sequence"
            },
            "a receipt was handed over on an assumption"
        );
    }
}

/// Sweep1 `sync-state.mjs:169`. A caller that remembers no head is told so. It
/// is never handed the head just read, because a head compared with itself can
/// never have moved — which would make `RefuseMovedHead` unreachable.
#[test]
fn f1_a_caller_with_no_remembered_head_is_never_given_the_head_just_read() {
    for missing in [Observed::NotObserved, Observed::Absent] {
        assert_eq!(
            decide(
                &Facts {
                    expected_head: missing,
                    ..healthy()
                },
                &doc(5)
            ),
            Decision::CannotDecide {
                missing: "the head the caller read earlier"
            }
        );
    }
}

/// Sweep1 `sync-state.mjs:214`. The layout number is three-valued like every
/// other fact here: a record carrying none is not-observed, not layout 1.
#[test]
fn f1_a_layout_nobody_observed_is_not_the_supported_one() {
    for missing in [Observed::NotObserved, Observed::Absent] {
        assert_eq!(
            decide(
                &Facts {
                    layout: missing,
                    ..healthy()
                },
                &doc(5)
            ),
            Decision::CannotDecide {
                missing: "the layout number"
            },
            "an unobserved layout was read as the one supported value"
        );
    }
}

// ------------------------------------------------------ reviewed recovery

/// The held document has `d:beta` approved again and still quarantined. The
/// document offered next to it is the recovery that was reviewed.
fn recovery() -> Recovery {
    Recovery {
        device: "d:beta".into(),
        status: "approved".into(),
        quarantined: true,
        head: 4,
        held_seq: Seq(4),
        held: identity(b'h'),
        started_from: identity(b'h'),
        produced: identity(b'a'),
        rebuilt: identity(b'a'),
    }
}

fn reviewed(recovery: Recovery) -> Facts {
    Facts {
        discarded: Observed::Present(vec!["d:beta".into(), "d:gamma".into()]),
        recovery: Observed::Present(recovery),
        ..healthy()
    }
}

fn admitting(devices: &[&str]) -> Document {
    Document {
        admits: Observed::Present(devices.iter().map(|d| d.to_string()).collect()),
        ..doc(5)
    }
}

fn reversed(device: &str) -> Decision {
    Decision::RefuseDiscardedStateReversed {
        device: device.into(),
    }
}

#[test]
fn a_reviewed_recovery_of_exactly_the_named_device_may_commit() {
    let offered = admitting(&["d:alpha", "d:beta"]);
    let commit = Decision::Commit {
        base: 4,
        seq: Seq(5),
    };
    assert_eq!(decide(&reviewed(recovery()), &offered), commit);
    let compact = Facts {
        layout: Observed::Present(2),
        ..reviewed(recovery())
    };
    assert_eq!(decide(&compact, &offered), commit);

    // The same document without the recovery is refused, as it always was.
    let raw = Facts {
        recovery: Observed::Absent,
        ..reviewed(recovery())
    };
    assert_eq!(decide(&raw, &offered), reversed("d:beta"));
}

#[test]
fn a_recovery_with_one_value_out_of_place_is_refused() {
    type Change = fn(&mut Recovery);
    let offered = admitting(&["d:alpha", "d:beta"]);
    let cases: [(&str, Change); 13] = [
        ("revoked", |r| r.status = "revoked".into()),
        ("revoking", |r| r.status = "revoking".into()),
        ("not quarantined", |r| r.quarantined = false),
        ("an older head", |r| r.head = 3),
        ("a later head", |r| r.head = 5),
        ("an older sequence", |r| r.held_seq = Seq(3)),
        ("a later sequence", |r| r.held_seq = Seq(5)),
        ("the last sequence", |r| r.held_seq = Seq(u64::MAX)),
        ("another held document", |r| r.held = identity(b'x')),
        ("another start", |r| r.started_from = identity(b'x')),
        ("another product", |r| r.produced = identity(b'x')),
        ("another rebuilt document", |r| r.rebuilt = identity(b'x')),
        ("another device", |r| r.device = "d:gamma".into()),
    ];
    for (why, change) in cases {
        let mut wrong = recovery();
        change(&mut wrong);
        let answer = decide(&reviewed(wrong), &offered);
        assert_eq!(answer, reversed("d:beta"), "{why}");
    }

    let facts = reviewed(recovery());
    // The document was changed after it was offered.
    let changed = Document {
        identity: identity(b'x'),
        ..offered.clone()
    };
    assert_eq!(decide(&facts, &changed), reversed("d:beta"));
    // It is not the next sequence.
    let skipped = Document {
        seq: Seq(6),
        ..offered
    };
    assert_eq!(decide(&facts, &skipped), reversed("d:beta"));
}

#[test]
fn a_recovery_covers_one_device_and_only_the_named_one() {
    let facts = reviewed(recovery());
    // A second blocked device came along, or it is the only one.
    let both = admitting(&["d:beta", "d:gamma"]);
    assert_eq!(decide(&facts, &both), reversed("d:gamma"));
    let gamma = admitting(&["d:gamma"]);
    assert_eq!(decide(&facts, &gamma), reversed("d:gamma"));
    // A recovery that lifts nothing is not one.
    let alpha = admitting(&["d:alpha"]);
    assert_eq!(decide(&facts, &alpha), reversed("d:beta"));
    assert_eq!(decide(&facts, &doc(5)), reversed("d:beta"));
    let nobody_held = Facts {
        discarded: Observed::Present(Vec::new()),
        ..reviewed(recovery())
    };
    let beta = admitting(&["d:beta"]);
    assert_eq!(decide(&nobody_held, &beta), reversed("d:beta"));
}

#[test]
fn a_recovery_that_was_not_observed_in_full_is_not_decided() {
    let offered = admitting(&["d:beta"]);
    let unseen = Facts {
        recovery: Observed::NotObserved,
        ..reviewed(recovery())
    };
    let undecided = Decision::CannotDecide {
        missing: "the reviewed recovery",
    };
    assert_eq!(decide(&unseen, &offered), undecided);
    assert_eq!(decide(&unseen, &doc(5)), undecided);
    let blind = Facts {
        discarded: Observed::NotObserved,
        ..reviewed(recovery())
    };
    assert_eq!(
        decide(&blind, &offered),
        Decision::CannotDecide {
            missing: "the discarded device state"
        }
    );
    assert_eq!(decide(&blind, &doc(5)), reversed("d:beta"));
}

#[test]
fn a_recovery_does_not_get_ahead_of_the_other_checks() {
    let offered = admitting(&["d:beta"]);
    let moved = Facts {
        head: Observed::Present(5),
        ..reviewed(recovery())
    };
    assert_eq!(
        decide(&moved, &offered),
        Decision::RefuseMovedHead {
            expected: 4,
            observed: 5
        }
    );
    let landed = Facts {
        last_seq: Observed::Present(Seq(5)),
        ..reviewed(recovery())
    };
    assert_eq!(
        decide(&landed, &offered),
        Decision::RefuseStaleSequence {
            offered: Seq(5),
            committed: Seq(5)
        }
    );
    let shared = Facts {
        isolated: Observed::Present(false),
        ..reviewed(recovery())
    };
    assert_eq!(decide(&shared, &offered), Decision::RefuseNonIsolatedStore);
}

/// An ordinary request has eight facts and no `recovery`. A ninth fact is read
/// whole or not at all.
#[test]
fn the_wire_takes_a_recovery_only_whole() {
    let ask = |change: &dyn Fn(&mut serde_json::Value)| {
        let mut request = json!({
            "document": { "seq": 5, "digest": digest(b'a'), "identity": identity(b'a'),
                "admits": { "observed": true, "admits": ["d:beta"] } },
            "facts": {
                "layout": { "observed": true, "layout": 1 },
                "isolated": { "observed": true, "isolated": true },
                "expectedHead": { "observed": true, "expectedHead": 4 },
                "head": { "observed": true, "head": 4 },
                "lastSeq": { "observed": true, "lastSeq": 4 },
                "bySeq": { "observed": true, "bySeq": null },
                "committedIdentity": { "observed": true, "committedIdentity": null },
                "discarded": { "observed": true, "discarded": ["d:beta"] },
                "recovery": { "observed": true, "recovery": {
                    "device": "d:beta", "status": "approved", "quarantined": true,
                    "head": 4, "heldSeq": 4,
                    "held": identity(b'h'), "startedFrom": identity(b'h'),
                    "produced": identity(b'a'), "rebuilt": identity(b'a')
                } }
            }
        });
        change(&mut request);
        dispatch(&request)
    };
    let malformed = Err("sync/facts-malformed");

    assert_eq!(
        ask(&|_| {}),
        Ok(json!({ "decision": "commit", "base": 4, "seq": 5 }))
    );
    let refused = Ok(json!({
        "decision": "refuse-discarded-state-reversed", "detail": { "device": "d:beta" }
    }));
    // No ninth fact, as an adapter without recoveries asks.
    let without = |request: &mut serde_json::Value| {
        let facts = request["facts"].as_object_mut();
        facts.unwrap().remove("recovery");
    };
    assert_eq!(ask(&without), refused);
    assert_eq!(
        ask(&|request| {
            without(request);
            request["document"]["admits"]["admits"] = json!([]);
        }),
        Ok(json!({ "decision": "commit", "base": 4, "seq": 5 }))
    );
    assert_eq!(
        ask(&|request| request["facts"]["recovery"]["recovery"] = json!(null)),
        refused
    );
    assert_eq!(
        ask(&|request| request["facts"]["recovery"] = json!({ "observed": false })),
        Ok(json!({
            "decision": "cannot-decide", "detail": { "missing": "the reviewed recovery" }
        }))
    );

    for (member, wrong) in [
        ("device", json!(7)),
        ("status", json!(true)),
        ("quarantined", json!("true")),
        ("head", json!("4")),
        ("heldSeq", json!(-1)),
        ("held", json!("h")),
        ("startedFrom", json!(null)),
        ("produced", json!(identity(b'a').to_uppercase())),
        ("rebuilt", json!(digest(b'a'))),
    ] {
        assert_eq!(
            ask(&|request| request["facts"]["recovery"]["recovery"][member] = wrong.clone()),
            malformed,
            "{member} with the wrong value"
        );
        assert_eq!(
            ask(&|request| {
                let members = request["facts"]["recovery"]["recovery"].as_object_mut();
                members.unwrap().remove(member);
            }),
            malformed,
            "{member} missing"
        );
    }
    for shape in [json!(true), json!("d:beta"), json!(["d:beta"]), json!({})] {
        assert_eq!(
            ask(&|request| request["facts"]["recovery"]["recovery"] = shape.clone()),
            malformed,
            "{shape}"
        );
    }
    assert_eq!(
        ask(&|request| request["facts"]["recovery"]["recovery"]["reviewedBy"] = json!("owner")),
        malformed,
        "a reviewer's name is not a fact"
    );
    assert_eq!(
        ask(&|request| {
            without(request);
            request["facts"]["recovered"] = json!({ "observed": false });
        }),
        malformed,
        "another ninth fact"
    );
    // A blocked device that is not text must not make the list look shorter.
    assert_eq!(
        ask(&|request| {
            without(request);
            request["facts"]["discarded"]["discarded"] = json!([7]);
        }),
        malformed
    );
}
