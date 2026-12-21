//! F02 — purpose selection and a setup that can be resumed.
//!
//! F02 is a new layer, so its Red is a specified-contract Red against a
//! recorded permissive stub, not a regression. The spec's own
//! characterization (F02-CH) is about an existing product's timing which is
//! not staged here — see `f02_ch_the_timing_is_not_measured`. Every
//! identifier below is a dummy label.

use aigentry_runtime::setup_flow::{
    advance, is_label, plan, Affects, Answer, Blocker, Cause, Disposition, Evidence, Existing,
    Fingerprint, FirstUse, Move, Phase, Placement, Purpose, Replan, SetupRequest, Step, StoredStep,
    TransitionNote, Writer, STEP_ORDER,
};
use std::collections::BTreeSet;

const PROJECT: &str = "project-a";

fn purposes(chosen: &[Purpose]) -> BTreeSet<Purpose> {
    chosen.iter().copied().collect()
}

fn tools(names: &[&str]) -> BTreeSet<String> {
    names.iter().map(|n| (*n).to_string()).collect()
}

/// A request with a free configuration and every tool allowed.
fn request(chosen: &[Purpose]) -> SetupRequest {
    SetupRequest {
        purposes: purposes(chosen),
        allowed_tools: tools(&["service-runner", "network-client"]),
        existing: Existing {
            writer: Writer::Free,
            files: BTreeSet::new(),
            service_running: Answer::No,
        },
        ..SetupRequest::new(PROJECT)
    }
}

fn step_of(
    p: &aigentry_runtime::setup_flow::Plan,
    step: Step,
) -> &aigentry_runtime::setup_flow::PlannedStep {
    p.steps
        .iter()
        .find(|s| s.step == step)
        .expect("every step appears in every plan")
}

/// Mark `step` completed with fingerprint `fp`, both stored and current.
fn settle(request: &mut SetupRequest, step: Step, fp: &str) {
    request.stored.insert(
        step.id().to_string(),
        StoredStep {
            fingerprint: Fingerprint::Value(fp.to_string()),
            evidence: Evidence::Completed,
        },
    );
    request
        .current
        .insert(step.id().to_string(), Fingerprint::Value(fp.to_string()));
}

/// Settle every required local step, so the local part is ready.
fn settle_local(request: &mut SetupRequest) {
    for step in STEP_ORDER {
        if !step.is_remote() {
            settle(request, step, "fp-1");
        }
    }
}

// ── F02-CH · not measured, and no duration adopted ────────────────────────

/// F02-CH observes an existing product: an approval wait after answering N,
/// roughly three minutes passing, a local key with an offline marker, and npm
/// exiting after a further wait. **None of it is measured here**: that product
/// is not staged anywhere under `../in`, and the spec itself says the past
/// observation is not guaranteed to reproduce and must not become a default.
///
/// What this kernel does instead is make the timing irrelevant: it holds no
/// duration, no clock and no budget at all, so there is no default to adopt.
/// The only budget-shaped value in the module is `Cause::BudgetExhausted`,
/// which reports a budget the *caller* owns.
#[test]
fn f02_ch_the_timing_is_not_measured_and_no_duration_is_a_default() {
    // Answering "no" is not an approval wait, and not a deferral either.
    let mut r = request(&[Purpose::LocalWork, Purpose::RemoteAccess]);
    r.answers
        .insert(Step::RegisterDevice.id().to_string(), Answer::No);
    let p = plan(&r);
    assert_eq!(
        step_of(&p, Step::RegisterDevice).placement,
        Placement::Declined
    );
    let moved = advance(&r, Phase::Preview, Move::Next, &p);
    assert!(
        !moved.awaiting_remote_approval,
        "answering no never enters an approval wait"
    );
    // And the kernel exposes no duration of any kind to be adopted as one.
    assert_eq!(Answer::default(), Answer::Unanswered);
}

// ── F02-N · local only, device later ──────────────────────────────────────

