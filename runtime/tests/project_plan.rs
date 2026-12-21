//! A05 — project create and open, as the spec states it.
//!
//! The kernel judges typed inputs only: a request kind, an approved root as an
//! opaque label, the managed template as relative labels with digests, the
//! observed tree, and any existing manifest. It reads nothing and writes
//! nothing, and no absolute path or traversal can be accepted. What a harness
//! must still do and prove is in `out/A5.md`.

use aigentry_runtime::project_plan::{
    is_entry_label, is_root_label, judge_apply, plan, plan_fingerprint, ApplyFault, ApplyResult,
    ApplyVerdict, CreatorClaims, Entry, Manifest, Observation, PlanRequest, Refusal, RequestKind,
    Step,
};

const ROOT: &str = "root-a";
const WHO: &str = "requester-1";

fn entry(label: &str, digest: &str) -> Entry {
    Entry {
        label: label.to_string(),
        digest: digest.to_string(),
    }
}

fn template() -> Vec<Entry> {
    vec![
        entry("README.md", "d-readme"),
        entry("docs/plan.md", "d-plan"),
    ]
}

fn create(observed: Vec<Entry>, manifest: Manifest) -> PlanRequest {
    PlanRequest {
        kind: RequestKind::Create,
        requester: WHO.to_string(),
        root: ROOT.to_string(),
        template: template(),
        observed: Observation::observed(observed),
        manifest,
    }
}

fn manifest_for(template: &[Entry]) -> Manifest {
    Manifest::Read {
        version: 1,
        fingerprint: plan_fingerprint(template),
        root: ROOT.to_string(),
    }
}

// ── A05-CH · the empty folder and the edited project, fixed ───────────────

/// Characterization, asserted rather than only described. There is no project
/// creation anywhere in the staged tree (see `out/A5.md`), so what is fixed
/// here is the *inputs*: the two trees the spec names — an empty folder and a
/// user-edited project — and what this kernel makes of each. Nothing is
/// compared against a predecessor, because there is no predecessor.
#[test]
fn a05_ch_an_empty_folder_and_an_edited_project_are_fixed_side_by_side() {
    let mut claims = CreatorClaims::new();

    // (1) An empty folder: nothing observed, nothing managed.
    let empty = plan(&create(vec![], Manifest::Absent), &mut claims).expect("planned");
    assert!(!empty.identity.managed);
    assert_eq!(empty.identity.manifest_fingerprint, None);
    assert!(empty.entries.iter().all(|e| e.step == Step::Add));
    assert_eq!(empty.writes.len(), 2);
    assert!(empty.conflicts.is_empty());

    // (2) A user-edited project: one managed name edited, one untouched.
    let edited = plan(
        &PlanRequest {
            requester: "requester-2".to_string(),
            root: "root-b".to_string(),
            observed: Observation::observed(vec![
                entry("README.md", "d-user-edited-it"),
                entry("docs/plan.md", "d-plan"),
                entry("docs/mine.md", "d-mine"),
            ]),
            manifest: Manifest::Read {
                version: 1,
                fingerprint: plan_fingerprint(&template()),
                root: "root-b".to_string(),
            },
            ..create(vec![], Manifest::Absent)
        },
        &mut claims,
    )
    .expect("planned");
    assert!(edited.identity.managed);
    assert_eq!(edited.conflicts, vec!["README.md".to_string()]);
    assert!(edited.writes.is_empty(), "{:?}", edited.writes);
    // A file the user added that the template does not manage is not named at
    // all: this kernel plans the template, it does not police the tree.
    assert!(edited.entries.iter().all(|e| e.label != "docs/mine.md"));
}

// ── the spec's own first case ─────────────────────────────────────────────

/// Re-running must not overwrite a user's edit.
#[test]
fn a_re_run_never_plans_over_an_edited_entry() {
    let mut claims = CreatorClaims::new();
    let observed = vec![entry("README.md", "d-edited")];
    let plan = plan(&create(observed, Manifest::Absent), &mut claims).expect("planned");
    assert_eq!(plan.entries[0].step, Step::Conflict);
    assert_eq!(plan.conflicts, vec!["README.md".to_string()]);
    assert!(
        !plan.writes.contains(&"README.md".to_string()),
        "an edited managed entry is never planned for writing"
    );
    // The missing one is still planned.
    assert_eq!(plan.writes, vec!["docs/plan.md".to_string()]);
}

