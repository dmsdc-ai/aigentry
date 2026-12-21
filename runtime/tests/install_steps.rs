//! F04 — install lifecycle and failure recovery.
//!
//! `ch_*` records what the staged installer answers today, measured on
//! side-effect-free paths only (`out/logs19/1501-ch-f4.log`). Everything else
//! is this kernel's own contract: F04 is a new layer, so its Reds are
//! specified-contract Reds against a recorded permissive stub, not
//! regressions. Every identifier below is a dummy label.

use aigentry_runtime::install_steps::{
    is_label, judge_run, judge_step, Agreement, Artefact, Child, Choice, Concurrent, Effect, Exit,
    FailureReason, Fingerprint, Health, Installed, LabelField, Necessity, PendingReason, Prior,
    RetryAction, RunFacts, RunRefusal, Service, ServiceOwner, StepFacts, StepOutcome,
    TouchesService, SERVICE_CHOICES, UNNAMED_STEP,
};

/// f4op2: every case built on this helper is about a step that does **not** go
/// near a running service, which used to be the default and now has to be said.
/// Stated here once rather than in each case; no assertion changed.
fn step(id: &str, necessity: Necessity) -> StepFacts {
    let mut facts = StepFacts::new(id, necessity);
    facts.touches_service = TouchesService::No;
    facts
}

/// A step that ran cleanly and left its artefact.
fn done(id: &str, necessity: Necessity) -> StepFacts {
    StepFacts {
        child: Child::Exited { status: 0 },
        artefact: Artefact::Present,
        ..step(id, necessity)
    }
}

fn run(steps: Vec<StepFacts>) -> RunFacts {
    RunFacts {
        installed: Installed::Version("1.2.3".to_string()),
        concurrent: Concurrent::NoneInProgress,
        steps,
    }
}

fn outcome(facts: &StepFacts) -> StepOutcome {
    judge_step(facts).outcome
}

// ── F04-CH · measured on side-effect-free paths ───────────────────────────

/// Measured from `../in/p4j1/modules/installer/plan.mjs` through the pure
/// `planFor` (it reads nothing; manifest, compat, index and observations are
/// all arguments). With no artifact published for a component:
///
/// | required | step.state    | blocking      | verdict | exit |
/// | -------- | ------------- | ------------- | ------- | ---- |
/// | true     | `unavailable` | `["npm-tool"]`| blocked | 1    |
/// | false    | `skipped`     | `[]`          | pass    | 0    |
///
/// So the staged planner already answers a *missing required tool* correctly:
/// non-zero exit, named in `blocking`, nothing written. This kernel agrees
/// with it, and says so here rather than claiming a defect it did not find.
///
/// Two things are **not measured**, stated plainly:
/// * The Deliberation installer the spec names (`install.js:122-129,280`) is
///   not staged anywhere under `../in`, so whether a warning and a completion
///   line appear together there, and what its real exit is, is unmeasured.
/// * `index.mjs:385-389` decides a start's exit as
///   `started && (code !== 0 || failed)`, so a result whose `started` is falsy
///   yields exit 0. Reaching it needs a child; `runStart` with `dryRun` refuses
///   first in the staged tree ("the local UI runtime is unavailable —
///   apps/server/main.mjs is not part of this package"), so it is read, not
///   measured, and is not claimed as a Red.
#[test]
fn f04_ch_a_missing_required_tool_is_already_non_zero_in_the_staged_planner() {
    // The kernel's answer for the same situation, as the comparison above.
    let required = StepFacts {
        child: Child::NotStarted {
            missing_tool: "npm".to_string(),
        },
        ..step("fetch-artifact", Necessity::Required)
    };
    let verdict = judge_run(&run(vec![required.clone()]));
    assert_eq!(verdict.exit.code(), 1, "measured staged exit for required");
    assert!(!verdict.success_line);

    let optional = StepFacts {
        necessity: Necessity::Optional,
        ..required
    };
    let verdict = judge_run(&run(vec![done("local", Necessity::Required), optional]));
    assert_eq!(
        verdict.exit.code(),
        0,
        "measured staged exit for optional: the run passes"
    );
    assert!(verdict.local_usable);
}

// ── F04-N · every required step confirmed ─────────────────────────────────

