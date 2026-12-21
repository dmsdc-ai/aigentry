//! I07 — the release candidate verdict, as the spec states it.
//!
//! Nothing here publishes, installs, signs or reads a file. Every revision,
//! check and target below is a dummy label.

use aigentry_runtime::candidate_verdict::{
    judge, verdict, Blocker, CheckRow, Evidence, Outcome, RanOn, Reason, Verdict,
};
use aigentry_runtime::gates;
use serde_json::json;

const REV: &str = "1.2.3";

fn row(check: &str, outcome: Outcome, ran_on: RanOn) -> CheckRow {
    CheckRow {
        check: check.to_string(),
        outcome,
        ran_on,
    }
}

fn on(revision: &str) -> RanOn {
    RanOn::Revision(revision.to_string())
}

fn blocker(check: &str, reason: Reason) -> Blocker {
    Blocker {
        check: check.to_string(),
        reason,
    }
}

/// Every required check passing on this exact revision.
fn complete() -> Evidence {
    Evidence {
        candidate: REV.to_string(),
        required: ["ci", "signature", "install"]
            .iter()
            .map(|s| (*s).to_string())
            .collect(),
        rows: vec![
            row("ci", Outcome::Passed, on(REV)),
            row("signature", Outcome::Passed, on(REV)),
            row("install", Outcome::Passed, on(REV)),
        ],
    }
}

// ── I07-CH · what the existing gate can and cannot tell apart ─────────────

/// Characterization of `gates::dispatch("audit", I07)`, which already answers
/// part of this question. Two things it cannot express, asserted rather than
/// only described: a check that was *not run* is indistinguishable from one
/// nobody observed, and no row carries the revision its evidence ran on, so
/// evidence from another revision cannot even be stated.
#[test]
fn i07_ch_the_existing_gate_cannot_tell_not_run_from_not_observed() {
    let target = |evidence: serde_json::Value| {
        json!({
            "section": "I07",
            "candidate": {"revision": REV},
            "targets": [{
                "target": "darwin",
                "support": "supported",
                "declared_apps": [],
                "present_files": [],
                "digest_match": true,
                "evidence": evidence,
            }]
        })
    };
    let not_run = gates::dispatch(
        "audit",
        &target(json!({"ci": "not_run", "signature": "pass", "install": "pass"})),
    )
    .expect("a well-formed I07 payload");
    let unobserved = gates::dispatch(
        "audit",
        &target(json!({"signature": "pass", "install": "pass"})),
    )
    .expect("a well-formed I07 payload");
    assert_eq!(
        not_run["hold_scope"], unobserved["hold_scope"],
        "a check observed as not run and a check nobody reported are one value there"
    );
    assert_eq!(not_run["evidence_complete"], false);
    assert_eq!(unobserved["evidence_complete"], false);
    // Neither report says which revision any evidence ran on.
    assert!(not_run.get("evidence_revisions").is_none());
}

// ── the four outcomes, and the revision each ran on ───────────────────────

/// Passed, failed, not run and not observed are four values, and only one of
/// them counts. Each non-pass names its own reason.
#[test]
fn i07_only_a_pass_on_this_revision_counts() {
    assert_eq!(judge(&row("ci", Outcome::Passed, on(REV)), REV), None);
    assert_eq!(
        judge(&row("ci", Outcome::Failed, on(REV)), REV),
        Some(Reason::Failed)
    );
    assert_eq!(
        judge(&row("ci", Outcome::NotRun, on(REV)), REV),
        Some(Reason::NotRun)
    );
    assert_eq!(
        judge(&row("ci", Outcome::NotObserved, on(REV)), REV),
        Some(Reason::OutcomeNotObserved)
    );
    assert_eq!(Outcome::default(), Outcome::NotObserved);
    assert_eq!(RanOn::default(), RanOn::NotObserved);
}

