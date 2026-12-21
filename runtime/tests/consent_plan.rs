//! F03 — consent to external requirements, as the spec states it.
//!
//! Nothing here installs, asks, spawns or reads an environment: every fact is a
//! stated value and every answer is a verdict. All identifiers are dummy
//! labels.

use aigentry_runtime::consent_plan::{
    decide, plan, required, Answer, Answered, AskReason, Reply, Requirement, Shown, StepFacts,
    Unobserved, Verdict,
};

fn gh() -> Requirement {
    Requirement::new("gh", "2.40")
}

fn tmux() -> Requirement {
    Requirement::new("tmux", "3.4")
}

/// A step that needs `gh`, with the two observations as given.
fn step(shown: Shown, answered: Answered) -> StepFacts {
    StepFacts {
        step: "login-gh".to_string(),
        requires: gh(),
        shown,
        answered,
    }
}

fn answered(reply: Reply, about: Requirement) -> Answered {
    Answered::Answered(Answer { reply, about })
}

/// Shown, asked, approved for exactly this requirement and version.
fn approved() -> StepFacts {
    step(Shown::Shown, answered(Reply::Approved, gh()))
}

// ── not-observed is its own value ─────────────────────────────────────────

/// Silence is undetermined, and says which fact is missing. It is never
/// "nobody asked", never "not shown", and never agreement.
#[test]
fn f03_nothing_observed_is_undetermined_and_not_agreement() {
    // Defaults are the unobserved values, so a fact nobody filled in holds.
    assert_eq!(Shown::default(), Shown::NotObserved);
    assert_eq!(Answered::default(), Answered::NotObserved);

    assert_eq!(
        decide(&step(Shown::NotObserved, answered(Reply::Approved, gh()))),
        Verdict::Undetermined(Unobserved::Presentation),
        "an approval cannot stand in for the record of showing it"
    );
    assert_eq!(
        decide(&step(Shown::Shown, Answered::NotObserved)),
        Verdict::Undetermined(Unobserved::Answer)
    );
    assert!(!Verdict::Undetermined(Unobserved::Answer).may_proceed());
    assert!(!Verdict::Undetermined(Unobserved::Presentation).may_proceed());
}

/// Observed "nobody asked" is a question to put, not a verdict to act on, and
/// it is distinct from nobody having recorded it.
#[test]
fn f03_nobody_asked_is_distinct_from_unrecorded() {
    assert_eq!(
        decide(&step(Shown::Shown, Answered::NobodyAsked)),
        Verdict::MustAsk(AskReason::NobodyAsked)
    );
    assert_ne!(
        decide(&step(Shown::Shown, Answered::NobodyAsked)),
        decide(&step(Shown::Shown, Answered::NotObserved))
    );
}

// ── an answer belongs to the requirement it was given for ──────────────────

/// An answer for another requirement, or another version of this one, is not
/// an answer here — whatever the reply was.
#[test]
fn f03_an_answer_for_another_requirement_is_not_an_answer_here() {
    for reply in [Reply::Approved, Reply::Refused, Reply::Cancelled] {
        assert_eq!(
            decide(&step(Shown::Shown, answered(reply, tmux()))),
            Verdict::MustAsk(AskReason::AnotherRequirement),
            "{reply:?} about tmux says nothing about gh"
        );
        assert_eq!(
            decide(&step(
                Shown::Shown,
                answered(reply, Requirement::new("gh", "2.41"))
            )),
            Verdict::MustAsk(AskReason::AnotherVersion),
            "{reply:?} about another version is not about this one"
        );
    }
}

/// Agreement to something the user never saw is not consent to it, and that is
/// reported as its own cause rather than as a missing question.
#[test]
fn f03_an_answer_to_an_unseen_requirement_must_be_asked_again() {
    assert_eq!(
        decide(&step(Shown::NotShown, answered(Reply::Approved, gh()))),
        Verdict::MustAsk(AskReason::NotShown)
    );
}