// ── A05-N · create then open selects the same project ─────────────────────

#[test]
fn a05_n_create_then_open_is_the_same_project_with_no_additions() {
    let mut claims = CreatorClaims::new();
    let created = plan(&create(vec![], Manifest::Absent), &mut claims).expect("planned");
    assert_eq!(
        created.writes,
        vec!["README.md".to_string(), "docs/plan.md".to_string()]
    );
    assert!(!created.identity.managed, "nothing was managed before");

    // The harness applied it; now open the same root.
    let opened = plan(
        &PlanRequest {
            kind: RequestKind::Open,
            observed: Observation::observed(template()),
            manifest: manifest_for(&template()),
            ..create(vec![], Manifest::Absent)
        },
        &mut claims,
    )
    .expect("planned");
    assert_eq!(opened.identity.root, created.identity.root);
    assert_eq!(
        opened.identity.plan_fingerprint, created.identity.plan_fingerprint,
        "the same project is selected"
    );
    assert_eq!(
        opened.identity.manifest_fingerprint.as_deref(),
        Some(created.identity.plan_fingerprint.as_str())
    );
    assert!(opened.identity.managed);
    assert!(opened.writes.is_empty(), "no additions are planned");
    assert!(opened.entries.iter().all(|e| e.step == Step::Keep));
}

/// An open never plans an upgrade, a service start or any write — including
/// when the template has moved on since the manifest was written.
#[test]
fn a05_n_open_never_plans_an_upgrade_or_a_write() {
    let mut claims = CreatorClaims::new();
    let newer = vec![
        entry("README.md", "d-readme"),
        entry("docs/plan.md", "d-plan"),
        entry("docs/new.md", "d-new"),
    ];
    let opened = plan(
        &PlanRequest {
            kind: RequestKind::Open,
            template: newer,
            observed: Observation::observed(template()),
            manifest: manifest_for(&template()),
            ..create(vec![], Manifest::Absent)
        },
        &mut claims,
    )
    .expect("planned");
    assert!(opened.is_read_only(), "{:?}", opened.writes);
    assert_eq!(opened.entries[2].step, Step::Add, "named, but not planned");
    assert!(opened.writes.is_empty(), "an open upgrades nothing");
}

/// An open where nothing is managed is not a project.
#[test]
fn a05_n_open_without_a_manifest_is_not_a_project() {
    let mut claims = CreatorClaims::new();
    assert_eq!(
        plan(
            &PlanRequest {
                kind: RequestKind::Open,
                ..create(vec![], Manifest::Absent)
            },
            &mut claims,
        ),
        Err(Refusal::NotAProject)
    );
}

/// Discover reports what is there and plans nothing, with no template needed.
#[test]
fn a05_n_discover_plans_nothing() {
    let mut claims = CreatorClaims::new();
    let found = plan(
        &PlanRequest {
            kind: RequestKind::Discover,
            template: vec![],
            observed: Observation::observed(vec![entry("README.md", "d-edited")]),
            ..create(vec![], Manifest::Absent)
        },
        &mut claims,
    )
    .expect("planned");
    assert!(found.is_read_only());
    assert!(found.entries.is_empty());
}

// ── A05-B · a managed name with different content ─────────────────────────

/// It stays a conflict, it is never written, and the plan does not describe
/// what the user put there.
#[test]
fn a05_b_a_managed_name_with_other_content_is_a_conflict_and_is_preserved() {
    let mut claims = CreatorClaims::new();
    let observed = vec![
        entry("README.md", "d-user-wrote-this"),
        entry("docs/plan.md", "d-plan"),
    ];
    let planned = plan(&create(observed, Manifest::Absent), &mut claims).expect("planned");
    assert_eq!(planned.conflicts, vec!["README.md".to_string()]);
    assert!(planned.writes.is_empty(), "{:?}", planned.writes);
    assert_eq!(planned.entries[1].step, Step::Keep, "the match is kept");
    let rendered = format!("{planned:?}");
    assert!(
        !rendered.contains("d-user-wrote-this"),
        "the user's content is not described: {rendered}"
    );
}

