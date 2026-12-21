//! F02 — the JSON boundary of [`crate::setup_flow`].
//!
//! Same convention as [`crate::precheck`]: one `dispatch(op, payload)`, ops it
//! does not own refused without running anything, its own namespaced errors.
//! This op answers the **plan** (`setup_flow::plan`); the phase transition
//! (`advance`) is a second question with its own inputs and is not folded in
//! here — one op, one answer.
//!
//! Strict reading:
//!
//! * **A missing fact is not-observed.** An absent answer for a step is
//!   `unanswered`, never a no and never a yes; an absent writer is
//!   `not_observed`, which blocks rather than reading as free; an absent
//!   fingerprint is `not_observed`, which never lets a step be skipped as
//!   unchanged.
//! * **A malformed fact is a named refusal**, and nothing is coerced:
//!   `"yes"` is a word in a closed set, `true` is not one of them.
//! * **No caller string is echoed** beyond the step ids the kernel itself
//!   names (a fixed vocabulary of eight) and the file and service labels the
//!   kernel puts in its own plan. The project label is not echoed, and the
//!   plan fingerprint — which is built from caller input — is published only
//!   as an opaque sha256 tag, the convention [`crate::precheck`] uses.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{json, Map, Value};

use crate::setup_flow::{
    plan, Affects, Answer, Blocker, Cause, Disposition, Evidence, Existing, Fingerprint, FirstUse,
    Placement, Plan, PlannedStep, Purpose, Replan, SetupRequest, Status, StoredStep, Writer,
};

/// The single entry point. Only `"setup-flow"` is owned here.
///
/// # Errors
/// An unsupported op, a payload that is not an object, or a malformed fact.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    match op {
        "setup-flow" => setup_flow(payload),
        _ => Err("setup-flow/unsupported-op"),
    }
}

fn setup_flow(payload: &Value) -> Result<Value, &'static str> {
    let obj = payload
        .as_object()
        .ok_or("setup-flow/payload-must-be-object")?;
    let request = SetupRequest {
        purposes: purposes(obj.get("purposes"))?,
        project: obj
            .get("project")
            .and_then(Value::as_str)
            .ok_or("setup-flow/invalid-project")?
            .to_string(),
        allowed_tools: labels(obj.get("allowed_tools"), "setup-flow/invalid-allowed-tools")?,
        existing: existing(obj.get("existing"))?,
        stored: stored(obj.get("stored"))?,
        current: current(obj.get("current"))?,
        answers: answers(obj.get("answers"))?,
        agreed_plan: match obj.get("agreed_plan") {
            None | Some(Value::Null) => None,
            Some(Value::String(tag)) => Some(tag.clone()),
            Some(_) => return Err("setup-flow/invalid-agreed-plan"),
        },
    };
    Ok(render(&plan(&request)))
}

// ------------------------------------------------------------------ reading

fn purposes(value: Option<&Value>) -> Result<BTreeSet<Purpose>, &'static str> {
    match value {
        // Nothing chosen. Not a default purpose: the kernel plans accordingly.
        None | Some(Value::Null) => Ok(BTreeSet::new()),
        Some(Value::Array(items)) => {
            let mut out = BTreeSet::new();
            for item in items {
                out.insert(match item.as_str() {
                    Some("local_work") => Purpose::LocalWork,
                    Some("remote_access") => Purpose::RemoteAccess,
                    Some("remote_sync") => Purpose::RemoteSync,
                    Some("collaboration") => Purpose::Collaboration,
                    _ => return Err("setup-flow/invalid-purpose"),
                });
            }
            Ok(out)
        }
        Some(_) => Err("setup-flow/invalid-purposes"),
    }
}

fn labels(value: Option<&Value>, error: &'static str) -> Result<BTreeSet<String>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(BTreeSet::new()),
        Some(Value::Array(items)) => {
            let mut out = BTreeSet::new();
            for item in items {
                out.insert(item.as_str().ok_or(error)?.to_string());
            }
            Ok(out)
        }
        Some(_) => Err(error),
    }
}

/// The user's answer. Absent is `unanswered` — neither a no nor a yes.
fn answer(value: Option<&Value>) -> Result<Answer, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Answer::Unanswered),
        Some(Value::String(word)) => match word.as_str() {
            "unanswered" => Ok(Answer::Unanswered),
            "no" => Ok(Answer::No),
            "later" => Ok(Answer::Later),
            "yes" => Ok(Answer::Yes),
            _ => Err("setup-flow/invalid-answer"),
        },
        Some(_) => Err("setup-flow/invalid-answer"),
    }
}

