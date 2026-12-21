//! F04 — the JSON boundary of [`crate::install_steps`].
//!
//! Same convention as [`crate::precheck`]: one `dispatch(op, payload)`, ops it
//! does not own refused without running anything, its own namespaced errors.
//!
//! Strict reading. Almost every fact in this kernel is three-valued with a
//! not-observed default, and the boundary keeps every one of them that way: a
//! missing `installed`, `concurrent`, `fingerprint`, `prior`, `child`,
//! `artefact`, `service`, `agreement` or `healthy` arrives as *not observed*,
//! never as the reassuring value. Silence is not agreement (`agreement`),
//! not an absence of other installs (`concurrent`), and not a successful child
//! (`child`).
//!
//! A malformed fact is a named refusal, nothing is coerced (`0` is not an
//! exit status word, `"true"` is not a boolean), and no caller string is
//! echoed except the step ids and service/tool names the kernel itself
//! reports — which it refuses outright unless they are labels.

#![forbid(unsafe_code)]

use serde_json::{json, Map, Value};

use crate::install_steps::{
    judge_run, Agreement, Artefact, Child, Choice, Concurrent, Effect, EffectAndChoice,
    FailureReason, Fingerprint, Health, Installed, LabelField, Necessity, PendingReason, Prior,
    Recovery, RetryAction, RunFacts, RunRefusal, RunVerdict, Service, ServiceOwner, StepFacts,
    StepOutcome, StepReport, TouchesService,
};

/// The single entry point. Only `"install-steps"` is owned here.
///
/// # Errors
/// An unsupported op, a payload that is not an object, or a malformed fact.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    match op {
        "install-steps" => install_steps(payload),
        _ => Err("install-steps/unsupported-op"),
    }
}

fn install_steps(payload: &Value) -> Result<Value, &'static str> {
    let obj = payload
        .as_object()
        .ok_or("install-steps/payload-must-be-object")?;
    let facts = RunFacts {
        installed: installed(obj.get("installed"))?,
        concurrent: concurrent(obj.get("concurrent"))?,
        steps: read_steps(obj.get("steps"))?,
    };
    Ok(render(&judge_run(&facts)))
}

// ------------------------------------------------------------------ reading

fn text(value: Option<&Value>, error: &'static str) -> Result<String, &'static str> {
    Ok(value.and_then(Value::as_str).ok_or(error)?.to_string())
}

/// `{"installed": "none"}` is "looked, nothing installed"; a version string is
/// what was found; absent is nobody having looked.
fn installed(value: Option<&Value>) -> Result<Installed, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Installed::NotObserved),
        Some(Value::String(word)) => match word.as_str() {
            "not_observed" => Ok(Installed::NotObserved),
            "none" => Ok(Installed::None),
            _ => Err("install-steps/invalid-installed"),
        },
        Some(Value::Object(obj)) => Ok(Installed::Version(text(
            obj.get("version"),
            "install-steps/invalid-installed",
        )?)),
        Some(_) => Err("install-steps/invalid-installed"),
    }
}

fn concurrent(value: Option<&Value>) -> Result<Concurrent, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Concurrent::NotObserved),
        Some(Value::String(word)) => match word.as_str() {
            "not_observed" => Ok(Concurrent::NotObserved),
            "none_in_progress" => Ok(Concurrent::NoneInProgress),
            "same_version_in_progress" => Ok(Concurrent::SameVersionInProgress),
            _ => Err("install-steps/invalid-concurrent"),
        },
        Some(_) => Err("install-steps/invalid-concurrent"),
    }
}

fn necessity(value: Option<&Value>) -> Result<Necessity, &'static str> {
    match value.and_then(Value::as_str) {
        Some("required") => Ok(Necessity::Required),
        Some("optional") => Ok(Necessity::Optional),
        _ => Err("install-steps/invalid-necessity"),
    }
}

fn fingerprint(value: Option<&Value>) -> Result<Fingerprint, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Fingerprint::NotObserved),
        Some(Value::String(word)) => match word.as_str() {
            "not_observed" => Ok(Fingerprint::NotObserved),
            "unchanged" => Ok(Fingerprint::Unchanged),
            "changed" => Ok(Fingerprint::Changed),
            _ => Err("install-steps/invalid-fingerprint"),
        },
        Some(_) => Err("install-steps/invalid-fingerprint"),
    }
}

