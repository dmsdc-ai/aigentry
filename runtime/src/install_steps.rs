//! F04 — install lifecycle and failure recovery, as a decision kernel.
//!
//! Given what the installer *observed* — the installed version, each step's
//! necessity, configuration fingerprint and prior outcome, what its child
//! actually did, whether the artefact it should leave is there, whether a
//! service is already running and whose, and whether another install of the
//! same version is in flight — this module answers one question per step and
//! one for the run: did it succeed, may a success line be shown, and what is
//! the exit status.
//!
//! It runs nothing. No process, no clock, no filesystem, no network, no
//! environment: a child's result arrives as a value, never as something this
//! module waits for. Spawning, timing out, killing, retrying and printing all
//! stay with the installer; this kernel only judges.
//!
//! Every fact that can be unknown has `NotObserved` as its own value and as
//! its `Default`, and `NotObserved` never reads as done, absent or agreed.

use std::collections::BTreeSet;

/// The closed alphabet for every identifier this kernel will repeat back: a
/// step id and a missing tool name. ASCII letters, digits, `-`, `_`, `.` and
/// `@`, 1..=64 bytes.
///
/// Anything else — a path, a URL, an environment value, a secret — is not a
/// label, is never echoed, and is reported as such. This is what keeps a
/// recovery hint free of the user's home directory by construction rather than
/// by review.
#[must_use]
pub fn is_label(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'@'))
}

/// Which field a rejected label came from.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum LabelField {
    StepId,
    MissingTool,
    ServiceName,
}

/// The installed version the installer found.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub enum Installed {
    /// Nobody looked, or the probe did not answer. Not "nothing is installed".
    #[default]
    NotObserved,
    /// Looked, and nothing is installed.
    None,
    /// Looked, and this version is installed.
    Version(String),
}

/// Whether a step must succeed for the run to succeed.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Necessity {
    Required,
    Optional,
}

/// Whether the step's configuration changed since it last ran.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Fingerprint {
    /// Not compared. A step whose fingerprint nobody compared is never skipped.
    #[default]
    NotObserved,
    Unchanged,
    Changed,
}

/// What the step's previous run left behind.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Prior {
    /// No stored record was read.
    #[default]
    NotObserved,
    /// Read, and this step has never completed.
    NeverCompleted,
    /// Read, and this step completed.
    Confirmed,
}

/// What the step's child process actually did.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub enum Child {
    /// Nobody collected the result. **Not** success: a required step whose
    /// result was not observed makes the run non-success.
    #[default]
    NotObserved,
    /// This step has not been run yet in this run.
    NotRun,
    /// The child was never started because a tool was missing.
    NotStarted { missing_tool: String },
    /// The child ran to completion with this status.
    Exited { status: i32 },
    /// The child was killed by this signal. A POSIX fact: a platform without
    /// signals never produces this, and says [`Child::Terminated`] instead.
    Signalled { signal: String },
    /// The child was ended by another process, on a platform that does not
    /// report *how*. Stated by whoever collected the result, never inferred
    /// from the exit status: `TerminateProcess` sets the code its caller
    /// passes, so a killed child can report zero and would otherwise be
    /// indistinguishable from a clean exit.
    Terminated,
    /// The child was still running when its budget ran out.
    TimedOut,
}

/// Whether the artefact the step should leave behind is there.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Artefact {
    /// Not checked. An unchecked artefact never confirms a step.
    #[default]
    NotObserved,
    Absent,
    Present,
}

/// Whose service is already running, when one is.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub enum Service {
    /// Nobody looked. Never read as "nothing is running".
    #[default]
    NotObserved,
    /// Looked, and nothing of this kind is running.
    NoneRunning,
    /// Looked, and something is running. `owner` is `None` when whose it is
    /// could not be established — which is itself not permission to touch it.
    Running {
        name: String,
        owner: Option<ServiceOwner>,
        healthy: Health,
    },
}