fn writer(value: Option<&Value>) -> Result<Writer, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Writer::NotObserved),
        Some(Value::String(word)) => match word.as_str() {
            "not_observed" => Ok(Writer::NotObserved),
            "free" => Ok(Writer::Free),
            "this" => Ok(Writer::This),
            "another" => Ok(Writer::Another),
            _ => Err("setup-flow/invalid-writer"),
        },
        Some(_) => Err("setup-flow/invalid-writer"),
    }
}

fn existing(value: Option<&Value>) -> Result<Existing, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Existing::default()),
        Some(Value::Object(obj)) => Ok(Existing {
            writer: writer(obj.get("writer"))?,
            files: labels(obj.get("files"), "setup-flow/invalid-files")?,
            service_running: answer(obj.get("service_running"))?,
        }),
        Some(_) => Err("setup-flow/invalid-existing"),
    }
}

/// A fingerprint. Absent is not-observed, which never allows a skip.
fn fingerprint(value: Option<&Value>) -> Result<Fingerprint, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Fingerprint::NotObserved),
        Some(Value::String(text)) => Ok(Fingerprint::Value(text.clone())),
        Some(_) => Err("setup-flow/invalid-fingerprint"),
    }
}

fn cause(word: &str) -> Result<Cause, &'static str> {
    match word {
        "tool_unavailable" => Ok(Cause::ToolUnavailable),
        "configuration_not_writable" => Ok(Cause::ConfigurationNotWritable),
        "configuration_held_by_another" => Ok(Cause::ConfigurationHeldByAnother),
        "service_did_not_start" => Ok(Cause::ServiceDidNotStart),
        "remote_refused" => Ok(Cause::RemoteRefused),
        "budget_exhausted" => Ok(Cause::BudgetExhausted),
        "interrupted" => Ok(Cause::Interrupted),
        _ => Err("setup-flow/invalid-cause"),
    }
}

fn evidence(value: Option<&Value>) -> Result<Evidence, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Evidence::NotObserved),
        Some(Value::String(word)) => match word.as_str() {
            "not_observed" => Ok(Evidence::NotObserved),
            "not_completed" => Ok(Evidence::NotCompleted),
            "completed" => Ok(Evidence::Completed),
            _ => Err("setup-flow/invalid-evidence"),
        },
        Some(Value::Object(obj)) => {
            let word = obj
                .get("failed")
                .and_then(Value::as_str)
                .ok_or("setup-flow/invalid-evidence")?;
            Ok(Evidence::Failed {
                cause: cause(word)?,
            })
        }
        Some(_) => Err("setup-flow/invalid-evidence"),
    }
}

fn stored(value: Option<&Value>) -> Result<BTreeMap<String, StoredStep>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(BTreeMap::new()),
        Some(Value::Object(obj)) => {
            let mut out = BTreeMap::new();
            for (step, row) in obj {
                let row = row.as_object().ok_or("setup-flow/invalid-stored")?;
                out.insert(
                    step.clone(),
                    StoredStep {
                        fingerprint: fingerprint(row.get("fingerprint"))?,
                        evidence: evidence(row.get("evidence"))?,
                    },
                );
            }
            Ok(out)
        }
        Some(_) => Err("setup-flow/invalid-stored"),
    }
}

fn current(value: Option<&Value>) -> Result<BTreeMap<String, Fingerprint>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(BTreeMap::new()),
        Some(Value::Object(obj)) => {
            let mut out = BTreeMap::new();
            for (step, row) in obj {
                out.insert(step.clone(), fingerprint(Some(row))?);
            }
            Ok(out)
        }
        Some(_) => Err("setup-flow/invalid-current"),
    }
}

fn answers(value: Option<&Value>) -> Result<BTreeMap<String, Answer>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(BTreeMap::new()),
        Some(Value::Object(obj)) => {
            let mut out = BTreeMap::new();
            for (step, row) in obj {
                out.insert(step.clone(), answer(Some(row))?);
            }
            Ok(out)
        }
        Some(_) => Err("setup-flow/invalid-answers"),
    }
}

// ----------------------------------------------------------------- rendering

fn replan_name(replan: Replan) -> &'static str {
    match replan {
        Replan::OwnInputChanged => "own_input_changed",
        Replan::DependencyReplanned => "dependency_replanned",
        Replan::NothingStoredToCompare => "nothing_stored_to_compare",
    }
}