// ── the four answers ──────────────────────────────────────────────────────

/// Shown, asked, approved for exactly this requirement: proceed. Refused: no.
/// Cancelled: a new choice is needed and nothing runs (F03-R).
#[test]
fn f03_the_reply_decides_only_when_everything_else_lines_up() {
    assert_eq!(decide(&approved()), Verdict::MayProceed);
    assert!(Verdict::MayProceed.may_proceed());
    assert_eq!(
        decide(&step(Shown::Shown, answered(Reply::Refused, gh()))),
        Verdict::Refused
    );
    assert_eq!(
        decide(&step(Shown::Shown, answered(Reply::Cancelled, gh()))),
        Verdict::MustAsk(AskReason::Cancelled),
        "a cancelled question is not a refusal and is not a licence"
    );
    assert!(!Verdict::Refused.may_proceed());
    assert!(!Verdict::MustAsk(AskReason::Cancelled).may_proceed());
}

// ── whole plans ───────────────────────────────────────────────────────────

/// One verdict per requirement and one per step; a step is blocked when its
/// requirement is blocked, even if the block was stated by another step.
#[test]
fn f03_a_requirement_is_only_clear_when_every_step_needing_it_is() {
    let steps = vec![
        approved(),
        StepFacts {
            step: "push-gh".to_string(),
            requires: gh(),
            shown: Shown::Shown,
            answered: answered(Reply::Refused, gh()),
        },
        StepFacts {
            step: "split-tmux".to_string(),
            requires: tmux(),
            shown: Shown::Shown,
            answered: answered(Reply::Approved, tmux()),
        },
    ];
    let plan = plan(&steps);

    assert_eq!(plan.requirement(&gh()), Some(Verdict::Refused));
    assert_eq!(plan.requirement(&tmux()), Some(Verdict::MayProceed));
    // The approved step is still blocked: the requirement it needs is refused.
    assert_eq!(plan.step("login-gh"), Some(Verdict::Refused));
    assert!(!plan.step_may_proceed("login-gh"));
    assert!(plan.step_may_proceed("split-tmux"));
    assert_eq!(
        plan.blocked_steps(),
        vec!["login-gh".to_string(), "push-gh".to_string()]
    );
    assert!(!plan.all_may_proceed());

    // A requirement nobody needs, and a step nobody stated, are absent — and
    // absent is never permission.
    assert_eq!(plan.requirement(&Requirement::new("brew", "4")), None);
    assert_eq!(plan.step("install-brew"), None);
    assert!(!plan.step_may_proceed("install-brew"));
    assert_eq!(required(&steps).len(), 2);
}

/// The strictest statement wins however the steps are ordered, and an
/// unobserved fact outranks a merely unanswered question.
#[test]
fn f03_combining_two_statements_is_order_independent() {
    let unobserved = StepFacts {
        step: "b".to_string(),
        requires: gh(),
        shown: Shown::Shown,
        answered: Answered::NotObserved,
    };
    let unasked = StepFacts {
        step: "a".to_string(),
        requires: gh(),
        shown: Shown::Shown,
        answered: Answered::NobodyAsked,
    };
    let forward = plan(&[unasked.clone(), unobserved.clone()]);
    let backward = plan(&[unobserved, unasked]);
    assert_eq!(
        forward.requirement(&gh()),
        Some(Verdict::Undetermined(Unobserved::Answer))
    );
    assert_eq!(forward.requirement(&gh()), backward.requirement(&gh()));
    assert_eq!(forward.blocked_steps(), backward.blocked_steps());
}

/// An all-clear plan proceeds, and nothing is blocked.
#[test]
fn f03_an_approved_plan_proceeds() {
    let plan = plan(&[approved()]);
    assert_eq!(plan.requirement(&gh()), Some(Verdict::MayProceed));
    assert!(plan.all_may_proceed());
    assert!(plan.blocked_steps().is_empty());
    assert_eq!(plan.requirements(), vec![(gh(), Verdict::MayProceed)]);
}
