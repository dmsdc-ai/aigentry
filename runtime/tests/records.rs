//! C02 — the record-store decision kernel (task 1384, P2 contract layer).
//!
//! Every case here is about the *decision*, because that is all the module
//! does: it opens nothing and writes nothing, so there is no store to observe.
//! The facts each case supplies are the facts an adapter would have read, and
//! the fingerprints are computed the way `store.mjs:293` computes them, so a
//! verdict here is comparable with what the operating writer would do.
//!
//! The four C02 cases are named as such. Their counterparts at the Node module
//! level already pass on the unchanged base (see `out/C2.md`); what is checked
//! here is that the kernel reaches the same answer *before* anything is
//! written, and says which answer it is in a typed way.

use aigentry_runtime::records::{
    decide, Change, Committed, Durability, Facts, Intent, Key, Ledger, Live, Publish, Reason,
    Receipt, Verdict,
};
use serde_json::Value;
use std::collections::BTreeMap;

fn key(source: &str, kind: &str, id: &str) -> Key {
    Key {
        source: source.into(),
        kind: kind.into(),
        id: id.into(),
    }
}

/// A body digest shaped the way a real one is, without hashing a real body:
/// the kernel only ever compares digest strings it was handed.
fn digest(seed: u8) -> String {
    let mut out = String::new();
    for i in 0..32 {
        out.push_str(&format!("{:02x}", seed.wrapping_add(i)));
    }
    out
}

fn change(k: Key, change_id: &str, base: u64, body: &str) -> Change {
    Change {
        key: k,
        change_id: change_id.into(),
        base,
        digest: digest(body.as_bytes()[0]),
    }
}

/// Facts for an empty store: nothing live, nothing committed, slot 1 next.
fn empty() -> Facts {
    Facts {
        durability: Durability::Verified,
        next_slot: 1,
        live: BTreeMap::new(),
        committed: Vec::new(),
        conflicted: Vec::new(),
    }
}

/// Fold an applied change into the facts, exactly as a store would: the record
/// becomes live at `base + 1` and the change joins the ledger.
fn commit(facts: &mut Facts, change: &Change, status: &str) {
    let head = facts
        .live
        .get(&change.key)
        .map(|live| live.revision)
        .unwrap_or(0);
    let applied = status == "applied";
    let slot = facts.next_slot;
    facts.committed.push(Committed {
        key: change.key.clone(),
        change_id: change.change_id.clone(),
        fingerprint: change.fingerprint(),
        base: change.base,
        head,
        revision: if applied { Some(change.base + 1) } else { None },
        slot,
        digest: change.digest.clone(),
        status: status.into(),
    });
    if applied {
        facts.live.insert(
            change.key.clone(),
            Live {
                revision: change.base + 1,
                slot,
            },
        );
    } else {
        facts.conflicted.push(change.key.clone());
    }
    facts.next_slot += 1;
}

fn receipt_of(verdict: &Verdict) -> &Receipt {
    match verdict {
        Verdict::Applied { receipt, .. }
        | Verdict::Duplicate { receipt }
        | Verdict::ConflictPreserved { receipt, .. } => receipt,
        other => panic!("verdict carries no receipt: {other:?}"),
    }
}

// ------------------------------------------------------------------ C02-N