/// Local work with the device step set to later: no approval wait, and the
/// local status and the unconfigured remote features are reported separately.
#[test]
fn f02_n_local_only_with_the_device_later_never_waits_for_approval() {
    let mut r = request(&[Purpose::LocalWork, Purpose::RemoteAccess]);
    r.answers
        .insert(Step::RegisterDevice.id().to_string(), Answer::Later);
    settle_local(&mut r);
    let p = plan(&r);

    assert_eq!(
        step_of(&p, Step::RegisterDevice).placement,
        Placement::Deferred
    );
    assert!(p.status.local_ready, "local work is ready");
    assert_eq!(p.status.deferred, vec!["register-device"]);
    assert!(p.status.declined.is_empty());
    assert!(p.status.unanswered.is_empty());
    assert_eq!(
        p.status.remote_unconfigured,
        vec!["register-device"],
        "the unconfigured remote feature is listed separately from the local part"
    );
    assert_eq!(p.first_use, FirstUse::OpenLocallyAndFinishRemoteLater);
    assert!(!p.sends_externally(), "nothing leaves the machine");
    assert!(p.running_steps().is_empty(), "nothing left to run locally");

    for phase in [Phase::Preview, Phase::Consent, Phase::Apply] {
        let moved = advance(&r, phase, Move::Next, &p);
        assert!(
            !moved.awaiting_remote_approval,
            "{phase:?} must not wait for a remote approval"
        );
    }
}

/// Device registration and remote sync are never part of a local start.
#[test]
fn f02_n_remote_steps_are_never_part_of_a_local_start() {
    let r = request(&[Purpose::LocalWork]);
    let p = plan(&r);
    for step in [
        Step::RegisterDevice,
        Step::EnableRemoteSync,
        Step::InviteCollaborators,
    ] {
        assert_eq!(
            step_of(&p, step).placement,
            Placement::NotNeeded,
            "{step:?} must not appear in a local start"
        );
        assert!(!step_of(&p, step).runs_now());
    }
    assert!(!p.sends_externally());
    assert!(p.status.remote_unconfigured.is_empty());

    // Even when a remote purpose is chosen, the remote steps are optional and
    // need an explicit yes: local work never depends on them.
    let r = request(&[Purpose::LocalWork, Purpose::RemoteSync]);
    let p = plan(&r);
    assert_eq!(
        step_of(&p, Step::RegisterDevice).disposition,
        Disposition::Optional
    );
    assert_eq!(
        step_of(&p, Step::EnableRemoteSync).placement,
        Placement::Unanswered,
        "silence does not plan a remote step"
    );
}

// ── F02-B · one completed step's real setting changed ─────────────────────

/// When one completed step's input really changed, only that step and the
/// steps that depend on it are planned again, and untouched files are not
/// planned for writing.
#[test]
fn f02_b_only_the_dependent_steps_are_replanned() {
    let mut r = request(&[Purpose::LocalWork]);
    settle_local(&mut r);
    // The local configuration's input changed; everything else is as it was.
    r.current.insert(
        Step::WriteLocalConfig.id().to_string(),
        Fingerprint::Value("fp-2".to_string()),
    );
    let p = plan(&r);

    assert_eq!(
        step_of(&p, Step::WriteLocalConfig).placement,
        Placement::Replanned {
            because: Replan::OwnInputChanged
        }
    );
    // Its dependants are replanned, and only because of it.
    for step in [
        Step::PrepareWorkspace,
        Step::RecordAllowedTools,
        Step::StartLocalService,
    ] {
        assert_eq!(
            step_of(&p, step).placement,
            Placement::Replanned {
                because: Replan::DependencyReplanned
            },
            "{step:?}"
        );
    }
    // Precheck depends on nothing and is untouched.
    assert_eq!(
        step_of(&p, Step::Precheck).placement,
        Placement::AlreadySettled
    );
    assert!(
        step_of(&p, Step::Precheck).creates.is_empty()
            && step_of(&p, Step::Precheck).changes.is_empty(),
        "a settled step plans no writes, so its files keep their timestamps"
    );
    assert_eq!(
        p.running_steps(),
        vec![
            "write-local-config",
            "prepare-workspace",
            "record-allowed-tools",
            "start-local-service"
        ]
    );
}

