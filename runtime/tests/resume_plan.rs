//! G06 — resume after an interruption, against the contract the spec states.
//!
//! Every case here cites `../in/G.md` (G06, `:123-142`) or `../in/12-recovery.md`
//! (REC02 step 3, REC03 step 2). Nothing is executed: this kernel answers a
//! state and the step a resume may continue from, and it never switches
//! anything (`G.md:153` stands).

use aigentry_runtime::resume_plan::{
    decide, Blocked, Decision, Facts, Observed, ProgressRecord, Step, RECORD_FORMAT,
};

fn record(step: Step) -> ProgressRecord {
    ProgressRecord {
        format: RECORD_FORMAT,
        job: "downgrade".to_string(),
        source_binding: "source-a".to_string(),
        target_format: "v1".to_string(),
        temporary_identity: "candidate-store".to_string(),
        publication_identity: "target-b".to_string(),
        last_durable_step: step,
    }
}

fn facts(step: Step, published: bool) -> Facts {
    Facts {
        ownership: Observed::Present(true),
        record: Observed::Present(record(step)),
        source_binding_now: Observed::Present("source-a".to_string()),
        publication_identity_now: Observed::Present("target-b".to_string()),
        published_target: Observed::Present(published),
        cancelled: Observed::Present(false),
    }
}

#[test]
fn g06_n_a_valid_preparing_record_resumes_at_its_next_step() {
    // G06-N: inputs and the temporary result are bound and valid; resume
    // verifies and then publishes exactly once.
    let answer = decide(&facts(Step::TemporaryVerified, false));
    assert_eq!(
        answer,
        Decision::Preparing {
            resumable: Step::Published
        }
    );
}

#[test]
fn g06_n_an_untouched_job_is_not_started_and_resumes_at_the_first_step() {
    let answer = decide(&facts(Step::NotStarted, false));
    assert_eq!(
        answer,
        Decision::NotStarted {
            resumable: Step::InputsValidated
        }
    );
}

#[test]
fn g06_b_a_completed_job_resumed_again_returns_the_same_completion() {
    // G06-B: repeated resume of a completed job — the same completion, and no
    // new target or slot is implied by the answer.
    let answer = decide(&facts(Step::PublicationConfirmed, true));
    assert_eq!(answer, Decision::Complete);
    assert_eq!(decide(&facts(Step::PublicationConfirmed, true)), answer);
}

#[test]
fn g06_x_a_substituted_target_is_blocked_and_never_overwritten() {
    // G06-X: the identity the record points at has changed. Block; the kernel
    // answers no step at all, so nothing can be deleted or overwritten on it.
    let mut f = facts(Step::TemporaryVerified, false);
    f.publication_identity_now = Observed::Present("target-c".to_string());
    assert_eq!(
        decide(&f),
        Decision::Blocked {
            reason: Blocked::TargetSubstituted
        }
    );
}

#[test]
fn a_drifted_source_is_blocked() {
    let mut f = facts(Step::InputsValidated, false);
    f.source_binding_now = Observed::Present("source-z".to_string());
    assert_eq!(
        decide(&f),
        Decision::Blocked {
            reason: Blocked::SourceDrifted
        }
    );
}

#[test]
fn g06_r_a_cancel_after_publication_reports_both_the_publication_and_the_cancel() {
    // G06-R: stopped after publication and before the completion record, then
    // cancelled during the resume. The published material is preserved and the
    // answer carries both facts; nothing is retried.
    let mut f = facts(Step::Published, true);
    f.cancelled = Observed::Present(true);
    assert_eq!(decide(&f), Decision::Cancelled { published: true });
}

#[test]
fn g06_r_a_cancel_before_publication_says_nothing_was_published() {
    let mut f = facts(Step::InputsValidated, false);
    f.cancelled = Observed::Present(true);
    assert_eq!(decide(&f), Decision::Cancelled { published: false });
}