#[test]
fn c02_n_a_new_change_at_base_zero_and_its_exact_replay_agree() {
    let c = change(key("current", "task", "7"), "n-1", 0, "a");
    let mut facts = empty();

    let first = decide(&facts, &c, Intent::Fresh);
    let Verdict::Applied { ref publish, .. } = first else {
        panic!("expected applied, got {first:?}");
    };
    assert_eq!(
        *publish,
        Publish {
            slot: 1,
            status: "applied".into()
        }
    );
    let fresh = receipt_of(&first).clone();
    assert_eq!(fresh.revision, Some(1));
    assert_eq!(fresh.head, 0);
    assert_eq!(fresh.slot, 1);
    assert!(!fresh.duplicate);

    // The adapter publishes what it was told, and asks the same thing again.
    commit(&mut facts, &c, "applied");
    let again = decide(&facts, &c, Intent::Fresh);
    let Verdict::Duplicate { receipt } = again else {
        panic!("expected duplicate, got {again:?}");
    };

    // Same slot, same revision, same digest; only `duplicate` differs — and
    // the replay names nothing to publish, so a second write is unreachable.
    assert_eq!(receipt.slot, fresh.slot);
    assert_eq!(receipt.revision, fresh.revision);
    assert_eq!(receipt.digest, fresh.digest);
    assert_eq!(receipt.base, fresh.base);
    assert_eq!(receipt.head, fresh.head);
    assert!(receipt.duplicate);
    assert_eq!(
        Receipt {
            duplicate: false,
            ..receipt.clone()
        },
        fresh
    );
    assert_eq!(facts.next_slot, 2, "the replay added no slot");
}

#[test]
fn c02_n_a_replay_of_a_conflict_copy_is_that_same_conflict_copy() {
    let mut facts = empty();
    let first = change(key("current", "task", "7"), "n-2", 0, "a");
    commit(&mut facts, &first, "applied");
    let stale = change(key("current", "task", "7"), "n-3", 0, "b");
    let verdict = decide(&facts, &stale, Intent::Fresh);
    assert!(
        matches!(verdict, Verdict::ConflictPreserved { .. }),
        "{verdict:?}"
    );
    commit(&mut facts, &stale, "conflict");

    // Asked again, it is a duplicate of the conflict copy — never weighed
    // against the head a second time and never a second conflict slot.
    let again = decide(&facts, &stale, Intent::Fresh);
    let Verdict::Duplicate { receipt } = again else {
        panic!("expected duplicate, got {again:?}");
    };
    assert_eq!(receipt.status, "conflict");
    assert_eq!(receipt.revision, None);
    assert_eq!(Ledger::over(&facts).conflict_copies(&stale.key), 1);
}

// ------------------------------------------------------------------ C02-B

#[test]
fn c02_b_a_current_task_and_a_legacy_note_with_one_id_are_separate_records() {
    let mut facts = empty();
    let task = change(key("current", "task", "7"), "b-1", 0, "a");
    let note = change(key("legacy", "note", "7"), "b-2", 0, "b");
    commit(&mut facts, &task, "applied");
    commit(&mut facts, &note, "applied");

    let ledger = Ledger::over(&facts);
    assert_eq!(ledger.head(&task.key), 1);
    assert_eq!(ledger.head(&note.key), 1);
    assert_ne!(ledger.slot(&task.key), ledger.slot(&note.key));

    // A second version of the task.
    let next = change(key("current", "task", "7"), "b-3", 1, "c");
    let verdict = decide(&facts, &next, Intent::Fresh);
    assert_eq!(receipt_of(&verdict).revision, Some(2));
    commit(&mut facts, &next, "applied");

    // The note's base did not move with it: base 1 is still the note's head,
    // so the note's own next version applies rather than conflicting.
    let ledger = Ledger::over(&facts);
    assert_eq!(ledger.head(&task.key), 2);
    assert_eq!(
        ledger.head(&note.key),
        1,
        "the note's base followed the task"
    );
    let note_next = change(key("legacy", "note", "7"), "b-4", 1, "d");
    let verdict = decide(&facts, &note_next, Intent::Fresh);
    assert!(matches!(verdict, Verdict::Applied { .. }), "{verdict:?}");
    assert_eq!(receipt_of(&verdict).revision, Some(2));
    assert_eq!(receipt_of(&verdict).head, 1);
}

#[test]
fn c02_b_every_axis_of_the_key_separates_and_none_is_folded() {
    let mut facts = empty();
    let base = change(key("current", "task", "7"), "b-5", 0, "a");
    commit(&mut facts, &base, "applied");
    let ledger = Ledger::over(&facts);
    for other in [
        key("legacy", "task", "7"),
        key("current", "note", "7"),
        key("current", "task", "8"),
        key("current", "task", "7 "),
        key("current", "task", "Seven"),
    ] {
        assert_eq!(
            ledger.head(&other),
            0,
            "{other:?} shares a head with the first record"
        );
    }
}