/// All required steps confirmed: the run succeeds, each step's result agrees
/// with it, and nothing about an existing service was touched.
#[test]
fn f04_n_all_required_confirmed_is_a_success_that_matches_each_step() {
    let verdict = judge_run(&run(vec![
        done("install-files", Necessity::Required),
        done("register-cli", Necessity::Required),
    ]));
    assert_eq!(verdict.exit, Exit::Ok);
    assert_eq!(verdict.exit.code(), 0);
    assert!(verdict.success_line);
    assert!(verdict.succeeded());
    assert!(verdict.local_usable);
    assert!(verdict.incomplete_required.is_empty());
    assert!(verdict.incomplete_optional.is_empty());
    for report in &verdict.steps {
        assert_eq!(report.outcome, StepOutcome::Confirmed);
        assert!(report.outcome.is_settled_well());
    }
}

/// A healthy service this install owns keeps its identity: the step does not
/// ask about it and does not restart it.
#[test]
fn f04_n_a_service_this_install_owns_keeps_its_identity() {
    let facts = StepFacts {
        touches_service: TouchesService::Yes,
        service: Service::Running {
            name: "telepty".to_string(),
            owner: Some(ServiceOwner::ThisInstall),
            healthy: Health::Healthy,
        },
        ..done("start-service", Necessity::Required)
    };
    assert_eq!(outcome(&facts), StepOutcome::Confirmed);
}

// ── F04-B · an optional wait that ran out ─────────────────────────────────

/// An optional device wait that timed out is pending with its reason, the
/// remaining steps are named, and the local part is reported separately from
/// the unfinished remote one.
#[test]
fn f04_b_an_optional_timeout_is_pending_and_local_stays_usable() {
    let verdict = judge_run(&run(vec![
        done("install-files", Necessity::Required),
        StepFacts {
            child: Child::TimedOut,
            ..step("register-device", Necessity::Optional)
        },
        step("sync-remote", Necessity::Optional),
    ]));
    assert_eq!(verdict.exit, Exit::Ok, "optional work never fails the run");
    assert!(verdict.local_usable, "the local part stands");
    assert!(
        !verdict.success_line,
        "a partial install is not announced as a success"
    );
    assert_eq!(
        verdict.incomplete_optional,
        vec!["register-device", "sync-remote"],
        "exactly which parts are incomplete, in order"
    );
    assert!(verdict.incomplete_required.is_empty());
    match &verdict.steps[1].outcome {
        StepOutcome::Pending { reason, recovery } => {
            assert_eq!(*reason, PendingReason::OptionalTimedOut);
            assert_eq!(recovery.action, RetryAction::RerunStepWithMoreTime);
            assert_eq!(recovery.step, "register-device");
            assert_eq!(recovery.missing_tool, None);
        }
        other => panic!("expected pending, got {other:?}"),
    }
}

// ── F04-X · a required step that did not run ──────────────────────────────

/// A required step whose tool was missing: non-zero exit, no success line, the
/// missing tool named, and how to retry *that* step.
#[test]
fn f04_x_a_missing_required_tool_names_the_tool_and_the_retry() {
    let verdict = judge_run(&run(vec![
        done("install-files", Necessity::Required),
        StepFacts {
            child: Child::NotStarted {
                missing_tool: "npm".to_string(),
            },
            ..step("register-cli", Necessity::Required)
        },
    ]));
    assert_eq!(verdict.exit, Exit::Failed);
    assert_eq!(verdict.exit.code(), 1);
    assert!(
        !verdict.success_line,
        "no success line, whatever else passed"
    );
    assert!(!verdict.succeeded());
    assert!(!verdict.local_usable);
    assert_eq!(verdict.incomplete_required, vec!["register-cli"]);
    match &verdict.steps[1].outcome {
        StepOutcome::Failed { reason, recovery } => {
            assert_eq!(*reason, FailureReason::ToolMissing);
            assert_eq!(recovery.missing_tool.as_deref(), Some("npm"));
            assert_eq!(
                recovery.action,
                RetryAction::InstallMissingToolThenRerunStep
            );
            assert_eq!(recovery.step, "register-cli");
        }
        other => panic!("expected a failure, got {other:?}"),
    }
    // The first step's own result still says what it was.
    assert_eq!(verdict.steps[0].outcome, StepOutcome::Confirmed);
}

