//! A07 — limited status checks, as the spec states it.
//!
//! The kernel judges typed declarations and typed observations. Nothing here
//! runs a checker, reads a file, opens a connection, spawns a child or signals
//! anything: deciding what may be checked is separated from checking it, and
//! only the deciding lives in this crate. What a real harness must still prove
//! is listed in `out/A7.md`.
//!
//! Every identifier is a dummy label. The #1382 Devkit lookup change is on
//! hold and is not designed or touched here.

use aigentry_runtime::status_checks::{
    is_label, run, run_cancelled, Action, Budget, Cancellation, Check, Forbidden, LocalTarget,
    Observation, OutboundReport, Outcome, Overall, Reason, Requirement, Status, Target,
};

const BUDGET: Budget = Budget { limit_ms: 1_000 };

fn required(id: &str) -> Check {
    Check {
        id: id.to_string(),
        requirement: Requirement::Required,
        target: Target::Local(LocalTarget::InstalledArtifact),
        needs_external_download: false,
    }
}

fn optional(id: &str) -> Check {
    Check {
        requirement: Requirement::Optional,
        ..required(id)
    }
}

fn saw(id: &str, outcome: Outcome, elapsed_ms: u64) -> Observation {
    Observation {
        id: id.to_string(),
        outcome,
        elapsed_ms,
        owned_child: None,
        // Watched, and nothing left the host: the ordinary local case.
        outbound: OutboundReport::ReportedNone,
    }
}

// ── the spec's own first Red ───────────────────────────────────────────────

/// An empty cache must never lead to a download.
#[test]
fn an_empty_cache_never_leads_to_a_download() {
    let checks = [Check {
        needs_external_download: true,
        ..required("devkit")
    }];
    // The cache is empty: there is no observation for this check at all.
    let report = run(&checks, BUDGET, &[]);
    assert!(
        report.external_requests.is_confirmed_none(),
        "no external request is made"
    );
    assert!(!report.rows[0].invoked, "the checker is never invoked");
    assert_eq!(report.rows[0].reason, Reason::LocalNotInstalled);
    assert_eq!(report.rows[0].next, Action::InstallLocally);
    assert_eq!(report.rows[0].status, Status::Complete);
}

// ── A07-X · a checker that would download, and the forbidden vocabulary ────

/// The same, stated as A07-X: not invoked, local-not-installed, zero requests.
#[test]
fn a07_x_a_checker_needing_a_download_is_not_invoked_and_leaves_a_local_reason() {
    let checks = [
        required("telepty"),
        Check {
            needs_external_download: true,
            ..required("devkit")
        },
    ];
    let report = run(&checks, BUDGET, &[saw("telepty", Outcome::Present, 5)]);
    assert!(report.external_requests.is_confirmed_none());
    assert!(report.rows[0].invoked, "the local check did run");
    assert!(!report.rows[1].invoked);
    assert_eq!(report.rows[1].reason, Reason::LocalNotInstalled);
    assert_eq!(report.overall, Overall::Failed, "a required one is missing");
}

/// npm exec, registry requests, audit sends, key generation and daemon
/// changes are outside the vocabulary: refused, nothing invoked, nothing sent.
#[test]
fn a07_x_the_forbidden_vocabulary_is_refused_and_never_invoked() {
    for forbidden in [
        Forbidden::NpmExec,
        Forbidden::RegistryRequest,
        Forbidden::AuditSend,
        Forbidden::KeyGeneration,
        Forbidden::DaemonChange,
    ] {
        let checks = [Check {
            target: Target::NotPermitted(forbidden),
            ..required("declared")
        }];
        let report = run(&checks, BUDGET, &[saw("declared", Outcome::Present, 1)]);
        assert!(
            report.external_requests.is_confirmed_none(),
            "{forbidden:?}"
        );
        assert!(!report.rows[0].invoked, "{forbidden:?} is never invoked");
        assert_eq!(
            report.rows[0].reason,
            Reason::OutsidePermittedVocabulary(forbidden)
        );
        assert_eq!(report.rows[0].next, Action::WithdrawDeclaration);
        assert_ne!(report.overall, Overall::Ok, "and it is never a pass");
    }
}

// ── A07-N · a normal check and a missing required tool together ────────────

/// Two rows come out, and the failing one carries a recovery action.
#[test]
fn a07_n_a_healthy_check_and_a_missing_required_tool_give_two_rows() {
    let checks = [required("telepty"), required("brain")];
    let report = run(
        &checks,
        BUDGET,
        &[
            saw("telepty", Outcome::Present, 4),
            saw("brain", Outcome::Missing, 7),
        ],
    );
    assert_eq!(report.rows.len(), 2);
    assert_eq!(report.rows[0].reason, Reason::LocallyInstalled);
    assert_eq!(report.rows[0].next, Action::None);
    assert_eq!(report.rows[0].elapsed_ms, 4);
    assert_eq!(report.rows[1].reason, Reason::LocalNotInstalled);
    assert_eq!(
        report.rows[1].next,
        Action::InstallLocally,
        "a recovery step"
    );
    assert_eq!(report.rows[1].elapsed_ms, 7);
    assert_eq!(report.overall, Overall::Failed);
    assert!(report.unfinished.is_empty());
    assert!(report.external_requests.is_confirmed_none());
}