// ------------------------------------------------------------------ C02-X

#[test]
fn c02_x_a_stale_base_under_another_change_id_is_preserved_as_a_conflict() {
    let mut facts = empty();
    let first = change(key("current", "task", "7"), "x-1", 0, "a");
    commit(&mut facts, &first, "applied");
    let second = change(key("current", "task", "7"), "x-2", 1, "b");
    commit(&mut facts, &second, "applied");

    let stale = change(key("current", "task", "7"), "x-3", 1, "c");
    let verdict = decide(&facts, &stale, Intent::Fresh);
    let Verdict::ConflictPreserved {
        ref receipt,
        ref publish,
    } = verdict
    else {
        panic!("expected conflict-preserved, got {verdict:?}");
    };
    // The refused body keeps a slot of its own, and the receipt reports the
    // real head rather than the base the caller believed.
    assert_eq!(receipt.base, 1);
    assert_eq!(receipt.head, 2);
    assert_eq!(receipt.revision, None);
    assert_eq!(receipt.status, "conflict");
    assert_eq!(
        receipt.digest, stale.digest,
        "the refused body is the one preserved"
    );
    assert_eq!(
        *publish,
        Publish {
            slot: 3,
            status: "conflict".into()
        }
    );

    // The committed record is untouched by the decision.
    let ledger = Ledger::over(&facts);
    assert_eq!(ledger.head(&stale.key), 2);
    assert_eq!(ledger.slot(&stale.key), Some(2));
}

#[test]
fn c02_x_a_tampered_resend_of_one_change_id_is_refused_and_adds_no_conflict_slot() {
    let mut facts = empty();
    let first = change(key("current", "task", "7"), "x-1", 0, "a");
    commit(&mut facts, &first, "applied");
    let stale = change(key("current", "task", "7"), "x-3", 0, "c");
    commit(&mut facts, &stale, "conflict");
    let before = (
        facts.next_slot,
        Ledger::over(&facts).conflict_copies(&stale.key),
    );

    // Same changeId, different body.
    let tampered = Change {
        digest: digest(b'z'),
        ..stale.clone()
    };
    let verdict = decide(&facts, &tampered, Intent::Fresh);
    let Verdict::Refused {
        reason: Reason::ContentCollision { committed, offered },
    } = verdict
    else {
        panic!("expected a content collision, got {verdict:?}");
    };
    assert_eq!(committed, stale.fingerprint());
    assert_eq!(offered, tampered.fingerprint());
    assert_ne!(committed, offered);

    // A refusal publishes nothing: no new slot, and no second conflict copy.
    assert_eq!(
        (
            facts.next_slot,
            Ledger::over(&facts).conflict_copies(&stale.key)
        ),
        before
    );

    // The same base under a *different* changeId still preserves a conflict —
    // the refusal is about the id reuse, not about the content.
    let honest = change(key("current", "task", "7"), "x-4", 0, "z");
    assert!(matches!(
        decide(&facts, &honest, Intent::Fresh),
        Verdict::ConflictPreserved { .. }
    ));
}

// ------------------------------------------------- C02-R / REC04 / REC06

#[test]
fn c02_r_a_published_change_found_on_reopen_is_never_written_twice() {
    let mut facts = empty();
    let c = change(key("current", "task", "7"), "r-1", 0, "a");
    commit(&mut facts, &c, "applied"); // published; the answer was lost

    // Reopened, the caller asks about the id it sent.
    let verdict = decide(&facts, &c, Intent::ResumeAfterLostResponse);
    let Verdict::Duplicate { receipt } = verdict else {
        panic!("expected duplicate, got {verdict:?}");
    };
    assert_eq!(receipt.slot, 1);
    assert_eq!(receipt.revision, Some(1));
    assert!(receipt.duplicate);
    assert_eq!(facts.next_slot, 2, "the resume added a slot");
}