/// Every way a required step can end badly makes the run non-success, whatever
/// the other steps did.
#[test]
fn f04_x_every_required_bad_ending_is_non_success() {
    let endings = [
        (
            Child::Exited { status: 3 },
            FailureReason::ChildExitedNonZero,
        ),
        (
            Child::Signalled {
                signal: "SIGKILL".to_string(),
            },
            FailureReason::ChildSignalled,
        ),
        (Child::TimedOut, FailureReason::TimedOut),
    ];
    for (child, reason) in endings {
        let verdict = judge_run(&run(vec![
            done("install-files", Necessity::Required),
            done("extra", Necessity::Optional),
            StepFacts {
                child: child.clone(),
                artefact: Artefact::Present,
                ..step("register-cli", Necessity::Required)
            },
        ]));
        assert_eq!(verdict.exit, Exit::Failed, "{child:?}");
        assert_eq!(verdict.exit.code(), 1, "{child:?}");
        assert!(!verdict.success_line, "{child:?}");
        assert!(!verdict.local_usable, "{child:?}");
        match &verdict.steps[2].outcome {
            StepOutcome::Failed { reason: got, .. } => assert_eq!(*got, reason, "{child:?}"),
            other => panic!("expected a failure for {child:?}, got {other:?}"),
        }
    }
}

/// A clean exit that left no artefact is a failure, not a success.
#[test]
fn f04_x_a_clean_exit_without_its_artefact_is_a_failure() {
    let facts = StepFacts {
        child: Child::Exited { status: 0 },
        artefact: Artefact::Absent,
        ..step("install-files", Necessity::Required)
    };
    match outcome(&facts) {
        StepOutcome::Failed { reason, recovery } => {
            assert_eq!(reason, FailureReason::ArtefactMissing);
            assert_eq!(recovery.action, RetryAction::RerunStep);
        }
        other => panic!("expected a failure, got {other:?}"),
    }
}

// ── F04-R · resuming after an interruption ────────────────────────────────

/// Same fingerprints and a healthy service: completed steps are not run again,
/// and the run still succeeds.
#[test]
fn f04_r_completed_steps_are_not_repeated_after_an_interruption() {
    let settled = |id: &str| StepFacts {
        fingerprint: Fingerprint::Unchanged,
        prior: Prior::Confirmed,
        // Nothing ran in this run — that is the point.
        child: Child::NotRun,
        ..step(id, Necessity::Required)
    };
    let verdict = judge_run(&run(vec![
        settled("install-files"),
        settled("register-cli"),
        StepFacts {
            fingerprint: Fingerprint::Changed,
            prior: Prior::Confirmed,
            child: Child::NotRun,
            ..step("write-config", Necessity::Required)
        },
    ]));
    assert_eq!(verdict.steps[0].outcome, StepOutcome::SkippedUnchanged);
    assert_eq!(verdict.steps[1].outcome, StepOutcome::SkippedUnchanged);
    assert_eq!(
        verdict.steps[2].outcome,
        StepOutcome::Planned,
        "a changed fingerprint is planned again"
    );
    assert_eq!(verdict.exit, Exit::Incomplete, "one step still to run");
    assert!(!verdict.success_line);

    // Once that one is done too, the run is a success with two skips.
    let verdict = judge_run(&run(vec![
        settled("install-files"),
        settled("register-cli"),
        done("write-config", Necessity::Required),
    ]));
    assert_eq!(verdict.exit, Exit::Ok);
    assert!(verdict.success_line);
}

/// A skip needs *both* an unchanged fingerprint and a completed prior run, each
/// of them observed. Any ignorance plans the step instead.
#[test]
fn f04_r_a_skip_needs_both_facts_observed() {
    let cases = [
        (Fingerprint::Unchanged, Prior::NotObserved),
        (Fingerprint::NotObserved, Prior::Confirmed),
        (Fingerprint::NotObserved, Prior::NotObserved),
        (Fingerprint::Unchanged, Prior::NeverCompleted),
        (Fingerprint::Changed, Prior::Confirmed),
    ];
    for (fingerprint, prior) in cases {
        let facts = StepFacts {
            fingerprint,
            prior,
            child: Child::NotRun,
            ..step("install-files", Necessity::Required)
        };
        assert_eq!(
            outcome(&facts),
            StepOutcome::Planned,
            "{fingerprint:?} + {prior:?} must not be skipped"
        );
    }
}