/// A broken local install is a failure with its own repair action.
#[test]
fn a07_n_a_broken_local_install_asks_for_a_repair_not_an_install() {
    let report = run(
        &[required("telepty")],
        BUDGET,
        &[saw("telepty", Outcome::Broken, 3)],
    );
    assert_eq!(report.rows[0].reason, Reason::LocalInstallBroken);
    assert_eq!(report.rows[0].next, Action::RepairLocalInstall);
    assert_eq!(report.overall, Overall::Failed);
}

// ── A07-B · optional unsupported, and an unanswered required check ─────────

/// An optional feature being unsupported is not a required failure.
#[test]
fn a07_b_an_unsupported_optional_feature_is_not_a_required_failure() {
    let report = run(
        &[required("telepty"), optional("aterm")],
        BUDGET,
        &[
            saw("telepty", Outcome::Present, 2),
            saw("aterm", Outcome::Unsupported, 2),
        ],
    );
    assert_eq!(report.rows[1].reason, Reason::FeatureUnsupported);
    assert_eq!(report.rows[1].next, Action::NoneUnsupported);
    assert_eq!(report.overall, Overall::Ok, "the required one is fine");
}

/// An optional tool that is simply missing also decides nothing.
#[test]
fn a07_b_a_missing_optional_tool_does_not_fail_the_run() {
    let report = run(
        &[required("telepty"), optional("aterm")],
        BUDGET,
        &[
            saw("telepty", Outcome::Present, 2),
            saw("aterm", Outcome::Missing, 2),
        ],
    );
    assert_eq!(report.rows[1].next, Action::InstallLocally);
    assert_eq!(report.overall, Overall::Ok);
}

/// An unanswered required check is unconfirmed — never passed.
#[test]
fn a07_b_an_unanswered_required_check_is_unconfirmed_never_passed() {
    let report = run(
        &[required("brain")],
        BUDGET,
        &[saw("brain", Outcome::NoAnswer, 900)],
    );
    assert_eq!(report.rows[0].status, Status::Observed);
    assert_eq!(report.rows[0].reason, Reason::Unconfirmed);
    assert_eq!(report.rows[0].next, Action::RetryAsNewRead, "a new read");
    assert_eq!(report.overall, Overall::Unconfirmed);
    assert_eq!(report.unfinished, vec!["brain".to_string()]);
}

/// A required check with no observation at all times out, unconfirmed.
#[test]
fn a07_b_a_required_check_with_no_observation_times_out_unconfirmed() {
    let report = run(&[required("brain")], BUDGET, &[]);
    assert_eq!(report.rows[0].status, Status::TimedOut);
    assert_eq!(report.rows[0].reason, Reason::Unconfirmed);
    assert_eq!(report.rows[0].elapsed_ms, BUDGET.limit_ms);
    assert_eq!(report.overall, Overall::Unconfirmed);
}

/// A required failure outranks a required unconfirmed, as B03 has it.
#[test]
fn a07_b_a_required_failure_outranks_a_required_unconfirmed() {
    let report = run(
        &[required("telepty"), required("brain")],
        BUDGET,
        &[
            saw("telepty", Outcome::Missing, 2),
            saw("brain", Outcome::NoAnswer, 3),
        ],
    );
    assert_eq!(report.overall, Overall::Failed);
}

// ── A07-R · cancelling a slow check ────────────────────────────────────────

/// Completed rows survive the cancellation, the slow one is cancelled rather
/// than failed, and only this run's own child is named for reclaim.
#[test]
fn a07_r_cancel_keeps_finished_rows_and_reclaims_only_owned_children() {
    let checks = [required("telepty"), required("brain")];
    let observations = [
        saw("telepty", Outcome::Present, 10),
        Observation {
            owned_child: Some("check-child-brain".to_string()),
            ..saw("brain", Outcome::NoAnswer, 999)
        },
    ];
    let report = run_cancelled(
        &checks,
        BUDGET,
        &observations,
        Some(Cancellation { at_ms: 50 }),
    );
    // The finished row is untouched.
    assert_eq!(report.rows[0].status, Status::Complete);
    assert_eq!(report.rows[0].reason, Reason::LocallyInstalled);
    assert_eq!(report.rows[0].elapsed_ms, 10);
    // The slow one is cancelled, and a retry is a new read request.
    assert_eq!(report.rows[1].status, Status::Cancelled);
    assert_eq!(report.rows[1].reason, Reason::CancelledByCaller);
    assert_eq!(report.rows[1].next, Action::RetryAsNewRead);
    assert_eq!(report.unfinished, vec!["brain".to_string()]);
    assert_eq!(report.overall, Overall::Cancelled);
    // Only the child this run started, and nothing else.
    assert_eq!(report.reclaim, vec!["check-child-brain".to_string()]);
    // Nothing was reported as leaving the host, but the cancelled check never
    // answered, so the run may not claim a confirmed zero.
    assert_eq!(report.external_requests.reported, 0);
    assert!(report.external_requests.partly_unknown);
}