#[test]
fn the_real_publication_may_be_ahead_of_the_record_and_is_never_copied_again() {
    // `G.md:129`: the publication can be ahead of the record, so the record
    // alone must never authorise repeating the copy.
    let answer = decide(&facts(Step::TemporaryVerified, true));
    assert_eq!(answer, Decision::PublicationConfirmationNeeded);
}

#[test]
fn a_record_ahead_of_the_target_is_blocked_rather_than_believed() {
    let answer = decide(&facts(Step::Published, false));
    assert_eq!(
        answer,
        Decision::Blocked {
            reason: Blocked::RecordAheadOfTarget
        }
    );
}

#[test]
fn rec02_an_unread_publication_state_is_never_called_success_or_failure() {
    // REC02/`G.md:135`: when the interruption point cannot be established, the
    // answer is neither done nor failed.
    let mut f = facts(Step::TemporaryVerified, false);
    f.published_target = Observed::NotObserved;
    assert_eq!(
        decide(&f),
        Decision::Blocked {
            reason: Blocked::InterruptionPointUnknown
        }
    );
}

#[test]
fn rec03_ownership_is_reacquired_before_anything_is_reused() {
    // REC03 step 2 and `G.md:129`: ownership first, published state second.
    for ownership in [Observed::Present(false), Observed::NotObserved] {
        let mut f = facts(Step::TemporaryVerified, false);
        f.ownership = ownership;
        assert_eq!(
            decide(&f),
            Decision::Blocked {
                reason: Blocked::OwnershipNotReacquired
            }
        );
    }
}

#[test]
fn an_old_job_with_no_record_is_blocked_and_never_marked_auto_resumable() {
    let mut f = facts(Step::NotStarted, false);
    f.record = Observed::Absent;
    assert_eq!(
        decide(&f),
        Decision::Blocked {
            reason: Blocked::NoRecordForOldJob
        }
    );
}

#[test]
fn a_record_nobody_read_is_not_a_job_without_one() {
    let mut f = facts(Step::NotStarted, false);
    f.record = Observed::NotObserved;
    assert_eq!(
        decide(&f),
        Decision::Blocked {
            reason: Blocked::RecordNotRead
        }
    );
}

#[test]
fn an_unsupported_record_format_is_blocked_and_never_converted() {
    let mut f = facts(Step::TemporaryVerified, false);
    f.record = Observed::Present(ProgressRecord {
        format: RECORD_FORMAT + 1,
        ..record(Step::TemporaryVerified)
    });
    assert_eq!(
        decide(&f),
        Decision::Blocked {
            reason: Blocked::RecordFormatUnsupported
        }
    );
}

#[test]
fn a_source_or_target_identity_nobody_read_is_not_a_match() {
    let mut f = facts(Step::TemporaryVerified, false);
    f.source_binding_now = Observed::NotObserved;
    assert_eq!(
        decide(&f),
        Decision::Blocked {
            reason: Blocked::SourceNotObserved
        }
    );

    let mut g = facts(Step::TemporaryVerified, false);
    g.publication_identity_now = Observed::NotObserved;
    assert_eq!(
        decide(&g),
        Decision::Blocked {
            reason: Blocked::TargetNotObserved
        }
    );
}

#[test]
fn a_cancel_nobody_read_is_not_a_cancel_and_not_a_go_ahead() {
    let mut f = facts(Step::TemporaryVerified, false);
    f.cancelled = Observed::NotObserved;
    assert_eq!(
        decide(&f),
        Decision::Blocked {
            reason: Blocked::CancellationNotObserved
        }
    );
}

#[test]
fn every_answer_names_a_step_only_when_one_may_be_resumed() {
    // The resume UI shows the durable step and the user's next choice, never an
    // internal path (`G.md:135`): a blocked answer therefore carries no step.
    for f in [
        facts(Step::NotStarted, false),
        facts(Step::InputsValidated, false),
    ] {
        assert!(matches!(
            decide(&f),
            Decision::NotStarted { .. } | Decision::Preparing { .. }
        ));
    }
    let mut blocked = facts(Step::TemporaryVerified, false);
    blocked.ownership = Observed::Present(false);
    assert!(matches!(decide(&blocked), Decision::Blocked { .. }));
}