/// An unobserved installed version takes every skip away: "unchanged since
/// what?" has no answer, so the step is planned rather than skipped.
#[test]
fn f04_r_an_unobserved_installed_version_takes_every_skip_away() {
    let settled = StepFacts {
        fingerprint: Fingerprint::Unchanged,
        prior: Prior::Confirmed,
        child: Child::NotRun,
        ..step("install-files", Necessity::Required)
    };
    // Observed on its own, the step is skipped.
    assert_eq!(outcome(&settled), StepOutcome::SkippedUnchanged);

    for installed in [Installed::NotObserved, Installed::None] {
        let verdict = judge_run(&RunFacts {
            installed: installed.clone(),
            concurrent: Concurrent::NoneInProgress,
            steps: vec![settled.clone()],
        });
        let expected = if installed == Installed::NotObserved {
            StepOutcome::Planned
        } else {
            StepOutcome::SkippedUnchanged
        };
        assert_eq!(verdict.steps[0].outcome, expected, "{installed:?}");
    }
}

// ── existing services, concurrency, and not-observed everywhere ───────────

/// Finding somebody else's service running produces the effect and the choices
/// first, and changes nothing until an agreement is stated.
#[test]
fn an_existing_service_produces_an_effect_and_a_choice_first() {
    let facts = StepFacts {
        touches_service: TouchesService::Yes,
        service: Service::Running {
            name: "telepty".to_string(),
            owner: Some(ServiceOwner::Other),
            healthy: Health::Healthy,
        },
        ..done("start-service", Necessity::Required)
    };
    match outcome(&facts) {
        StepOutcome::AgreementNeeded { effect, recovery } => {
            assert_eq!(effect.service, "telepty");
            assert_eq!(effect.effect, Effect::RestartIt);
            assert_eq!(effect.choices, &SERVICE_CHOICES);
            assert!(
                effect.choices.len() > 1,
                "agreeing is never the only option"
            );
            assert_eq!(effect.choices[0], Choice::LeaveItAlone);
            assert_eq!(recovery.action, RetryAction::AskAboutTheExistingService);
        }
        other => panic!("expected an agreement to be needed, got {other:?}"),
    }

    // Granted: the step proceeds on its own result.
    let agreed = StepFacts {
        agreement: Agreement::Granted,
        ..facts.clone()
    };
    assert_eq!(outcome(&agreed), StepOutcome::Confirmed);

    // Refused: nothing is touched and the step stays unfinished.
    let refused = StepFacts {
        agreement: Agreement::Refused,
        ..facts
    };
    match outcome(&refused) {
        StepOutcome::Pending { reason, recovery } => {
            assert_eq!(reason, PendingReason::AgreementRefused);
            assert_eq!(recovery.action, RetryAction::NothingUntilAgreed);
        }
        other => panic!("expected pending, got {other:?}"),
    }
}

/// A second install of the same version is refused, and so is a run that never
/// checked: not having looked does not rule another one out.
#[test]
fn a_concurrent_install_of_the_same_version_is_refused() {
    for (concurrent, expected) in [
        (
            Concurrent::SameVersionInProgress,
            RunRefusal::ConcurrentSameVersionInstall,
        ),
        (Concurrent::NotObserved, RunRefusal::ConcurrencyNotObserved),
    ] {
        let verdict = judge_run(&RunFacts {
            installed: Installed::Version("1.2.3".to_string()),
            concurrent,
            steps: vec![done("install-files", Necessity::Required)],
        });
        assert_eq!(verdict.refusal, Some(expected));
        assert_eq!(verdict.exit, Exit::Refused);
        assert_eq!(verdict.exit.code(), 4);
        assert!(!verdict.success_line);
        assert!(!verdict.local_usable);
        assert!(
            verdict.steps.is_empty(),
            "no step is judged, so none can be run"
        );
    }
}