/// A slow answer arriving after the limit never erases an earlier result.
#[test]
fn a07_r_a_late_answer_never_erases_an_earlier_result() {
    let report = run(
        &[required("telepty")],
        BUDGET,
        &[
            saw("telepty", Outcome::Present, 10),
            // The same check answering again, late and worse.
            saw("telepty", Outcome::Missing, 5_000),
        ],
    );
    assert_eq!(report.rows[0].reason, Reason::LocallyInstalled);
    assert_eq!(report.rows[0].elapsed_ms, 10);
    assert_eq!(report.overall, Overall::Ok);
}

/// An in-time answer is also not overwritten by a second in-time one: the
/// first result for a check stands.
#[test]
fn a07_r_the_first_in_time_result_for_a_check_stands() {
    let report = run(
        &[required("telepty")],
        BUDGET,
        &[
            saw("telepty", Outcome::Present, 10),
            saw("telepty", Outcome::Broken, 20),
        ],
    );
    assert_eq!(report.rows[0].reason, Reason::LocallyInstalled);
    assert_eq!(report.overall, Overall::Ok);
}

/// A check that settled in time is never reclaimed, child or no child.
#[test]
fn a07_r_a_settled_check_is_never_reclaimed() {
    let report = run(
        &[required("telepty")],
        BUDGET,
        &[Observation {
            owned_child: Some("check-child-telepty".to_string()),
            ..saw("telepty", Outcome::Present, 10)
        }],
    );
    assert!(report.reclaim.is_empty(), "{:?}", report.reclaim);
}

// ── A07-CH · what today's diagnosis does and does not answer ───────────────

/// Characterization, asserted rather than only described: the existing
/// `diagnose` route judges a pre-made component table and yields exit codes.
/// It carries no elapsed time, no next action, no lifecycle state and no
/// notion of a checker that must not be invoked — so the same facts, fed
/// here, answer questions `diagnose` cannot be asked.
#[test]
fn a07_ch_todays_table_cannot_answer_what_this_kernel_answers() {
    // The very input shape `runtime/tests/routes.rs` uses for B03: a required
    // uninstalled component, a required unknown one, an optional one.
    let checks = [
        required("telepty"),
        required("brain"),
        optional("devkit-lookup"),
    ];
    let report = run(
        &checks,
        BUDGET,
        &[
            saw("telepty", Outcome::Missing, 12),
            saw("brain", Outcome::NoAnswer, 400),
        ],
    );
    // Same verdict shape as the existing route: a required failure wins.
    assert_eq!(report.overall, Overall::Failed);
    // What today's table does not say, and this does:
    assert_eq!(report.rows[0].elapsed_ms, 12, "per-check elapsed time");
    assert_eq!(report.rows[0].next, Action::InstallLocally, "a next action");
    assert_eq!(report.rows[1].status, Status::Observed, "a lifecycle state");
    assert_eq!(
        report.rows[2].status,
        Status::TimedOut,
        "unanswered, listed"
    );
    assert_eq!(
        report.unfinished,
        vec!["brain".to_string(), "devkit-lookup".to_string()],
        "the unfinished items are named"
    );
    assert_eq!(report.external_requests.reported, 0);
    assert!(
        report.external_requests.partly_unknown,
        "two checks never answered, so the zero is not confirmed"
    );
}

/// No diagnostic can carry a path or a secret: the vocabulary is closed.
#[test]
fn no_row_can_carry_a_path_or_a_secret() {
    let report = run(
        &[Check {
            target: Target::NotPermitted(Forbidden::RegistryRequest),
            ..required("declared")
        }],
        BUDGET,
        &[],
    );
    let rendered = format!("{report:?}");
    assert!(!rendered.contains('/'), "{rendered}");
    assert!(!rendered.contains("secret"), "{rendered}");
}

// ── labels are the one place a path could ride in ──────────────────────────