/// A pass on another revision, or on a revision nobody recorded, is not a pass
/// for this candidate — and the two are different answers.
#[test]
fn i07_a_pass_on_another_revision_is_not_a_pass_here() {
    assert_eq!(
        judge(&row("ci", Outcome::Passed, on("1.2.4")), REV),
        Some(Reason::AnotherRevision)
    );
    assert_eq!(
        judge(&row("ci", Outcome::Passed, RanOn::NotObserved), REV),
        Some(Reason::RevisionNotObserved)
    );
    assert_ne!(
        judge(&row("ci", Outcome::Passed, on("1.2.4")), REV),
        judge(&row("ci", Outcome::Passed, RanOn::NotObserved), REV)
    );
}

// ── verdicts ─────────────────────────────────────────────────────────────

#[test]
fn i07_a_complete_table_on_one_revision_is_a_candidate() {
    assert_eq!(verdict(&complete()), Verdict::Candidate);
    assert!(verdict(&complete()).is_candidate());
}

/// An observed negative decides it, and the verdict carries *every* blocking
/// row — gaps included — not just the first cause.
#[test]
fn i07_not_a_candidate_lists_every_blocking_row() {
    let mut evidence = complete();
    evidence.rows[0].outcome = Outcome::Failed;
    evidence.rows[1].ran_on = on("1.2.4");
    evidence.rows[2].outcome = Outcome::NotObserved;
    assert_eq!(
        verdict(&evidence),
        Verdict::NotCandidate {
            blocking: vec![
                blocker("ci", Reason::Failed),
                blocker("install", Reason::OutcomeNotObserved),
                blocker("signature", Reason::AnotherRevision),
            ]
        }
    );
}

/// With no observed negative, an incomplete record is undetermined — never a
/// candidate, and never a rejection either.
#[test]
fn i07_gaps_alone_are_undetermined() {
    let mut evidence = complete();
    evidence.rows[0].ran_on = RanOn::NotObserved;
    // A required check with no row at all is a gap, not a pass.
    evidence.rows.remove(1);
    let got = verdict(&evidence);
    assert_eq!(
        got,
        Verdict::Undetermined {
            pending: vec![
                blocker("ci", Reason::RevisionNotObserved),
                // No row at all for "signature" — which is now its own reason,
                // distinct from a row that reports no outcome.
                blocker("signature", Reason::NoRowReported),
            ]
        }
    );
    assert!(!got.is_candidate());
}

/// A kinder second row never overwrites an observed negative, however the rows
/// are ordered, and an extra row for a check nobody required changes nothing.
#[test]
fn i07_a_second_row_cannot_rescue_a_failure() {
    let mut evidence = complete();
    evidence.rows.push(row("ci", Outcome::Passed, on(REV)));
    evidence.rows[0].outcome = Outcome::Failed;
    let forward = verdict(&evidence);
    evidence.rows.reverse();
    assert_eq!(forward, verdict(&evidence));
    assert_eq!(
        forward,
        Verdict::NotCandidate {
            blocking: vec![blocker("ci", Reason::Failed)]
        }
    );

    // A row about something nobody required is neither counted nor held
    // against the candidate.
    let mut extra = complete();
    extra.rows.push(row("telemetry", Outcome::Failed, on(REV)));
    assert_eq!(verdict(&extra), Verdict::Candidate);
}

/// An empty requirement set is not a pass of everything: a candidacy with
/// nothing required is nobody's evidence that anything ran.
#[test]
fn i07_nothing_required_is_undetermined_not_a_candidate() {
    let empty = Evidence {
        candidate: REV.to_string(),
        ..Evidence::default()
    };
    assert_eq!(
        verdict(&empty),
        Verdict::Undetermined {
            pending: Vec::new()
        }
    );
    assert!(!verdict(&empty).is_candidate());
}