/// Who owns a running service.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ServiceOwner {
    /// Started by this install, in this run.
    ThisInstall,
    /// Somebody else's: a user session, another install, an unrelated daemon.
    Other,
}

/// Whether a running service answers as healthy.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Health {
    /// Not probed. Never read as healthy.
    #[default]
    NotObserved,
    Healthy,
    Unhealthy,
}

/// Whether the user agreed to this step touching an existing service.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Agreement {
    /// Nothing was stated. Silence is not agreement.
    #[default]
    NotStated,
    /// Stated, and refused.
    Refused,
    /// Stated, and granted for this exact effect.
    Granted,
}

/// Whether another install of the same version is in flight.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Concurrent {
    /// Not checked. Not "nobody else is installing".
    #[default]
    NotObserved,
    NoneInProgress,
    /// Another install of the *same version* is running right now.
    SameVersionInProgress,
}

/// Whether a step touches an existing service at all.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum TouchesService {
    /// **Nobody said.** The default, and not the same as `No` (f4op2,
    /// Wave23Review).
    ///
    /// `No` used to be the default, so a step whose facts were never filled in
    /// — or a boundary that read an absent JSON field as `false` — went near a
    /// running service without ever awaiting the user's agreement. The field
    /// exists to prevent exactly that answer, so its unknown state must not be
    /// the permissive one. Treated as `Yes` is wrong too in general, but it is
    /// wrong in the direction that asks rather than acts, and that is the
    /// direction this kernel takes everywhere else.
    #[default]
    NotObserved,
    /// This step does not go near a running service.
    No,
    /// This step would change a running service's process, port, session or
    /// configuration. Needs a stated agreement, every time.
    Yes,
}

/// Everything the installer observed about one step.
#[derive(Clone, Debug)]
pub struct StepFacts {
    /// The step's own id. A label; anything else is refused.
    pub id: String,
    pub necessity: Necessity,
    pub fingerprint: Fingerprint,
    pub prior: Prior,
    pub child: Child,
    pub artefact: Artefact,
    pub touches_service: TouchesService,
    pub service: Service,
    pub agreement: Agreement,
}

impl StepFacts {
    /// A step with nothing observed yet — the honest starting point.
    #[must_use]
    pub fn new(id: impl Into<String>, necessity: Necessity) -> Self {
        StepFacts {
            id: id.into(),
            necessity,
            fingerprint: Fingerprint::default(),
            prior: Prior::default(),
            child: Child::default(),
            artefact: Artefact::default(),
            touches_service: TouchesService::default(),
            service: Service::default(),
            agreement: Agreement::default(),
        }
    }
}

/// Everything the installer observed about the run.
#[derive(Clone, Debug)]
pub struct RunFacts {
    pub installed: Installed,
    pub concurrent: Concurrent,
    pub steps: Vec<StepFacts>,
}

/// Why a step is not finished yet.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PendingReason {
    /// Not run yet in this run.
    NotRunYet,
    /// Run, but nobody collected the result.
    ResultNotObserved,
    /// The child finished and the artefact was never checked.
    ArtefactNotObserved,
    /// An optional step timed out and may still be completed later.
    OptionalTimedOut,
    /// A running service was found and no agreement has been stated.
    AwaitingAgreementOnExistingService,
    /// The agreement for touching an existing service was refused.
    AgreementRefused,
    /// Something is running and whose it is could not be established.
    ServiceOwnerNotObserved,
    /// A service is running but its health was never probed, so "the service
    /// is healthy, do not repeat completed steps" cannot be concluded.
    ServiceHealthNotObserved,
}

/// Why a step failed.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FailureReason {
    /// A tool the step needs was not there, so nothing was started.
    ToolMissing,
    /// The child exited non-zero.
    ChildExitedNonZero,
    /// The child was killed by a signal.
    ChildSignalled,
    /// The child was ended by another process; the platform did not say how.
    ChildTerminated,
    /// A required step ran out of its budget.
    TimedOut,
    /// The child reported success and left no artefact.
    ArtefactMissing,
    /// A required step's result was never observed.
    ResultNotObserved,
}