fn blocker_name(blocker: Blocker) -> &'static str {
    match blocker {
        Blocker::ConfigurationHeldByAnother => "configuration_held_by_another",
        Blocker::WriterNotObserved => "writer_not_observed",
        Blocker::ToolNotAllowed => "tool_not_allowed",
        Blocker::ProjectNotALabel => "project_not_a_label",
    }
}

fn cause_name(cause: Cause) -> &'static str {
    match cause {
        Cause::ToolUnavailable => "tool_unavailable",
        Cause::ConfigurationNotWritable => "configuration_not_writable",
        Cause::ConfigurationHeldByAnother => "configuration_held_by_another",
        Cause::ServiceDidNotStart => "service_did_not_start",
        Cause::RemoteRefused => "remote_refused",
        Cause::BudgetExhausted => "budget_exhausted",
        Cause::Interrupted => "interrupted",
    }
}

fn placement_json(placement: Placement) -> Value {
    match placement {
        Placement::Planned => json!({"placement": "planned"}),
        Placement::AlreadySettled => json!({"placement": "already_settled"}),
        Placement::Replanned { because } => {
            json!({"placement": "replanned", "because": replan_name(because)})
        }
        Placement::Deferred => json!({"placement": "deferred"}),
        Placement::Declined => json!({"placement": "declined"}),
        Placement::Unanswered => json!({"placement": "unanswered"}),
        Placement::Resume { cause } => {
            json!({"placement": "resume", "cause": cause_name(cause)})
        }
        Placement::NotNeeded => json!({"placement": "not_needed"}),
        Placement::Blocked { reason } => {
            json!({"placement": "blocked", "reason": blocker_name(reason)})
        }
    }
}

fn affects_name(affects: Affects) -> &'static str {
    match affects {
        Affects::LocalFilesOnly => "local_files_only",
        Affects::LocalFilesAndService => "local_files_and_service",
        Affects::RemoteIdentity => "remote_identity",
        Affects::RemoteStateCopy => "remote_state_copy",
        Affects::OtherPeoplesAccess => "other_peoples_access",
        Affects::NothingItReadsOnly => "nothing_it_reads_only",
    }
}

fn step_json(step: &PlannedStep) -> Value {
    let mut out = Map::new();
    out.insert("step".to_string(), json!(step.step.id()));
    out.insert(
        "disposition".to_string(),
        json!(match step.disposition {
            Disposition::Required => "required",
            Disposition::Optional => "optional",
        }),
    );
    if let Value::Object(fields) = placement_json(step.placement) {
        out.extend(fields);
    }
    out.insert("creates".to_string(), json!(step.creates));
    out.insert("changes".to_string(), json!(step.changes));
    out.insert("starts_services".to_string(), json!(step.starts_services));
    out.insert("sends_externally".to_string(), json!(step.sends_externally));
    out.insert("affects".to_string(), json!(affects_name(step.affects)));
    out.insert("runs_now".to_string(), json!(step.runs_now()));
    Value::Object(out)
}

fn status_json(status: &Status) -> Value {
    json!({
        "local_ready": status.local_ready,
        "remote_unconfigured": status.remote_unconfigured,
        "deferred": status.deferred,
        "declined": status.declined,
        // Nobody answered: neither deferred nor declined.
        "unanswered": status.unanswered,
    })
}

fn first_use_name(first_use: FirstUse) -> &'static str {
    match first_use {
        FirstUse::OpenProjectLocally => "open_project_locally",
        FirstUse::OpenLocallyAndFinishRemoteLater => "open_locally_and_finish_remote_later",
        FirstUse::FinishTheRequiredStepsFirst => "finish_the_required_steps_first",
    }
}

fn render(answer: &Plan) -> Value {
    json!({
        "section": "F02",
        "steps": answer.steps.iter().map(step_json).collect::<Vec<_>>(),
        "status": status_json(&answer.status),
        "resumption": answer.resumption.as_ref().map(|r| json!({
            "step": r.step,
            "cause": cause_name(r.cause),
            "remaining": r.remaining,
        })),
        "first_use": first_use_name(answer.first_use),
        // An opaque tag over the kernel's fingerprint: equal plans tag equal,
        // and none of the caller's input rides out on it.
        // f2op2: the kernel's own published identity, so what is compared and
        // what is published are one value. The fingerprint itself still never
        // crosses the wire.
        "plan_tag": answer.tag,
        "consent_still_valid": answer.consent_still_valid,
        "running_steps": answer.running_steps(),
        "written_files": answer.written_files(),
    })
}