/// The not-observed value of every fact, in one table: each one holds, and
/// none of them reads as done, absent or agreed.
#[test]
fn every_not_observed_fact_holds_and_never_reads_as_done() {
    // Defaults are all on the ignorant side.
    // Straight from the constructor, so the defaults are the subject.
    let bare = StepFacts::new("install-files", Necessity::Required);
    assert_eq!(bare.fingerprint, Fingerprint::NotObserved);
    assert_eq!(bare.prior, Prior::NotObserved);
    assert_eq!(bare.child, Child::NotObserved);
    assert_eq!(bare.artefact, Artefact::NotObserved);
    assert_eq!(bare.service, Service::NotObserved);
    assert_eq!(bare.agreement, Agreement::NotStated);
    // Changed expectation (f4: `TouchesService::No`). It was the one fact whose
    // default was an answer rather than an absence — the reason an omitted field
    // let a step reach a running service without agreement (f4op2).
    assert_eq!(bare.touches_service, TouchesService::NotObserved);
    assert_eq!(Installed::default(), Installed::NotObserved);
    assert_eq!(Concurrent::default(), Concurrent::NotObserved);
    assert_eq!(Health::default(), Health::NotObserved);

    // Nothing observed at all is pending, never success — and for a required
    // step it keeps the run from succeeding.
    //
    // **Changed expectation (f4: `ResultNotObserved` /
    // `CollectTheResult`).** With `touches_service` no longer defaulting to
    // `No`, the first unanswered question about a wholly unobserved step is
    // whether a running service is in the way, so that is what it is pending
    // on. Still `Pending`, still not success, and the run below is still
    // `Incomplete` — the case's subject is unchanged.
    match outcome(&bare) {
        StepOutcome::Pending { reason, recovery } => {
            assert_eq!(reason, PendingReason::AwaitingAgreementOnExistingService);
            assert_eq!(recovery.action, RetryAction::AskAboutTheExistingService);
        }
        other => panic!("expected pending, got {other:?}"),
    }
    // And with the service question answered, it is pending on the result, as
    // it was before — the old expectation, kept as its own check.
    let mut no_service = bare.clone();
    no_service.touches_service = TouchesService::No;
    match outcome(&no_service) {
        StepOutcome::Pending { reason, recovery } => {
            assert_eq!(reason, PendingReason::ResultNotObserved);
            assert_eq!(recovery.action, RetryAction::CollectTheResult);
        }
        other => panic!("expected pending, got {other:?}"),
    }
    let verdict = judge_run(&run(vec![bare]));
    assert_eq!(verdict.exit, Exit::Incomplete);
    assert!(!verdict.success_line);
    assert!(!verdict.local_usable);

    // An unobserved artefact after a clean exit is pending, not confirmed.
    let unchecked = StepFacts {
        child: Child::Exited { status: 0 },
        artefact: Artefact::NotObserved,
        ..step("install-files", Necessity::Required)
    };
    assert!(matches!(
        outcome(&unchecked),
        StepOutcome::Pending {
            reason: PendingReason::ArtefactNotObserved,
            ..
        }
    ));

    // An unobserved service is not "nothing is running".
    let unseen = StepFacts {
        touches_service: TouchesService::Yes,
        ..done("start-service", Necessity::Required)
    };
    assert!(matches!(
        outcome(&unseen),
        StepOutcome::Pending {
            reason: PendingReason::AwaitingAgreementOnExistingService,
            ..
        }
    ));

    // An unknown owner is not permission, even with an agreement on record.
    let unknown_owner = StepFacts {
        touches_service: TouchesService::Yes,
        agreement: Agreement::Granted,
        service: Service::Running {
            name: "telepty".to_string(),
            owner: None,
            healthy: Health::Healthy,
        },
        ..done("start-service", Necessity::Required)
    };
    assert!(matches!(
        outcome(&unknown_owner),
        StepOutcome::Pending {
            reason: PendingReason::ServiceOwnerNotObserved,
            ..
        }
    ));

    // Our own service with unprobed health cannot support "it is healthy, do
    // not repeat completed steps".
    let unprobed = StepFacts {
        touches_service: TouchesService::Yes,
        service: Service::Running {
            name: "telepty".to_string(),
            owner: Some(ServiceOwner::ThisInstall),
            healthy: Health::NotObserved,
        },
        ..done("start-service", Necessity::Required)
    };
    assert!(matches!(
        outcome(&unprobed),
        StepOutcome::Pending {
            reason: PendingReason::ServiceHealthNotObserved,
            ..
        }
    ));
}