/// An apply that overwrote a conflict is rejected, by name.
#[test]
fn a05_b_overwriting_a_conflict_is_rejected() {
    let mut claims = CreatorClaims::new();
    let observed = vec![entry("README.md", "d-user-wrote-this")];
    let planned = plan(&create(observed, Manifest::Absent), &mut claims).expect("planned");
    let verdict = judge_apply(
        &planned,
        &ApplyResult {
            plan_fingerprint: planned.identity.plan_fingerprint.clone(),
            written: vec!["README.md".to_string(), "docs/plan.md".to_string()],
            observed: Observation::observed(template()),
        },
        &template(),
    );
    assert_eq!(
        verdict,
        ApplyVerdict::Rejected {
            reasons: vec![ApplyFault::OverwroteConflict]
        }
    );
}

// ── A05-X · two create requests for one root ──────────────────────────────

#[test]
fn a05_x_only_one_creator_owns_changes_and_the_other_re_plans() {
    let mut claims = CreatorClaims::new();
    let first = plan(&create(vec![], Manifest::Absent), &mut claims).expect("planned");
    assert_eq!(first.writes.len(), 2, "the first holds the claim");
    assert_eq!(claims.holder(ROOT), Some(WHO));

    let second = plan(
        &PlanRequest {
            requester: "requester-2".to_string(),
            ..create(vec![], Manifest::Absent)
        },
        &mut claims,
    );
    assert_eq!(second, Err(Refusal::CreatorClaimHeld), "told to re-plan");
    assert_eq!(claims.holder(ROOT), Some(WHO), "and owns nothing");

    // Once the first is done, the root is free.
    claims.release(WHO);
    assert!(plan(
        &PlanRequest {
            requester: "requester-2".to_string(),
            ..create(vec![], Manifest::Absent)
        },
        &mut claims,
    )
    .is_ok());
}

/// The same requester asking twice is not a second creator.
#[test]
fn a05_x_the_same_requester_may_re_plan_its_own_root() {
    let mut claims = CreatorClaims::new();
    assert!(plan(&create(vec![], Manifest::Absent), &mut claims).is_ok());
    assert!(plan(&create(vec![], Manifest::Absent), &mut claims).is_ok());
}

/// Discover and open never take the claim.
#[test]
fn a05_x_a_read_only_request_never_takes_the_creator_claim() {
    let mut claims = CreatorClaims::new();
    plan(
        &PlanRequest {
            kind: RequestKind::Open,
            observed: Observation::observed(template()),
            manifest: manifest_for(&template()),
            ..create(vec![], Manifest::Absent)
        },
        &mut claims,
    )
    .expect("planned");
    assert_eq!(claims.holder(ROOT), None);
}

// ── A05-R · resuming after a cancel, with a user edit in between ───────────

/// Re-planning keeps the edited entry and plans only what is missing, by
/// comparing the plan fingerprint with what exists.
#[test]
fn a05_r_resuming_keeps_the_edit_and_plans_only_what_is_missing() {
    let mut claims = CreatorClaims::new();
    let full = vec![
        entry("README.md", "d-readme"),
        entry("docs/plan.md", "d-plan"),
        entry("docs/notes.md", "d-notes"),
    ];
    let first = plan(
        &PlanRequest {
            template: full.clone(),
            ..create(vec![], Manifest::Absent)
        },
        &mut claims,
    )
    .expect("planned");

    // The apply was cancelled after one entry, and the user then edited it.
    let after_cancel = ApplyResult {
        plan_fingerprint: first.identity.plan_fingerprint.clone(),
        written: vec!["README.md".to_string()],
        observed: Observation::observed(vec![entry("README.md", "d-readme")]),
    };
    assert_eq!(
        judge_apply(&first, &after_cancel, &full),
        ApplyVerdict::Incomplete {
            missing: vec!["docs/plan.md".to_string(), "docs/notes.md".to_string()]
        }
    );

    let resumed = plan(
        &PlanRequest {
            template: full.clone(),
            observed: Observation::observed(vec![entry("README.md", "d-user-edited-it")]),
            ..create(vec![], Manifest::Absent)
        },
        &mut claims,
    )
    .expect("planned");
    assert_eq!(resumed.conflicts, vec!["README.md".to_string()]);
    assert_eq!(
        resumed.writes,
        vec!["docs/plan.md".to_string(), "docs/notes.md".to_string()],
        "only what is missing"
    );
    assert_eq!(
        resumed.identity.plan_fingerprint, first.identity.plan_fingerprint,
        "the same plan, compared by fingerprint"
    );
}