/// The verdict type cannot say "complete", "released" or "approved", so no
/// input produces one. Asserted over the three answers this kernel can give.
#[test]
fn i07_no_input_produces_a_verdict_of_complete() {
    let mut failed = complete();
    failed.rows[0].outcome = Outcome::Failed;
    let mut gap = complete();
    gap.rows[0].outcome = Outcome::NotObserved;
    for evidence in [complete(), failed, gap] {
        let got = verdict(&evidence);
        let rendered = format!("{got:?}").to_lowercase();
        for word in ["complete", "released", "approved", "published"] {
            assert!(
                !rendered.contains(word),
                "no verdict may read as {word}: {rendered}"
            );
        }
    }
}

/// A candidate with no revision label is never a candidate, however complete
/// the table reads — including the case where every row claims to have run on
/// the same blank label. It is a gap, not a rejection: nothing was observed to
/// be wrong with the build.
#[test]
fn i07_a_nameless_candidate_is_never_a_candidate() {
    for label in ["", "   "] {
        let mut evidence = complete();
        evidence.candidate = label.to_string();
        for row in &mut evidence.rows {
            row.ran_on = on(label);
        }
        let got = verdict(&evidence);
        assert!(!got.is_candidate(), "label {label:?}");
        assert_eq!(
            got,
            Verdict::Undetermined {
                pending: vec![
                    blocker("ci", Reason::CandidateNotNamed),
                    blocker("install", Reason::CandidateNotNamed),
                    blocker("signature", Reason::CandidateNotNamed),
                ]
            },
            "label {label:?}"
        );
    }
}

/// A row that ran on a blank revision names no revision: it is neither this
/// one nor another one, and it never counts as a pass.
#[test]
fn i07_a_row_on_a_blank_revision_counts_for_nothing() {
    assert_eq!(
        judge(&row("ci", Outcome::Passed, on("")), REV),
        Some(Reason::RevisionNotNamed)
    );
    assert_eq!(
        judge(&row("ci", Outcome::Passed, on("  ")), REV),
        Some(Reason::RevisionNotNamed)
    );
    // Told apart from both neighbouring answers.
    assert_ne!(
        judge(&row("ci", Outcome::Passed, on("")), REV),
        judge(&row("ci", Outcome::Passed, on("1.2.4")), REV)
    );
    assert_ne!(
        judge(&row("ci", Outcome::Passed, on("")), REV),
        judge(&row("ci", Outcome::Passed, RanOn::NotObserved), REV)
    );
    assert!(!Reason::RevisionNotNamed.is_observed());

    let mut evidence = complete();
    for r in &mut evidence.rows {
        if r.check == "ci" {
            r.ran_on = on("");
        }
    }
    assert_eq!(
        verdict(&evidence),
        Verdict::Undetermined {
            pending: vec![blocker("ci", Reason::RevisionNotNamed)]
        }
    );
}

/// A row reporting no outcome is a different state of the record from a
/// required check nobody filed a row for, and the verdict says which.
#[test]
fn i07_a_reported_silence_is_not_a_missing_row() {
    let mut evidence = complete();
    for r in &mut evidence.rows {
        if r.check == "install" {
            r.outcome = Outcome::NotObserved;
        }
    }
    evidence.rows.retain(|r| r.check != "signature");
    assert_eq!(
        verdict(&evidence),
        Verdict::Undetermined {
            pending: vec![
                blocker("install", Reason::OutcomeNotObserved),
                blocker("signature", Reason::NoRowReported),
            ]
        }
    );
    assert_ne!(Reason::OutcomeNotObserved, Reason::NoRowReported);
    assert!(!Reason::NoRowReported.is_observed());

    // And once a row exists, the answer stops saying nobody reported: a row
    // whose outcome is silent replaces the seed, in either direction.
    let mut twice = complete();
    twice.rows.retain(|r| r.check != "install");
    twice
        .rows
        .push(row("install", Outcome::NotObserved, on(REV)));
    twice
        .rows
        .push(row("install", Outcome::NotObserved, on(REV)));
    assert_eq!(
        verdict(&twice),
        Verdict::Undetermined {
            pending: vec![blocker("install", Reason::OutcomeNotObserved)]
        }
    );
}