/// A recovery hint never carries a secret, a path from the user's home, or an
/// environment value: every identifier it repeats is a label, and anything
/// else is dropped or refuses the step.
#[test]
fn a_recovery_hint_never_carries_a_path_a_secret_or_an_environment_value() {
    let leaky = [
        "/Users/someone/.npm-token",
        "/home/someone/secret",
        "~/.aws/credentials",
        "NPM_TOKEN=abc123",
        "https://registry.example.invalid/x",
        "C:\\Users\\someone\\key",
        "a b",
    ];
    for value in leaky {
        assert!(!is_label(value), "{value} must not be a label");

        // As a missing tool name: the step is refused and nothing is echoed.
        let facts = StepFacts {
            child: Child::NotStarted {
                missing_tool: value.to_string(),
            },
            ..step("register-cli", Necessity::Required)
        };
        assert_eq!(
            outcome(&facts),
            StepOutcome::Refused {
                field: LabelField::MissingTool
            },
            "{value}"
        );

        // As a step id: refused, and the id is replaced, never repeated.
        let facts = StepFacts {
            child: Child::Exited { status: 0 },
            artefact: Artefact::Present,
            ..step(value, Necessity::Required)
        };
        let report = judge_step(&facts);
        assert_eq!(report.step, UNNAMED_STEP, "{value}");
        assert_eq!(
            report.outcome,
            StepOutcome::Refused {
                field: LabelField::StepId
            },
            "{value}"
        );

        // As a service name: refused the same way.
        let facts = StepFacts {
            touches_service: TouchesService::Yes,
            service: Service::Running {
                name: value.to_string(),
                owner: Some(ServiceOwner::Other),
                healthy: Health::Healthy,
            },
            ..done("start-service", Necessity::Required)
        };
        assert_eq!(
            outcome(&facts),
            StepOutcome::Refused {
                field: LabelField::ServiceName
            },
            "{value}"
        );
    }

    // A refused required step is a failed run, not a quiet pass.
    let verdict = judge_run(&run(vec![StepFacts {
        child: Child::Exited { status: 0 },
        artefact: Artefact::Present,
        ..step("/Users/someone/step", Necessity::Required)
    }]));
    assert_eq!(verdict.exit, Exit::Failed);
    assert_eq!(verdict.incomplete_required, vec![UNNAMED_STEP]);
    assert!(!verdict.success_line);
}

/// The label alphabet, stated: what a step id and a tool name may be.
#[test]
fn the_label_alphabet_is_closed() {
    for ok in [
        "npm",
        "register-cli",
        "@dmsdc-ai/x".replace('/', "_").as_str(),
        "v1.2.3",
        "a",
    ] {
        assert!(is_label(ok), "{ok}");
    }
    for bad in ["", "a/b", "a b", "a\nb", "x".repeat(65).as_str(), "é"] {
        assert!(!is_label(bad), "{bad:?}");
    }
    assert!(is_label(&"x".repeat(64)));
}

/// **plat2.** A child ended by another process fails whatever the platform
/// reported as its exit code, and a present artefact does not rescue it: the
/// artefact may be the stale one the killed child was halfway through.
#[test]
fn plat2_a_terminated_child_fails_even_with_its_artefact_in_place() {
    let facts = StepFacts {
        child: Child::Terminated,
        artefact: Artefact::Present,
        ..step("copy-runtime", Necessity::Required)
    };
    match judge_step(&facts).outcome {
        StepOutcome::Failed { reason, recovery } => {
            assert_eq!(reason, FailureReason::ChildTerminated);
            assert_eq!(recovery.action, RetryAction::RerunStep);
            assert_eq!(recovery.step, "copy-runtime");
        }
        other => panic!("a terminated child was judged {other:?}"),
    }

    let verdict = judge_run(&run(vec![StepFacts {
        child: Child::Terminated,
        artefact: Artefact::Present,
        ..step("copy-runtime", Necessity::Required)
    }]));
    assert_eq!(verdict.exit, Exit::Failed);
    assert!(!verdict.success_line);
}