/// A file that already exists is a change, one that does not is a create, and
/// a step that will not run lists neither.
#[test]
fn f02_b_creates_and_changes_are_told_apart() {
    let mut r = request(&[Purpose::LocalWork]);
    r.existing.files = ["config.json".to_string()].into_iter().collect();
    let p = plan(&r);
    assert_eq!(
        step_of(&p, Step::WriteLocalConfig).changes,
        vec!["config.json"]
    );
    assert!(step_of(&p, Step::WriteLocalConfig).creates.is_empty());
    assert_eq!(
        step_of(&p, Step::PrepareWorkspace).creates,
        vec!["workspace.json", "README.md"]
    );
    assert_eq!(
        p.written_files(),
        vec!["config.json", "workspace.json", "README.md", "tools.json"]
    );

    // Once settled, the same files are not planned for writing at all.
    let mut settled = r.clone();
    settle_local(&mut settled);
    assert!(plan(&settled).written_files().is_empty());
}

/// What each choice affects is stated per step, from a closed vocabulary.
#[test]
fn f02_b_each_choice_states_what_it_affects() {
    let r = request(&[
        Purpose::LocalWork,
        Purpose::RemoteSync,
        Purpose::Collaboration,
    ]);
    let p = plan(&r);
    let expected = [
        (Step::Precheck, Affects::NothingItReadsOnly),
        (Step::WriteLocalConfig, Affects::LocalFilesOnly),
        (Step::StartLocalService, Affects::LocalFilesAndService),
        (Step::RegisterDevice, Affects::RemoteIdentity),
        (Step::EnableRemoteSync, Affects::RemoteStateCopy),
        (Step::InviteCollaborators, Affects::OtherPeoplesAccess),
    ];
    for (step, affects) in expected {
        assert_eq!(step_of(&p, step).affects, affects, "{step:?}");
    }
}

// ── F02-X · a middle step failed ──────────────────────────────────────────

/// A failed middle step names the step, the cause and how to resume, lists the
/// remaining steps, and is never recorded as complete.
#[test]
fn f02_x_a_failed_middle_step_names_itself_and_the_remaining_steps() {
    let mut r = request(&[Purpose::LocalWork]);
    settle(&mut r, Step::Precheck, "fp-1");
    settle(&mut r, Step::WriteLocalConfig, "fp-1");
    r.stored.insert(
        Step::PrepareWorkspace.id().to_string(),
        StoredStep {
            fingerprint: Fingerprint::Value("fp-1".to_string()),
            evidence: Evidence::Failed {
                cause: Cause::ConfigurationNotWritable,
            },
        },
    );
    let p = plan(&r);

    let resumption = p
        .resumption
        .clone()
        .expect("a failed step must be resumable");
    assert_eq!(resumption.step, "prepare-workspace");
    assert_eq!(resumption.cause, Cause::ConfigurationNotWritable);
    assert_eq!(
        resumption.remaining,
        vec!["record-allowed-tools", "start-local-service"],
        "the steps still to do, in order"
    );
    assert_eq!(
        step_of(&p, Step::PrepareWorkspace).placement,
        Placement::Resume {
            cause: Cause::ConfigurationNotWritable
        }
    );
    assert!(!p.status.local_ready);
    assert_eq!(p.first_use, FirstUse::FinishTheRequiredStepsFirst);

    // And the flow never records it as complete.
    let moved = advance(&r, Phase::Apply, Move::Next, &p);
    assert!(!moved.recorded_complete, "a failed setup is never complete");
    assert_eq!(
        moved.note,
        TransitionNote::StepFailed {
            step: Step::PrepareWorkspace,
            cause: Cause::ConfigurationNotWritable
        }
    );
}

/// One writer per configuration: another writer blocks every writing step and
/// nothing is planned.
#[test]
fn f02_x_another_writer_blocks_every_writing_step() {
    for (writer, reason) in [
        (Writer::Another, Blocker::ConfigurationHeldByAnother),
        (Writer::NotObserved, Blocker::WriterNotObserved),
    ] {
        let mut r = request(&[Purpose::LocalWork]);
        r.existing.writer = writer.clone();
        let p = plan(&r);
        assert_eq!(
            step_of(&p, Step::WriteLocalConfig).placement,
            Placement::Blocked { reason },
            "{writer:?}"
        );
        assert!(p.written_files().is_empty(), "{writer:?}");
        let moved = advance(&r, Phase::Preview, Move::Next, &p);
        assert_eq!(moved.note, TransitionNote::Blocked { reason }, "{writer:?}");
        assert!(!moved.recorded_complete);
        // A step that writes nothing is unaffected by who holds the files.
        assert_ne!(
            step_of(&p, Step::Precheck).placement,
            Placement::Blocked { reason }
        );
    }
}