/// What to do about a failed or pending step. A closed vocabulary: no free
/// text, so no secret, home path or environment value can travel in one.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RetryAction {
    /// Install the named tool, then run this step again.
    InstallMissingToolThenRerunStep,
    /// Run this step again as it is.
    RerunStep,
    /// Run this step again with a longer budget.
    RerunStepWithMoreTime,
    /// Collect the child's result, then judge again. Nothing to re-run.
    CollectTheResult,
    /// Check whether the artefact is there, then judge again.
    CheckTheArtefact,
    /// Ask the user about the existing service, then run this step again.
    AskAboutTheExistingService,
    /// Nothing to retry: the user said no.
    NothingUntilAgreed,
    /// Establish whose the running service is, then judge again.
    EstablishServiceOwner,
    /// Probe the running service's health, then judge again.
    ProbeServiceHealth,
}

/// How to get one step moving again.
///
/// `step` is the step's own id and `missing_tool` is a tool name, both of them
/// labels — [`is_label`] is what guarantees neither can be a path, a URL or an
/// environment value. Everything else is a closed [`RetryAction`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Recovery {
    pub step: String,
    pub action: RetryAction,
    /// The tool that was missing, when one was and its name is a label.
    pub missing_tool: Option<String>,
}

/// What the installer would change about something that is already running,
/// and what the user may choose. Shown *before* anything is touched.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EffectAndChoice {
    /// The running service, by name. A label.
    pub service: String,
    /// What this step would change about it.
    pub effect: Effect,
    /// What the user may answer. Always more than one, and never empty.
    pub choices: &'static [Choice],
}

/// What a step would do to an existing service.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Effect {
    /// Its process, port, session and configuration would all stay as they
    /// are; only this install's own view of it changes.
    LeaveItRunning,
    /// It would be restarted: a new process, and every session it carries ends.
    RestartIt,
    /// Its configuration would be rewritten in place.
    RewriteItsConfiguration,
    /// Its port would be taken over.
    TakeItsPort,
}

/// One answer the user may give about an existing service.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Choice {
    /// Go ahead with the stated effect.
    Agree,
    /// Do not touch it; leave this step unfinished.
    LeaveItAlone,
    /// Do not touch it and do not ask again in this run.
    Cancel,
}

/// The standing choices for an existing service. Agreeing is never the only
/// option, and the default answer is never agreement.
pub const SERVICE_CHOICES: [Choice; 3] = [Choice::LeaveItAlone, Choice::Agree, Choice::Cancel];

/// What this kernel decided about one step.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum StepOutcome {
    /// Nothing is known to be done and nothing blocks it: run it.
    Planned,
    /// Its configuration is unchanged and it has already completed: do not run
    /// it again.
    SkippedUnchanged,
    /// It ran, it succeeded, and the artefact it should leave was observed.
    Confirmed,
    /// Not finished, with the reason and how to move it along.
    Pending {
        reason: PendingReason,
        recovery: Recovery,
    },
    /// Finished badly, with the reason, the missing tool when there was one,
    /// and how to retry this step.
    Failed {
        reason: FailureReason,
        recovery: Recovery,
    },
    /// Something is already running. The effect and the choices come first;
    /// nothing is touched until an agreement is stated.
    AgreementNeeded {
        effect: EffectAndChoice,
        recovery: Recovery,
    },
    /// The step could not be judged at all, because something it names is not
    /// a label. Nothing about it is echoed.
    Refused { field: LabelField },
}

impl StepOutcome {
    /// Whether this outcome lets the run as a whole succeed.
    #[must_use]
    pub fn is_settled_well(&self) -> bool {
        matches!(self, StepOutcome::Confirmed | StepOutcome::SkippedUnchanged)
    }
}

/// One step's answer, with the id it belongs to.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StepReport {
    /// The step id, or `"unnamed"` when the id was not a label.
    pub step: String,
    pub necessity: Necessity,
    pub outcome: StepOutcome,
}