#[test]
fn c02_r_a_resume_against_facts_that_cannot_confirm_a_publish_writes_nothing() {
    let c = change(key("current", "task", "7"), "r-2", 0, "a");
    let facts = Facts {
        durability: Durability::NotObserved,
        ..empty()
    };
    // REC04: the client's result is unknown, so absence is not proof that
    // nothing was published. The answer is to look up again, never to apply.
    let verdict = decide(&facts, &c, Intent::ResumeAfterLostResponse);
    assert_eq!(
        verdict,
        Verdict::UnconfirmedAfterPublish {
            change_id: "r-2".into()
        }
    );

    // The same facts refuse a *fresh* write too, for its own reason: a read
    // that did not verify is not a base to decide against. The refusal names
    // which of the three values it saw.
    assert_eq!(
        decide(&facts, &c, Intent::Fresh),
        Verdict::Refused {
            reason: Reason::FactsNotDurable {
                durability: Durability::NotObserved
            }
        }
    );
}

/// Wave9 Fix 1. The three values are distinct, and neither of the two that are
/// not `Verified` admits a write — but they are never merged, because "we did
/// not look" and "we looked and it did not hold" are different situations.
#[test]
fn fix1_an_unverified_ledger_is_never_read_as_evidence_of_an_absence() {
    let c = change(key("current", "task", "7"), "f-1", 0, "a");
    for doubtful in [Durability::NotVerified, Durability::NotObserved] {
        // A ledger that holds the change, but did not verify: the duplicate is
        // NOT reported, because the ledger that would report it is the thing
        // that failed to verify.
        let mut facts = empty();
        commit(&mut facts, &c, "applied");
        facts.durability = doubtful;
        assert_eq!(
            decide(&facts, &c, Intent::ResumeAfterLostResponse),
            Verdict::UnconfirmedAfterPublish {
                change_id: "f-1".into()
            },
            "{doubtful:?}"
        );
        assert_eq!(
            decide(&facts, &c, Intent::Fresh),
            Verdict::Refused {
                reason: Reason::FactsNotDurable {
                    durability: doubtful
                }
            },
            "{doubtful:?}"
        );
        assert_eq!(
            doubtful.as_str(),
            if doubtful == Durability::NotVerified {
                "not-verified"
            } else {
                "not-observed"
            }
        );
    }
    // And only `Verified` lets the very same facts answer duplicate.
    let mut facts = empty();
    commit(&mut facts, &c, "applied");
    assert!(matches!(
        decide(&facts, &c, Intent::ResumeAfterLostResponse),
        Verdict::Duplicate { .. }
    ));
}

#[test]
fn c02_r_a_resume_for_something_never_published_is_refused_not_applied() {
    let facts = empty(); // durable, and empty
    let c = change(key("current", "task", "7"), "r-3", 0, "a");
    assert_eq!(
        decide(&facts, &c, Intent::ResumeAfterLostResponse),
        Verdict::Refused {
            reason: Reason::NothingPublished
        },
        "a resume must not quietly become a first write"
    );
    // The same change as a fresh request is of course applied.
    assert!(matches!(
        decide(&facts, &c, Intent::Fresh),
        Verdict::Applied { .. }
    ));
}

#[test]
fn c02_r_rec06_a_ledger_that_lists_one_change_id_twice_is_refused() {
    let mut facts = empty();
    let c = change(key("current", "task", "7"), "r-4", 0, "a");
    commit(&mut facts, &c, "applied");
    let mut twice = facts.committed[0].clone();
    twice.slot = 2;
    facts.committed.push(twice);
    facts.next_slot = 3;

    // Neither a fresh request nor a resume resolves an ambiguous ledger by
    // picking a row: both refuse the facts.
    for intent in [Intent::Fresh, Intent::ResumeAfterLostResponse] {
        assert_eq!(
            decide(&facts, &c, intent),
            Verdict::Refused {
                reason: Reason::LedgerAmbiguous {
                    change_id: "r-4".into()
                }
            },
            "{intent:?}"
        );
    }
}