fn prior(value: Option<&Value>) -> Result<Prior, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Prior::NotObserved),
        Some(Value::String(word)) => match word.as_str() {
            "not_observed" => Ok(Prior::NotObserved),
            "never_completed" => Ok(Prior::NeverCompleted),
            "confirmed" => Ok(Prior::Confirmed),
            _ => Err("install-steps/invalid-prior"),
        },
        Some(_) => Err("install-steps/invalid-prior"),
    }
}

/// What the child did. An exit status is an integer and a signal is a name;
/// neither is coerced into the other, and a missing result is not a success.
fn child(value: Option<&Value>) -> Result<Child, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Child::NotObserved),
        Some(Value::String(word)) => match word.as_str() {
            "not_observed" => Ok(Child::NotObserved),
            "not_run" => Ok(Child::NotRun),
            "timed_out" => Ok(Child::TimedOut),
            _ => Err("install-steps/invalid-child"),
        },
        Some(Value::Object(obj)) => {
            // **plat2.** Ended by somebody else, stated as its own fact. It is
            // read before the status because no status clears it: on Windows
            // `TerminateProcess` sets whatever code the killer passed, zero
            // included, so an exit code cannot carry this and a platform
            // without signals has no other way to say it. Absent is the
            // ordinary case; anything but a boolean is a refusal.
            match obj.get("terminated") {
                None | Some(Value::Bool(false)) => {}
                Some(Value::Bool(true)) => return Ok(Child::Terminated),
                Some(_) => return Err("install-steps/invalid-child"),
            }
            if let Some(status) = obj.get("exited") {
                let status = status
                    .as_i64()
                    .and_then(|s| i32::try_from(s).ok())
                    .ok_or("install-steps/invalid-child")?;
                return Ok(Child::Exited { status });
            }
            if let Some(signal) = obj.get("signalled") {
                return Ok(Child::Signalled {
                    signal: signal
                        .as_str()
                        .ok_or("install-steps/invalid-child")?
                        .to_string(),
                });
            }
            if let Some(tool) = obj.get("not_started_missing_tool") {
                return Ok(Child::NotStarted {
                    missing_tool: tool
                        .as_str()
                        .ok_or("install-steps/invalid-child")?
                        .to_string(),
                });
            }
            Err("install-steps/invalid-child")
        }
        Some(_) => Err("install-steps/invalid-child"),
    }
}

fn artefact(value: Option<&Value>) -> Result<Artefact, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Artefact::NotObserved),
        Some(Value::String(word)) => match word.as_str() {
            "not_observed" => Ok(Artefact::NotObserved),
            "absent" => Ok(Artefact::Absent),
            "present" => Ok(Artefact::Present),
            _ => Err("install-steps/invalid-artefact"),
        },
        Some(_) => Err("install-steps/invalid-artefact"),
    }
}

fn health(value: Option<&Value>) -> Result<Health, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Health::NotObserved),
        Some(Value::String(word)) => match word.as_str() {
            "not_observed" => Ok(Health::NotObserved),
            "healthy" => Ok(Health::Healthy),
            "unhealthy" => Ok(Health::Unhealthy),
            _ => Err("install-steps/invalid-health"),
        },
        Some(_) => Err("install-steps/invalid-health"),
    }
}

/// Whose service is running. An absent `owner` is "could not be established",
/// which the kernel treats as no permission to touch it — so it is kept as
/// `None` rather than guessed at.
fn service(value: Option<&Value>) -> Result<Service, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Service::NotObserved),
        Some(Value::String(word)) => match word.as_str() {
            "not_observed" => Ok(Service::NotObserved),
            "none_running" => Ok(Service::NoneRunning),
            _ => Err("install-steps/invalid-service"),
        },
        Some(Value::Object(obj)) => {
            let owner = match obj.get("owner") {
                None | Some(Value::Null) => None,
                Some(Value::String(word)) if word == "this_install" => {
                    Some(ServiceOwner::ThisInstall)
                }
                Some(Value::String(word)) if word == "other" => Some(ServiceOwner::Other),
                Some(_) => return Err("install-steps/invalid-service-owner"),
            };
            Ok(Service::Running {
                name: text(obj.get("name"), "install-steps/invalid-service")?,
                owner,
                healthy: health(obj.get("healthy"))?,
            })
        }
        Some(_) => Err("install-steps/invalid-service"),
    }
}