/// The id used in place of one that is not a label. A caller's own word is
/// never repeated when it is outside the alphabet.
pub const UNNAMED_STEP: &str = "unnamed";

/// The exit status of a whole install run.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Exit {
    /// Everything required is settled well.
    Ok,
    /// Something required failed, timed out, was killed, or was not observed.
    Failed,
    /// Another install of the same version is in flight, or was not ruled out.
    Refused,
    /// Something required is not finished and nothing has failed.
    Incomplete,
}

impl Exit {
    /// The numeric status.
    #[must_use]
    pub fn code(self) -> u8 {
        match self {
            Exit::Ok => 0,
            Exit::Failed => 1,
            Exit::Refused => 4,
            Exit::Incomplete => 7,
        }
    }
}

/// Why a whole run was refused before any step was judged.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RunRefusal {
    /// A second install of the same version is already running.
    ConcurrentSameVersionInstall,
    /// Whether another install is running was never checked, so a second one
    /// cannot be ruled out.
    ConcurrencyNotObserved,
    /// The run names no steps at all. An install with nothing in it is not a
    /// finished install: with no step to fail, every "every required step
    /// succeeded" test is vacuously true, and the answer came out `Exit::Ok`
    /// with a success line and a usable local install (f4op3, Wave26bReview).
    NoStepsStated,
}

/// What the whole run amounts to.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RunVerdict {
    /// Every step, in the order given.
    pub steps: Vec<StepReport>,
    pub exit: Exit,
    /// Whether a success line may be shown. Never true unless every required
    /// step is settled well.
    pub success_line: bool,
    /// Whether what was installed is usable locally right now. An optional
    /// part failing does not take this away.
    pub local_usable: bool,
    /// The optional parts that are not finished, by step id, stated
    /// separately from the local part so the two are never conflated.
    pub incomplete_optional: Vec<String>,
    /// The required parts that are not finished, by step id.
    pub incomplete_required: Vec<String>,
    /// Set when the run was refused before any step was judged.
    pub refusal: Option<RunRefusal>,
}

impl RunVerdict {
    /// Whether this run may be reported as a success.
    #[must_use]
    pub fn succeeded(&self) -> bool {
        self.exit == Exit::Ok && self.success_line
    }
}

fn recovery(step: &str, action: RetryAction, missing_tool: Option<&str>) -> Recovery {
    Recovery {
        step: step.to_string(),
        action,
        // A tool name outside the alphabet is dropped, not echoed: this is
        // what keeps a path or an environment value out of a hint.
        missing_tool: missing_tool
            .filter(|name| is_label(name))
            .map(str::to_string),
    }
}

/// Judge one step.
///
/// Order: a name that is not a label refuses outright; then an existing
/// service, because its effect and the user's choices come before anything is
/// touched; then the unchanged-and-already-done skip; then the child's result;
/// then the artefact.
#[must_use]
pub fn judge_step(facts: &StepFacts) -> StepReport {
    let named = is_label(&facts.id);
    let step = if named {
        facts.id.clone()
    } else {
        UNNAMED_STEP.to_string()
    };
    let report = |outcome| StepReport {
        step: step.clone(),
        necessity: facts.necessity,
        outcome,
    };
    if !named {
        return report(StepOutcome::Refused {
            field: LabelField::StepId,
        });
    }
    if let Child::NotStarted { missing_tool } = &facts.child {
        if !is_label(missing_tool) {
            return report(StepOutcome::Refused {
                field: LabelField::MissingTool,
            });
        }
    }
    if let Service::Running { name, .. } = &facts.service {
        if !is_label(name) {
            return report(StepOutcome::Refused {
                field: LabelField::ServiceName,
            });
        }
    }
    report(outcome_of(facts, &step))
}