// ------------------------------------------------- validation and the wire

#[test]
fn a_malformed_change_is_refused_by_field_and_never_echoes_its_value() {
    let good = change(key("current", "task", "7"), "ok", 0, "a");
    let cases: [(Change, &str); 6] = [
        (
            Change {
                key: key("CURRENT", "task", "7"),
                ..good.clone()
            },
            "source",
        ),
        (
            Change {
                key: key("current", "epic", "7"),
                ..good.clone()
            },
            "kind",
        ),
        (
            Change {
                key: key("current", "task", ""),
                ..good.clone()
            },
            "id",
        ),
        (
            Change {
                key: key("current", "task", &"x".repeat(65)),
                ..good.clone()
            },
            "id",
        ),
        (
            Change {
                change_id: String::new(),
                ..good.clone()
            },
            "changeId",
        ),
        (
            Change {
                digest: "ABCD".into(),
                ..good.clone()
            },
            "digest",
        ),
    ];
    for (offered, field) in cases {
        assert_eq!(
            decide(&empty(), &offered, Intent::Fresh),
            Verdict::Refused {
                reason: Reason::Malformed(field)
            },
            "{offered:?}"
        );
    }
    // The boundaries themselves are accepted.
    let longest = Change {
        key: key("current", "task", &"x".repeat(64)),
        ..good.clone()
    };
    assert!(matches!(
        decide(&empty(), &longest, Intent::Fresh),
        Verdict::Applied { .. }
    ));
}

#[test]
fn the_fingerprint_is_the_store_mjs_fingerprint_and_separates_every_field() {
    let c = change(key("current", "task", "7"), "f-1", 0, "a");
    // store.mjs:293 — sha256 over [source, kind, id, base, digest].
    let mut seen = vec![c.fingerprint()];
    for other in [
        Change {
            key: key("legacy", "task", "7"),
            ..c.clone()
        },
        Change {
            key: key("current", "note", "7"),
            ..c.clone()
        },
        Change {
            key: key("current", "task", "8"),
            ..c.clone()
        },
        Change {
            base: 1,
            ..c.clone()
        },
        Change {
            digest: digest(b'q'),
            ..c.clone()
        },
    ] {
        let value = other.fingerprint();
        assert!(!seen.contains(&value), "{other:?} shares a fingerprint");
        seen.push(value);
    }
    // The changeId is deliberately NOT in it: the fingerprint answers "is this
    // the same content", and the changeId answers "is this the same request".
    let renamed = Change {
        change_id: "f-2".into(),
        ..c.clone()
    };
    assert_eq!(renamed.fingerprint(), c.fingerprint());
    assert_eq!(c.fingerprint().len(), 64);
}

#[test]
fn the_route_refuses_a_malformed_request_without_deciding_anything() {
    use aigentry_runtime::records::dispatch;
    use serde_json::json;
    let facts = json!({
        "durability": "verified", "nextSlot": 1,
        "live": [], "committed": [], "conflicted": []
    });
    let change = json!({
        "source": "current", "kind": "task", "id": "7",
        "changeId": "w-1", "base": 0, "digest": digest(b'a')
    });
    for (payload, expected) in [
        (json!([]), "records/not-an-object"),
        (
            json!({ "change": change, "facts": facts }),
            "records/malformed-request",
        ),
        (
            json!({ "change": change, "facts": facts, "intent": "fresh", "extra": 1 }),
            "records/malformed-request",
        ),
        (
            json!({ "change": change, "facts": facts, "intent": "maybe" }),
            "records/intent-malformed",
        ),
        (
            json!({ "change": change, "facts": facts, "intent": Value::Null }),
            "records/intent-malformed",
        ),
        (
            json!({ "change": json!({}), "facts": facts, "intent": "fresh" }),
            "records/change-malformed",
        ),
        (
            json!({ "change": change, "facts": json!({}), "intent": "fresh" }),
            "records/facts-malformed",
        ),
    ] {
        assert_eq!(dispatch(&payload), Err(expected), "{payload}");
    }
}