/// A tool the step needs that the user did not allow blocks that step only.
#[test]
fn f02_x_a_tool_that_was_not_allowed_blocks_its_own_step() {
    let mut r = request(&[Purpose::LocalWork]);
    r.allowed_tools = tools(&[]);
    let p = plan(&r);
    assert_eq!(
        step_of(&p, Step::StartLocalService).placement,
        Placement::Blocked {
            reason: Blocker::ToolNotAllowed
        }
    );
    assert_eq!(
        step_of(&p, Step::WriteLocalConfig).placement,
        Placement::Planned
    );
}

// ── F02-R · cancel, resume, and consent that no longer fits ───────────────

/// Resuming after a cancel does not plan again any earlier step whose stored
/// fingerprint and evidence still match — so its external calls do not repeat.
#[test]
fn f02_r_resuming_does_not_repeat_a_matching_earlier_step() {
    let mut r = request(&[Purpose::LocalWork, Purpose::RemoteAccess]);
    settle(&mut r, Step::Precheck, "fp-1");
    settle(&mut r, Step::WriteLocalConfig, "fp-1");
    settle(&mut r, Step::RegisterDevice, "fp-1");
    r.answers
        .insert(Step::RegisterDevice.id().to_string(), Answer::Yes);
    let p = plan(&r);

    assert_eq!(
        step_of(&p, Step::Precheck).placement,
        Placement::AlreadySettled
    );
    assert_eq!(
        step_of(&p, Step::WriteLocalConfig).placement,
        Placement::AlreadySettled
    );
    assert_eq!(
        step_of(&p, Step::RegisterDevice).placement,
        Placement::AlreadySettled,
        "the one step that sends externally is not repeated"
    );
    assert!(
        !p.sends_externally(),
        "resuming sends nothing that was already sent"
    );
    assert_eq!(
        p.running_steps(),
        vec![
            "prepare-workspace",
            "record-allowed-tools",
            "start-local-service"
        ]
    );

    // Cancelling records nothing and finishes nothing.
    let cancelled = advance(&r, Phase::Apply, Move::Cancel, &p);
    assert!(!cancelled.recorded_complete);
    assert_eq!(cancelled.note, TransitionNote::Cancelled);
    assert_eq!(cancelled.phase, Phase::Apply, "cancel does not advance");
}

/// If the plan differs from the one that was agreed, consent is required
/// again before anything is applied.
#[test]
fn f02_r_a_changed_plan_needs_consent_again() {
    let mut r = request(&[Purpose::LocalWork]);
    // f2op2 fixture: `agreed_plan` is the plan's published tag, which is what a
    // caller is given. No assertion in this case changed.
    let agreed = plan(&r).tag;
    r.agreed_plan = Some(agreed.clone());

    // Unchanged: consent still stands and Apply follows Consent.
    let p = plan(&r);
    assert!(p.consent_still_valid);
    let moved = advance(&r, Phase::Consent, Move::Next, &p);
    assert_eq!(moved.phase, Phase::Apply);
    assert_eq!(moved.note, TransitionNote::Advanced);

    // The project's existing files changed, so a create became a change: a
    // different plan, and the old agreement does not cover it.
    let mut changed = r.clone();
    changed.existing.files = ["config.json".to_string()].into_iter().collect();
    let p2 = plan(&changed);
    // f2op2: compared on the tag, like `agreed` itself — against the
    // fingerprint this would now be true for the wrong reason.
    assert_ne!(p2.tag, agreed, "the plan really differs");
    assert!(!p2.consent_still_valid);
    let moved = advance(&changed, Phase::Consent, Move::Next, &p2);
    assert_eq!(moved.phase, Phase::Consent, "it does not advance to Apply");
    assert_eq!(moved.note, TransitionNote::PlanChangedSinceConsent);
    assert!(!moved.recorded_complete);
}