/// The step rules, once the names are known to be labels.
fn outcome_of(facts: &StepFacts, step: &str) -> StepOutcome {
    // 1. An existing service, first and before anything is touched. An
    //    unobserved touch is judged as a touch: the question is asked, which is
    //    the safe direction, and only a stated `No` skips the service rules
    //    (f4op2).
    if facts.touches_service != TouchesService::No {
        if let Some(outcome) = service_outcome(facts, step) {
            return outcome;
        }
    }

    // 2. Unchanged configuration and an already completed step is not run
    //    again. Both must be *observed*: an uncompared fingerprint or an
    //    unread record never earns a skip.
    if facts.fingerprint == Fingerprint::Unchanged && facts.prior == Prior::Confirmed {
        return StepOutcome::SkippedUnchanged;
    }

    // 3. What the child actually did. Every variant is named.
    match &facts.child {
        Child::NotRun => StepOutcome::Planned,
        Child::NotObserved => StepOutcome::Pending {
            reason: PendingReason::ResultNotObserved,
            recovery: recovery(step, RetryAction::CollectTheResult, None),
        },
        Child::NotStarted { missing_tool } => StepOutcome::Failed {
            reason: FailureReason::ToolMissing,
            recovery: recovery(
                step,
                RetryAction::InstallMissingToolThenRerunStep,
                Some(missing_tool),
            ),
        },
        Child::Signalled { .. } => StepOutcome::Failed {
            reason: FailureReason::ChildSignalled,
            recovery: recovery(step, RetryAction::RerunStep, None),
        },
        Child::Terminated => StepOutcome::Failed {
            reason: FailureReason::ChildTerminated,
            recovery: recovery(step, RetryAction::RerunStep, None),
        },
        Child::TimedOut => match facts.necessity {
            // An optional wait that ran out is not a failure: it may still be
            // completed later, and the local part stands.
            Necessity::Optional => StepOutcome::Pending {
                reason: PendingReason::OptionalTimedOut,
                recovery: recovery(step, RetryAction::RerunStepWithMoreTime, None),
            },
            Necessity::Required => StepOutcome::Failed {
                reason: FailureReason::TimedOut,
                recovery: recovery(step, RetryAction::RerunStepWithMoreTime, None),
            },
        },
        Child::Exited { status } if *status != 0 => StepOutcome::Failed {
            reason: FailureReason::ChildExitedNonZero,
            recovery: recovery(step, RetryAction::RerunStep, None),
        },
        // 4. A clean exit is not yet a confirmation: the artefact decides.
        Child::Exited { .. } => match facts.artefact {
            Artefact::Present => StepOutcome::Confirmed,
            Artefact::Absent => StepOutcome::Failed {
                reason: FailureReason::ArtefactMissing,
                recovery: recovery(step, RetryAction::RerunStep, None),
            },
            Artefact::NotObserved => StepOutcome::Pending {
                reason: PendingReason::ArtefactNotObserved,
                recovery: recovery(step, RetryAction::CheckTheArtefact, None),
            },
        },
    }
}

/// What to do about a step that would touch a service, or `None` when there is
/// nothing in the way.
fn service_outcome(facts: &StepFacts, step: &str) -> Option<StepOutcome> {
    match &facts.service {
        // Nobody looked. A step that touches services is not run on the
        // assumption that none is there.
        Service::NotObserved => Some(StepOutcome::Pending {
            reason: PendingReason::AwaitingAgreementOnExistingService,
            recovery: recovery(step, RetryAction::AskAboutTheExistingService, None),
        }),
        Service::NoneRunning => None,
        Service::Running {
            name,
            owner,
            healthy,
        } => {
            // Whose it is must be established before anything else: not
            // knowing is not permission.
            let Some(owner) = owner else {
                return Some(StepOutcome::Pending {
                    reason: PendingReason::ServiceOwnerNotObserved,
                    recovery: recovery(step, RetryAction::EstablishServiceOwner, None),
                });
            };
            if *owner == ServiceOwner::ThisInstall {
                // This run's own service. Repeating completed steps is the
                // question here, and that needs its health to be known.
                return match healthy {
                    Health::Healthy => None,
                    Health::Unhealthy => None,
                    Health::NotObserved => Some(StepOutcome::Pending {
                        reason: PendingReason::ServiceHealthNotObserved,
                        recovery: recovery(step, RetryAction::ProbeServiceHealth, None),
                    }),
                };
            }
            // Somebody else's service: the effect and the choices come first.
            match facts.agreement {
                Agreement::Granted => None,
                Agreement::Refused => Some(StepOutcome::Pending {
                    reason: PendingReason::AgreementRefused,
                    recovery: recovery(step, RetryAction::NothingUntilAgreed, None),
                }),
                Agreement::NotStated => Some(StepOutcome::AgreementNeeded {
                    effect: EffectAndChoice {
                        service: name.clone(),
                        effect: Effect::RestartIt,
                        choices: &SERVICE_CHOICES,
                    },
                    recovery: recovery(step, RetryAction::AskAboutTheExistingService, None),
                }),
            }
        }
    }
}