/// An apply that claims a different plan is rejected rather than measured.
#[test]
fn a05_r_an_apply_naming_another_plan_is_rejected() {
    let mut claims = CreatorClaims::new();
    let planned = plan(&create(vec![], Manifest::Absent), &mut claims).expect("planned");
    let verdict = judge_apply(
        &planned,
        &ApplyResult {
            plan_fingerprint: "a05v1:something-else".to_string(),
            written: vec!["README.md".to_string()],
            observed: Observation::observed(vec![entry("README.md", "d-readme")]),
        },
        &template(),
    );
    assert_eq!(
        verdict,
        ApplyVerdict::Rejected {
            reasons: vec![ApplyFault::FingerprintMismatch]
        }
    );
}

/// A complete apply is complete, and writing an unplanned label is not.
#[test]
fn a05_r_an_apply_is_judged_against_exactly_what_was_planned() {
    let mut claims = CreatorClaims::new();
    let planned = plan(&create(vec![], Manifest::Absent), &mut claims).expect("planned");
    let good = ApplyResult {
        plan_fingerprint: planned.identity.plan_fingerprint.clone(),
        written: planned.writes.clone(),
        observed: Observation::observed(template()),
    };
    assert_eq!(
        judge_apply(&planned, &good, &template()),
        ApplyVerdict::Complete
    );

    let extra = ApplyResult {
        written: vec!["README.md".to_string(), "docs/extra.md".to_string()],
        ..good.clone()
    };
    assert_eq!(
        judge_apply(&planned, &extra, &template()),
        ApplyVerdict::Rejected {
            reasons: vec![ApplyFault::WroteUnplannedEntry]
        }
    );

    let wrong_content = ApplyResult {
        observed: Observation::observed(vec![entry("README.md", "d-not-what-was-planned")]),
        ..good
    };
    assert_eq!(
        judge_apply(&planned, &wrong_content, &template()),
        ApplyVerdict::Rejected {
            reasons: vec![ApplyFault::ContentNotAsPlanned]
        }
    );
}

// ── unknown is never clean, and a changed root invalidates the plan ───────

/// An unreadable manifest refuses every change, create or open.
#[test]
fn an_unreadable_manifest_refuses_every_change() {
    let mut claims = CreatorClaims::new();
    for kind in [
        RequestKind::Discover,
        RequestKind::Create,
        RequestKind::Open,
    ] {
        assert_eq!(
            plan(
                &PlanRequest {
                    kind,
                    ..create(vec![], Manifest::Unreadable)
                },
                &mut claims,
            ),
            Err(Refusal::ManifestUnreadable),
            "{kind:?}"
        );
    }
    assert_eq!(claims.holder(ROOT), None, "and nothing was claimed");
}

/// A manifest version this kernel does not understand is refused, not guessed.
#[test]
fn an_unknown_manifest_version_refuses_every_change() {
    let mut claims = CreatorClaims::new();
    assert_eq!(
        plan(
            &create(
                vec![],
                Manifest::Read {
                    version: 99,
                    fingerprint: plan_fingerprint(&template()),
                    root: ROOT.to_string(),
                },
            ),
            &mut claims,
        ),
        Err(Refusal::ManifestVersionUnknown)
    );
}