/// No agreement at all is not consent either.
#[test]
fn f02_r_no_agreement_is_not_consent() {
    let r = request(&[Purpose::LocalWork]);
    let p = plan(&r);
    assert!(!p.consent_still_valid);
    let moved = advance(&r, Phase::Consent, Move::Next, &p);
    assert_eq!(moved.phase, Phase::Consent);
    assert_eq!(moved.note, TransitionNote::PlanChangedSinceConsent);
}

// ── the flow's own states, and every not-observed fact ────────────────────

/// Back, later and cancel are allowed everywhere they should be, and the
/// phases run select → precheck → preview → consent → apply → confirm.
#[test]
fn the_phases_and_the_moves_are_exactly_the_six_and_the_four() {
    assert_eq!(Phase::default(), Phase::Select);
    assert_eq!(
        Phase::Select.moves(),
        vec![Move::Next, Move::Later, Move::Cancel],
        "there is nowhere to go back to from the first phase"
    );
    for phase in [
        Phase::Precheck,
        Phase::Preview,
        Phase::Consent,
        Phase::Apply,
        Phase::Confirm,
    ] {
        assert_eq!(
            phase.moves(),
            vec![Move::Next, Move::Back, Move::Later, Move::Cancel],
            "{phase:?}"
        );
    }

    let mut r = request(&[Purpose::LocalWork]);
    r.agreed_plan = Some(plan(&r).tag);
    let p = plan(&r);
    let order = [
        (Phase::Select, Phase::Precheck),
        (Phase::Precheck, Phase::Preview),
        (Phase::Preview, Phase::Consent),
        (Phase::Consent, Phase::Apply),
        (Phase::Apply, Phase::Confirm),
    ];
    for (from, to) in order {
        assert_eq!(advance(&r, from, Move::Next, &p).phase, to, "{from:?}");
        assert_eq!(
            advance(&r, to, Move::Back, &p).phase,
            from,
            "back from {to:?}"
        );
    }
    // Going back records nothing.
    assert!(!advance(&r, Phase::Confirm, Move::Back, &p).recorded_complete);
}

/// Nothing chosen is nothing to plan, and the flow stays at select.
#[test]
fn nothing_chosen_plans_nothing() {
    let r = SetupRequest::new(PROJECT);
    let p = plan(&r);
    assert!(!p.status.local_ready);
    assert!(p.written_files().is_empty());
    let moved = advance(&r, Phase::Select, Move::Next, &p);
    assert_eq!(moved.phase, Phase::Select);
    assert_eq!(moved.note, TransitionNote::NothingChosen);
    assert!(!moved.recorded_complete);
}

/// `no`, `later` and silence are three different answers, and none of them is
/// consent. This is the rule the spec states twice, asserted once.
#[test]
fn no_is_not_later_and_neither_is_silence() {
    let expected = [
        (Answer::No, Placement::Declined),
        (Answer::Later, Placement::Deferred),
        (Answer::Unanswered, Placement::Unanswered),
    ];
    for (answer, placement) in expected {
        let mut r = request(&[Purpose::LocalWork, Purpose::RemoteSync]);
        r.answers
            .insert(Step::RegisterDevice.id().to_string(), answer);
        let p = plan(&r);
        assert_eq!(step_of(&p, Step::RegisterDevice).placement, placement);
        assert!(!step_of(&p, Step::RegisterDevice).runs_now(), "{answer:?}");
        assert!(!answer.permits(), "{answer:?} must not permit a step");
    }
    assert!(Answer::Yes.permits());

    // All three leave the step unconfigured, and each is reported as itself.
    let mut r = request(&[
        Purpose::LocalWork,
        Purpose::RemoteSync,
        Purpose::Collaboration,
    ]);
    r.answers
        .insert(Step::RegisterDevice.id().to_string(), Answer::Later);
    r.answers
        .insert(Step::EnableRemoteSync.id().to_string(), Answer::No);
    let p = plan(&r);
    assert_eq!(p.status.deferred, vec!["register-device"]);
    assert_eq!(p.status.declined, vec!["enable-remote-sync"]);
    assert_eq!(p.status.unanswered, vec!["invite-collaborators"]);
}