/// A check id is a harness-chosen string, so it must be a label and nothing
/// else: a path in the id puts a path in the answer.
#[test]
fn a_check_id_that_is_not_a_label_is_refused_without_echoing_it() {
    let report = run(
        &[Check {
            id: "/private/var/secrets/token".to_string(),
            ..required("ignored")
        }],
        BUDGET,
        &[],
    );
    let rendered = format!("{report:?}");
    assert!(
        !rendered.contains('/'),
        "the label must not be echoed: {rendered}"
    );
    assert_eq!(report.rows[0].reason, Reason::IdNotALabel);
    assert!(!report.rows[0].invoked);
    assert_eq!(report.overall, Overall::Refused);
}

/// The alphabet is closed and bounded on both ends.
#[test]
fn the_label_alphabet_is_closed() {
    for good in ["a", "telepty", "check_1", "devkit-lookup", &"x".repeat(64)] {
        assert!(is_label(good), "{good}");
    }
    for bad in [
        "",
        &"x".repeat(65),
        "has space",
        "../etc/passwd",
        "/abs/path",
        "dot.separated",
        "유니코드",
        "nul\0byte",
    ] {
        assert!(!is_label(bad), "{bad:?}");
    }
}

/// An owned-child label that is not a label is never reclaimed, and the row
/// says so without echoing it.
#[test]
fn a_child_label_that_is_not_a_label_is_never_reclaimed() {
    let report = run(
        &[required("telepty")],
        BUDGET,
        &[Observation {
            owned_child: Some("/private/tmp/child.sock".to_string()),
            ..saw("telepty", Outcome::NoAnswer, 10)
        }],
    );
    assert!(report.reclaim.is_empty(), "{:?}", report.reclaim);
    assert_eq!(report.rows[0].reason, Reason::ChildLabelNotALabel);
    assert_eq!(report.overall, Overall::Refused);
    let rendered = format!("{report:?}");
    assert!(!rendered.contains('/'), "{rendered}");
}

// ── the outbound count is the harness's statement, not the kernel's ────────

/// A reported outbound request fails that row and the run, and can never pass.
#[test]
fn a_reported_outbound_request_fails_the_row_and_the_run() {
    let report = run(
        &[required("telepty")],
        BUDGET,
        &[Observation {
            outbound: OutboundReport::Reported(1),
            ..saw("telepty", Outcome::Present, 10)
        }],
    );
    assert_eq!(report.rows[0].reason, Reason::OutboundRequestReported);
    assert_eq!(report.rows[0].next, Action::WithdrawDeclaration);
    assert_eq!(report.overall, Overall::Refused, "never a pass");
    assert_eq!(report.external_requests.reported, 1, "and it is counted");
}

/// An invoked check with nothing reported is unconfirmed, not a zero.
#[test]
fn an_unwatched_invoked_check_is_unconfirmed_not_zero() {
    let report = run(
        &[required("telepty")],
        BUDGET,
        &[Observation {
            outbound: OutboundReport::NotReported,
            ..saw("telepty", Outcome::Present, 10)
        }],
    );
    assert_eq!(report.rows[0].reason, Reason::OutboundUnconfirmed);
    assert_eq!(report.rows[0].status, Status::Observed);
    assert_eq!(report.overall, Overall::Unconfirmed);
    assert_eq!(report.external_requests.reported, 0);
    assert!(
        report.external_requests.partly_unknown,
        "zero reported is not a confirmed zero"
    );
    assert!(!report.external_requests.is_confirmed_none());
}

/// A check that was never invoked needs no outbound report: a checker that
/// did not run cannot have reached the network.
#[test]
fn a_check_that_was_never_invoked_leaves_the_total_confirmed() {
    let report = run(
        &[Check {
            needs_external_download: true,
            ..required("devkit")
        }],
        BUDGET,
        &[],
    );
    assert!(!report.rows[0].invoked);
    assert!(report.external_requests.is_confirmed_none());
}

/// The total is a sum of what was reported, across checks.
#[test]
fn the_total_sums_what_was_reported() {
    let report = run(
        &[required("a1"), required("a2")],
        BUDGET,
        &[
            Observation {
                outbound: OutboundReport::Reported(2),
                ..saw("a1", Outcome::Present, 1)
            },
            Observation {
                outbound: OutboundReport::Reported(3),
                ..saw("a2", Outcome::Present, 2)
            },
        ],
    );
    assert_eq!(report.external_requests.reported, 5);
    assert!(!report.external_requests.partly_unknown);
    assert_eq!(report.overall, Overall::Refused);
}

/// An observation exactly at the deadline is in time.
#[test]
fn an_observation_at_the_deadline_is_in_time() {
    let report = run(
        &[required("telepty")],
        BUDGET,
        &[saw("telepty", Outcome::Present, BUDGET.limit_ms)],
    );
    assert_eq!(report.rows[0].status, Status::Complete);
    assert_eq!(report.rows[0].elapsed_ms, BUDGET.limit_ms);
}