#[test]
fn the_route_renders_each_verdict_with_publish_present_only_when_it_may_write() {
    use aigentry_runtime::records::dispatch;
    use serde_json::json;
    let change = json!({
        "source": "current", "kind": "task", "id": "7",
        "changeId": "w-2", "base": 0, "digest": digest(b'a')
    });
    let ask = |intent: &str, facts: Value| {
        dispatch(&json!({ "change": change, "facts": facts, "intent": intent })).unwrap()
    };
    let empty_facts = |durability: &str| {
        json!({ "durability": durability, "nextSlot": 1,
                "live": [], "committed": [], "conflicted": [] })
    };

    let applied = ask("fresh", empty_facts("verified"));
    assert_eq!(applied["verdict"], "applied");
    assert_eq!(
        applied["publish"],
        json!({ "slot": 1, "status": "applied" })
    );
    // Exactly the twelve receipt fields of store.mjs:276, no more.
    let mut fields: Vec<&String> = applied["receipt"].as_object().unwrap().keys().collect();
    fields.sort();
    assert_eq!(
        fields,
        [
            "base",
            "changeId",
            "digest",
            "duplicate",
            "durable",
            "head",
            "id",
            "kind",
            "revision",
            "slot",
            "source",
            "status"
        ]
        .iter()
        .collect::<Vec<_>>()
    );

    let refused = ask("fresh", empty_facts("not-observed"));
    assert_eq!(refused["verdict"], "refused");
    assert_eq!(refused["receipt"], Value::Null);
    assert_eq!(refused["publish"], Value::Null);
    assert_eq!(refused["reason"]["category"], "facts-not-durable");

    let unconfirmed = ask("resume-after-lost-response", empty_facts("not-observed"));
    assert_eq!(unconfirmed["verdict"], "unconfirmed-after-publish");
    assert_eq!(unconfirmed["publish"], Value::Null);
    assert_eq!(unconfirmed["receipt"], Value::Null);
    assert_eq!(
        unconfirmed["lookUpAgain"],
        json!({ "changeId": "w-2", "additionalWrites": 0 })
    );
}

#[test]
fn facts_that_contradict_themselves_are_refused_rather_than_reduced() {
    use aigentry_runtime::records::dispatch;
    use serde_json::json;
    let change = json!({
        "source": "current", "kind": "task", "id": "7",
        "changeId": "w-3", "base": 0, "digest": digest(b'a')
    });
    let with =
        |facts: Value| dispatch(&json!({ "change": change, "facts": facts, "intent": "fresh" }));
    let live = |revision: Value, slot: u64| {
        json!({
        "source": "current", "kind": "task", "id": "7", "revision": revision, "slot": slot })
    };
    // One key listed live twice.
    assert_eq!(
        with(json!({ "durability": "verified", "nextSlot": 3,
                     "live": [live(json!(1), 1), live(json!(2), 2)],
                     "committed": [], "conflicted": [] })),
        Err("records/facts-malformed")
    );
    // An applied row with a null revision, and a conflict row with one.
    let row = |status: &str, revision: Value| {
        json!({
        "source": "current", "kind": "task", "id": "7", "changeId": "c", "fingerprint": digest(b'f'),
        "base": 0, "head": 0, "revision": revision, "slot": 1, "digest": digest(b'a'),
        "status": status })
    };
    for bad in [
        row("applied", Value::Null),
        row("conflict", json!(1)),
        row("retired", json!(1)),
    ] {
        assert_eq!(
            with(json!({ "durability": "verified", "nextSlot": 2,
                         "live": [], "committed": [bad], "conflicted": [] })),
            Err("records/facts-malformed")
        );
    }
}