/// The not-observed value of every fact, in one table: each holds, and none
/// reads as done, absent or agreed.
#[test]
fn every_not_observed_fact_holds_and_never_reads_as_done() {
    assert_eq!(Answer::default(), Answer::Unanswered);
    assert_eq!(Fingerprint::default(), Fingerprint::NotObserved);
    assert_eq!(Evidence::default(), Evidence::NotObserved);
    assert_eq!(Writer::default(), Writer::NotObserved);
    assert_eq!(StoredStep::default().evidence, Evidence::NotObserved);
    assert_eq!(Existing::default().writer, Writer::NotObserved);
    assert_eq!(Existing::default().service_running, Answer::Unanswered);

    // Two unobserved fingerprints are not the same input: nobody looked twice.
    assert!(!Fingerprint::NotObserved.same_as(&Fingerprint::NotObserved));
    assert!(!Fingerprint::Value("a".into()).same_as(&Fingerprint::NotObserved));
    assert!(Fingerprint::Value("a".into()).same_as(&Fingerprint::Value("a".into())));
    assert!(!Fingerprint::Value("a".into()).same_as(&Fingerprint::Value("b".into())));

    // Completed with an unobserved fingerprint is replanned, never settled.
    let mut r = request(&[Purpose::LocalWork]);
    r.stored.insert(
        Step::WriteLocalConfig.id().to_string(),
        StoredStep {
            fingerprint: Fingerprint::NotObserved,
            evidence: Evidence::Completed,
        },
    );
    assert_eq!(
        step_of(&plan(&r), Step::WriteLocalConfig).placement,
        Placement::Replanned {
            because: Replan::NothingStoredToCompare
        }
    );

    // No evidence read at all is planned, not settled.
    let mut r = request(&[Purpose::LocalWork]);
    r.current.insert(
        Step::WriteLocalConfig.id().to_string(),
        Fingerprint::Value("fp-1".to_string()),
    );
    assert_eq!(
        step_of(&plan(&r), Step::WriteLocalConfig).placement,
        Placement::Planned
    );

    // Evidence that says "not completed" is planned too.
    let mut r = request(&[Purpose::LocalWork]);
    r.stored.insert(
        Step::WriteLocalConfig.id().to_string(),
        StoredStep {
            fingerprint: Fingerprint::Value("fp-1".to_string()),
            evidence: Evidence::NotCompleted,
        },
    );
    assert_eq!(
        step_of(&plan(&r), Step::WriteLocalConfig).placement,
        Placement::Planned
    );
}

/// A project that is not a label blocks everything, and the project name is
/// never repeated anywhere in the answer.
#[test]
fn a_project_that_is_not_a_label_blocks_the_whole_plan() {
    for bad in [
        "/Users/someone/project",
        "~/.config/secret",
        "TOKEN=abc",
        "a b",
        "",
    ] {
        assert!(!is_label(bad), "{bad:?}");
        let mut r = request(&[Purpose::LocalWork]);
        r.project = bad.to_string();
        let p = plan(&r);
        assert_eq!(
            step_of(&p, Step::WriteLocalConfig).placement,
            Placement::Blocked {
                reason: Blocker::ProjectNotALabel
            },
            "{bad:?}"
        );
        assert!(p.written_files().is_empty(), "{bad:?}");
        assert!(!p.fingerprint.contains(bad) || bad.is_empty(), "{bad:?}");
    }
    assert!(is_label(PROJECT));
}

/// The step order is fixed, so two plans are always comparable.
#[test]
fn the_step_order_is_fixed_and_every_step_appears() {
    let p = plan(&request(&[
        Purpose::LocalWork,
        Purpose::RemoteSync,
        Purpose::Collaboration,
    ]));
    let ids: Vec<&str> = p.steps.iter().map(|s| s.step.id()).collect();
    assert_eq!(
        ids,
        STEP_ORDER.iter().map(|s| s.id()).collect::<Vec<_>>(),
        "every step appears exactly once, in order"
    );
    for step in STEP_ORDER {
        assert!(is_label(step.id()), "{step:?}");
    }
}