/// A manifest belonging to another root means the root changed: refuse and
/// let A04 re-approve.
#[test]
fn a_changed_root_invalidates_the_plan() {
    let mut claims = CreatorClaims::new();
    assert_eq!(
        plan(
            &create(
                vec![],
                Manifest::Read {
                    version: 1,
                    fingerprint: plan_fingerprint(&template()),
                    root: "root-b".to_string(),
                },
            ),
            &mut claims,
        ),
        Err(Refusal::RootChanged)
    );
}

/// Nothing outside the closed alphabet is accepted, and nothing is echoed.
#[test]
fn no_absolute_path_or_traversal_can_be_accepted() {
    for good in ["README.md", "docs/plan.md", "a_b-c.d/e", &"x".repeat(64)] {
        assert!(is_entry_label(good), "{good}");
    }
    for bad in [
        "",
        "/etc/passwd",
        "../secrets",
        "docs/../../etc",
        "docs//plan.md",
        "docs/",
        "./plan.md",
        "C:\\win",
        "has space",
        "유니코드",
        &"x".repeat(65),
    ] {
        assert!(!is_entry_label(bad), "{bad:?}");
    }
    assert!(is_root_label("root-a"));
    assert!(!is_root_label("/abs/root"));

    let mut claims = CreatorClaims::new();
    let refusal = plan(
        &PlanRequest {
            template: vec![entry("../../etc/passwd", "d")],
            ..create(vec![], Manifest::Absent)
        },
        &mut claims,
    );
    assert_eq!(refusal, Err(Refusal::TemplateEntryNotALabel));
    let rendered = format!("{refusal:?}");
    assert!(!rendered.contains("passwd"), "{rendered}");

    let observed_bad = plan(
        &create(vec![entry("/etc/passwd", "d")], Manifest::Absent),
        &mut claims,
    );
    assert_eq!(observed_bad, Err(Refusal::ObservedEntryNotALabel));
    assert!(!format!("{observed_bad:?}").contains("passwd"));
    assert_eq!(claims.holder(ROOT), None, "a refusal claims nothing");
}

/// The fingerprint identifies the template, and changes when it does.
#[test]
fn the_plan_fingerprint_follows_the_template() {
    let a = plan_fingerprint(&template());
    assert_eq!(a, plan_fingerprint(&template()), "stable");
    let reordered = vec![template()[1].clone(), template()[0].clone()];
    assert_eq!(a, plan_fingerprint(&reordered), "order-independent");
    let changed = vec![entry("README.md", "d-other"), template()[1].clone()];
    assert_ne!(a, plan_fingerprint(&changed), "a digest change shows");
    let renamed = vec![entry("READYOU.md", "d-readme"), template()[1].clone()];
    assert_ne!(a, plan_fingerprint(&renamed), "a label change shows");
}

/// A create with nothing to create is refused rather than called done.
#[test]
fn an_empty_template_is_refused_for_a_create() {
    let mut claims = CreatorClaims::new();
    assert_eq!(
        plan(
            &PlanRequest {
                template: vec![],
                ..create(vec![], Manifest::Absent)
            },
            &mut claims,
        ),
        Err(Refusal::EmptyTemplate)
    );
}

/// A duplicated template label is a malformed template, not a last-one-wins.
#[test]
fn a_duplicated_template_label_is_refused() {
    let mut claims = CreatorClaims::new();
    assert_eq!(
        plan(
            &PlanRequest {
                template: vec![entry("README.md", "d1"), entry("README.md", "d2")],
                ..create(vec![], Manifest::Absent)
            },
            &mut claims,
        ),
        Err(Refusal::DuplicateTemplateEntry)
    );
}

/// B1 (Red recorded on unchanged a5, where the only way to say "not listed"
/// was an empty list): a tree nobody listed refuses, and an observed-empty
/// tree is a different fact that still creates.
#[test]
fn a05_b1_an_unobserved_tree_is_not_an_empty_one() {
    let mut claims = CreatorClaims::new();

    // Not listed: refused, nothing planned, and no claim taken.
    let mut request = create(vec![], Manifest::Absent);
    request.observed = Observation::NotObserved;
    assert_eq!(
        plan(&request, &mut claims),
        Err(Refusal::TreeNotObserved),
        "an unlisted tree must refuse, not plan writes"
    );
    assert_eq!(
        claims.holder(ROOT),
        None,
        "a refusal must leave no creator claim"
    );

    // Listed and empty: the ordinary create, unchanged.
    let request = create(vec![], Manifest::Absent);
    assert_eq!(request.observed, Observation::ObservedEmpty);
    let planned = plan(&request, &mut claims).expect("an empty folder is creatable");
    assert_eq!(planned.writes, vec!["README.md", "docs/plan.md"]);
}