/// Silence is not agreement: an absent statement is `not_stated`.
fn agreement(value: Option<&Value>) -> Result<Agreement, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Agreement::NotStated),
        Some(Value::String(word)) => match word.as_str() {
            "not_stated" => Ok(Agreement::NotStated),
            "refused" => Ok(Agreement::Refused),
            "granted" => Ok(Agreement::Granted),
            _ => Err("install-steps/invalid-agreement"),
        },
        Some(_) => Err("install-steps/invalid-agreement"),
    }
}

/// f4op2 (Wave23Review): **required**, and absent is not `No`.
///
/// This is the fact that decides whether a step needs the user's stated
/// agreement before it goes near a running service. Reading silence as "does
/// not touch one" meant a step that would stop another owner's service never
/// awaited agreement at all — the exact answer the field exists to prevent,
/// reached by leaving it out. Nothing here is a safe guess: `true` would stall
/// every ordinary step on a consent it does not need, `false` is the harm. The
/// installer observed it and says so.
fn touches_service(value: Option<&Value>) -> Result<TouchesService, &'static str> {
    match value {
        Some(Value::Bool(false)) => Ok(TouchesService::No),
        Some(Value::Bool(true)) => Ok(TouchesService::Yes),
        None | Some(Value::Null) | Some(_) => Err("install-steps/invalid-touches-service"),
    }
}

/// The steps of this run. **Required, and non-empty.**
///
/// Absent, null and `[]` are all "this run names no steps", which is not a
/// successful install of nothing — it is a question nobody asked properly. The
/// kernel refuses a zero-step run too (`RunRefusal::NoStepsStated`), so the
/// answer does not depend on which door the caller came through.
fn read_steps(value: Option<&Value>) -> Result<Vec<StepFacts>, &'static str> {
    match value {
        None | Some(Value::Null) => Err("install-steps/steps-are-required"),
        Some(Value::Array(rows)) if rows.is_empty() => Err("install-steps/steps-are-required"),
        Some(Value::Array(rows)) => {
            let mut out = Vec::with_capacity(rows.len());
            for row in rows {
                let row = row.as_object().ok_or("install-steps/invalid-step-row")?;
                out.push(StepFacts {
                    id: text(row.get("id"), "install-steps/invalid-id")?,
                    necessity: necessity(row.get("necessity"))?,
                    fingerprint: fingerprint(row.get("fingerprint"))?,
                    prior: prior(row.get("prior"))?,
                    child: child(row.get("child"))?,
                    artefact: artefact(row.get("artefact"))?,
                    touches_service: touches_service(row.get("touches_service"))?,
                    service: service(row.get("service"))?,
                    agreement: agreement(row.get("agreement"))?,
                });
            }
            Ok(out)
        }
        Some(_) => Err("install-steps/invalid-steps"),
    }
}

// ----------------------------------------------------------------- rendering

fn pending_name(reason: PendingReason) -> &'static str {
    match reason {
        PendingReason::NotRunYet => "not_run_yet",
        PendingReason::ResultNotObserved => "result_not_observed",
        PendingReason::ArtefactNotObserved => "artefact_not_observed",
        PendingReason::OptionalTimedOut => "optional_timed_out",
        PendingReason::AwaitingAgreementOnExistingService => {
            "awaiting_agreement_on_existing_service"
        }
        PendingReason::AgreementRefused => "agreement_refused",
        PendingReason::ServiceOwnerNotObserved => "service_owner_not_observed",
        PendingReason::ServiceHealthNotObserved => "service_health_not_observed",
    }
}

fn failure_name(reason: FailureReason) -> &'static str {
    match reason {
        FailureReason::ToolMissing => "tool_missing",
        FailureReason::ChildExitedNonZero => "child_exited_non_zero",
        FailureReason::ChildSignalled => "child_signalled",
        FailureReason::ChildTerminated => "child_terminated",
        FailureReason::TimedOut => "timed_out",
        FailureReason::ArtefactMissing => "artefact_missing",
        FailureReason::ResultNotObserved => "result_not_observed",
    }
}

fn action_name(action: RetryAction) -> &'static str {
    match action {
        RetryAction::InstallMissingToolThenRerunStep => "install_missing_tool_then_rerun_step",
        RetryAction::RerunStep => "rerun_step",
        RetryAction::RerunStepWithMoreTime => "rerun_step_with_more_time",
        RetryAction::CollectTheResult => "collect_the_result",
        RetryAction::CheckTheArtefact => "check_the_artefact",
        RetryAction::AskAboutTheExistingService => "ask_about_the_existing_service",
        RetryAction::NothingUntilAgreed => "nothing_until_agreed",
        RetryAction::EstablishServiceOwner => "establish_service_owner",
        RetryAction::ProbeServiceHealth => "probe_service_health",
    }
}