/// Judge a whole run.
///
/// A second install of the same version is refused before any step is judged,
/// and so is a run where that was never checked: not having looked does not
/// rule another one out.
///
/// When the installed version was not observed, no step is skipped as
/// unchanged — "unchanged since what?" has no answer without it — so such a
/// step is planned to run again instead. That is the safe direction: running a
/// completed step again costs time, skipping an unrun one costs correctness.
#[must_use]
pub fn judge_run(facts: &RunFacts) -> RunVerdict {
    let refusal = match facts.concurrent {
        Concurrent::SameVersionInProgress => Some(RunRefusal::ConcurrentSameVersionInstall),
        Concurrent::NotObserved => Some(RunRefusal::ConcurrencyNotObserved),
        // Asked after concurrency, which is the stronger fact: a second
        // install running is worth saying even about an empty run.
        Concurrent::NoneInProgress if facts.steps.is_empty() => Some(RunRefusal::NoStepsStated),
        Concurrent::NoneInProgress => None,
    };
    if let Some(refusal) = refusal {
        return RunVerdict {
            steps: Vec::new(),
            exit: Exit::Refused,
            success_line: false,
            local_usable: false,
            incomplete_optional: Vec::new(),
            incomplete_required: Vec::new(),
            refusal: Some(refusal),
        };
    }

    let installed_known = facts.installed != Installed::NotObserved;
    let mut steps: Vec<StepReport> = Vec::with_capacity(facts.steps.len());
    for step in &facts.steps {
        let mut report = judge_step(step);
        if !installed_known && report.outcome == StepOutcome::SkippedUnchanged {
            report.outcome = StepOutcome::Planned;
        }
        steps.push(report);
    }

    let mut required_failed = false;
    let mut required_unfinished = false;
    let mut incomplete_required: Vec<String> = Vec::new();
    let mut incomplete_optional: Vec<String> = Vec::new();
    let mut seen: BTreeSet<&str> = BTreeSet::new();
    for report in &steps {
        if report.outcome.is_settled_well() {
            continue;
        }
        let failed = matches!(
            report.outcome,
            StepOutcome::Failed { .. } | StepOutcome::Refused { .. }
        );
        match report.necessity {
            Necessity::Required => {
                if failed {
                    required_failed = true;
                } else {
                    required_unfinished = true;
                }
                if seen.insert(report.step.as_str()) {
                    incomplete_required.push(report.step.clone());
                }
            }
            Necessity::Optional => {
                if seen.insert(report.step.as_str()) {
                    incomplete_optional.push(report.step.clone());
                }
            }
        }
    }

    let exit = if required_failed {
        Exit::Failed
    } else if required_unfinished {
        Exit::Incomplete
    } else {
        Exit::Ok
    };
    RunVerdict {
        steps,
        exit,
        // A success line needs every required step settled well *and* nothing
        // optional left hanging: a partial install is reported as partial.
        success_line: exit == Exit::Ok && incomplete_optional.is_empty(),
        // What was installed is usable locally exactly when nothing required
        // is missing. An optional part does not take the local part away.
        local_usable: exit == Exit::Ok,
        incomplete_optional,
        incomplete_required,
        refusal: None,
    }
}