/// Every kind refuses on an unlisted tree, not only the writing one: a plan
/// whose steps came from silence would report `Add` for files that are there.
#[test]
fn a05_b1_no_request_kind_proceeds_on_an_unlisted_tree() {
    for kind in [
        RequestKind::Create,
        RequestKind::Open,
        RequestKind::Discover,
    ] {
        let mut claims = CreatorClaims::new();
        let request = PlanRequest {
            kind,
            requester: WHO.to_string(),
            root: ROOT.to_string(),
            template: template(),
            observed: Observation::NotObserved,
            manifest: manifest_for(&template()),
        };
        assert_eq!(
            plan(&request, &mut claims),
            Err(Refusal::TreeNotObserved),
            "{kind:?} proceeded on a tree nobody listed"
        );
        assert_eq!(claims.holder(ROOT), None);
    }
}

/// The observation type says what it means, and cannot say two things at once.
#[test]
fn a05_b1_an_observation_states_exactly_one_fact() {
    assert_eq!(Observation::observed(vec![]), Observation::ObservedEmpty);
    assert_eq!(Observation::NotObserved.entries(), None);
    assert!(!Observation::NotObserved.is_observed());
    assert_eq!(Observation::ObservedEmpty.entries(), Some(&[][..]));
    assert!(Observation::ObservedEmpty.is_observed());
    let one = vec![entry("README.md", "d-readme")];
    assert_eq!(
        Observation::observed(one.clone()),
        Observation::Observed(one.clone())
    );
    assert_eq!(Observation::observed(one.clone()).entries(), Some(&one[..]));
}

/// The same silence in an apply result: an apply nobody checked is rejected,
/// never reported complete.
#[test]
fn a05_b1_an_unchecked_apply_is_never_complete() {
    let mut claims = CreatorClaims::new();
    let request = create(vec![], Manifest::Absent);
    let planned = plan(&request, &mut claims).expect("creatable");

    let unchecked = ApplyResult {
        plan_fingerprint: planned.identity.plan_fingerprint.clone(),
        written: planned.writes.clone(),
        observed: Observation::NotObserved,
    };
    match judge_apply(&planned, &unchecked, &template()) {
        ApplyVerdict::Rejected { reasons } => {
            assert!(reasons.contains(&ApplyFault::TreeNotObserved));
        }
        other => panic!("an unchecked apply must be rejected, got {other:?}"),
    }

    // Checked and complete is still complete.
    let checked = ApplyResult {
        plan_fingerprint: planned.identity.plan_fingerprint.clone(),
        written: planned.writes.clone(),
        observed: Observation::observed(template()),
    };
    assert_eq!(
        judge_apply(&planned, &checked, &template()),
        ApplyVerdict::Complete
    );
}

/// The resume-after-cancel rule needs a real listing: an edit made after the
/// cancel is caught as a conflict only because the tree was actually read, and
/// the unlisted case refuses instead of silently re-adding.
#[test]
fn a05_b1_resume_after_cancel_needs_a_real_listing() {
    let mut claims = CreatorClaims::new();
    let edited = create(
        vec![entry("README.md", "d-user-edited-after-the-cancel")],
        Manifest::Absent,
    );
    let planned = plan(&edited, &mut claims).expect("creatable");
    assert_eq!(planned.conflicts, vec!["README.md"]);
    assert_eq!(planned.writes, vec!["docs/plan.md"]);

    let mut unlisted = edited.clone();
    unlisted.observed = Observation::NotObserved;
    let mut claims = CreatorClaims::new();
    assert_eq!(
        plan(&unlisted, &mut claims),
        Err(Refusal::TreeNotObserved),
        "without a listing the edit is invisible and would be overwritten"
    );
}