fn effect_name(effect: Effect) -> &'static str {
    match effect {
        Effect::LeaveItRunning => "leave_it_running",
        Effect::RestartIt => "restart_it",
        Effect::RewriteItsConfiguration => "rewrite_its_configuration",
        Effect::TakeItsPort => "take_its_port",
    }
}

fn choice_name(choice: Choice) -> &'static str {
    match choice {
        Choice::Agree => "agree",
        Choice::LeaveItAlone => "leave_it_alone",
        Choice::Cancel => "cancel",
    }
}

fn label_field_name(field: LabelField) -> &'static str {
    match field {
        LabelField::StepId => "step_id",
        LabelField::MissingTool => "missing_tool",
        LabelField::ServiceName => "service_name",
    }
}

fn recovery_json(recovery: &Recovery) -> Value {
    json!({
        "step": recovery.step,
        "action": action_name(recovery.action),
        "missing_tool": recovery.missing_tool,
    })
}

fn effect_json(effect: &EffectAndChoice) -> Value {
    json!({
        "service": effect.service,
        "effect": effect_name(effect.effect),
        "choices": effect.choices.iter().map(|c| choice_name(*c)).collect::<Vec<_>>(),
    })
}

fn outcome_json(outcome: &StepOutcome) -> Value {
    let mut out = Map::new();
    match outcome {
        StepOutcome::Planned => {
            out.insert("outcome".to_string(), json!("planned"));
        }
        StepOutcome::SkippedUnchanged => {
            out.insert("outcome".to_string(), json!("skipped_unchanged"));
        }
        StepOutcome::Confirmed => {
            out.insert("outcome".to_string(), json!("confirmed"));
        }
        StepOutcome::Pending { reason, recovery } => {
            out.insert("outcome".to_string(), json!("pending"));
            out.insert("reason".to_string(), json!(pending_name(*reason)));
            out.insert("recovery".to_string(), recovery_json(recovery));
        }
        StepOutcome::Failed { reason, recovery } => {
            out.insert("outcome".to_string(), json!("failed"));
            out.insert("reason".to_string(), json!(failure_name(*reason)));
            out.insert("recovery".to_string(), recovery_json(recovery));
        }
        StepOutcome::AgreementNeeded { effect, recovery } => {
            out.insert("outcome".to_string(), json!("agreement_needed"));
            out.insert("effect".to_string(), effect_json(effect));
            out.insert("recovery".to_string(), recovery_json(recovery));
        }
        StepOutcome::Refused { field } => {
            out.insert("outcome".to_string(), json!("refused"));
            out.insert("field".to_string(), json!(label_field_name(*field)));
        }
    }
    out.insert("settled_well".to_string(), json!(outcome.is_settled_well()));
    Value::Object(out)
}

fn step_json(report: &StepReport) -> Value {
    let mut out = Map::new();
    out.insert("step".to_string(), json!(report.step));
    out.insert(
        "necessity".to_string(),
        json!(match report.necessity {
            Necessity::Required => "required",
            Necessity::Optional => "optional",
        }),
    );
    if let Value::Object(fields) = outcome_json(&report.outcome) {
        out.extend(fields);
    }
    Value::Object(out)
}

fn run_refusal_name(refusal: RunRefusal) -> &'static str {
    match refusal {
        RunRefusal::ConcurrentSameVersionInstall => "concurrent_same_version_install",
        RunRefusal::ConcurrencyNotObserved => "concurrency_not_observed",
        RunRefusal::NoStepsStated => "no_steps_stated",
    }
}

fn render(verdict: &RunVerdict) -> Value {
    json!({
        "section": "F04",
        "steps": verdict.steps.iter().map(step_json).collect::<Vec<_>>(),
        "exit": match verdict.exit {
            crate::install_steps::Exit::Ok => "ok",
            crate::install_steps::Exit::Failed => "failed",
            crate::install_steps::Exit::Refused => "refused",
            crate::install_steps::Exit::Incomplete => "incomplete",
        },
        "exit_code": verdict.exit.code(),
        // Only this field may be printed as a success line.
        "success_line": verdict.success_line,
        "local_usable": verdict.local_usable,
        "incomplete_optional": verdict.incomplete_optional,
        "incomplete_required": verdict.incomplete_required,
        "refusal": verdict.refusal.map(|r| json!(run_refusal_name(r))),
        "succeeded": verdict.succeeded(),
    })
}
