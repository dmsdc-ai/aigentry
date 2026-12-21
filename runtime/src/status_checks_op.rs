//! A07 — the JSON boundary of [`crate::status_checks`].
//!
//! Same convention as [`crate::precheck`]: one `dispatch(op, payload)`, ops it
//! does not own refused without running anything, its own namespaced errors.
//!
//! Strict reading:
//!
//! * **A missing fact is not-observed.** A check with no observation is a row
//!   the kernel reports as `not_observed`; an absent `outbound` is
//!   `not_reported`, which is **not** a zero — only the harness can see an
//!   outbound request, and silence is not a claim that none was made.
//! * **A malformed fact is a named refusal.** An unknown outcome word, a
//!   non-integer elapsed time, a missing budget: each is its own error.
//! * **Nothing is coerced and no rejected label is echoed.** An id that is not
//!   a label reaches the kernel as the caller stated it and is answered with
//!   `id_not_a_label`; the answer renders the id only when it *is* a label.

#![forbid(unsafe_code)]

use serde_json::{json, Map, Value};

use crate::status_checks::{
    is_label, run_cancelled, Action, Budget, Cancellation, Check, Forbidden, LocalTarget,
    Observation, OutboundReport, Outcome, Overall, Reason, Report, Requirement, Row, Status,
    Target,
};

/// The single entry point. Only `"status-checks"` is owned here.
///
/// # Errors
/// An unsupported op, a payload that is not an object, or a malformed fact.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    match op {
        "status-checks" => status_checks(payload),
        _ => Err("status-checks/unsupported-op"),
    }
}

fn status_checks(payload: &Value) -> Result<Value, &'static str> {
    let obj = payload
        .as_object()
        .ok_or("status-checks/payload-must-be-object")?;
    let checks = read_checks(obj.get("checks"))?;
    let observations = read_observations(obj.get("observations"))?;
    // The budget is the caller's own limit and has no safe default: a made-up
    // one would time checks out, or never time them out, on the kernel's say-so.
    let limit_ms = obj
        .get("budget_ms")
        .and_then(Value::as_u64)
        .ok_or("status-checks/invalid-budget")?;
    let cancel = match obj.get("cancelled_at_ms") {
        None | Some(Value::Null) => None,
        Some(value) => Some(Cancellation {
            at_ms: value.as_u64().ok_or("status-checks/invalid-cancellation")?,
        }),
    };
    let report = run_cancelled(&checks, Budget { limit_ms }, &observations, cancel);
    Ok(render(&report))
}

// ------------------------------------------------------------------ reading

fn target(value: Option<&Value>) -> Result<Target, &'static str> {
    match value.and_then(Value::as_str) {
        Some("installed_artifact") => Ok(Target::Local(LocalTarget::InstalledArtifact)),
        Some("local_service_status") => Ok(Target::Local(LocalTarget::LocalServiceStatus)),
        Some("local_config_read") => Ok(Target::Local(LocalTarget::LocalConfigRead)),
        // A forbidden target is *stated*, not dropped: the kernel refuses it by
        // name, and dropping it here would turn a refusal into a silent pass.
        Some("npm_exec") => Ok(Target::NotPermitted(Forbidden::NpmExec)),
        Some("registry_request") => Ok(Target::NotPermitted(Forbidden::RegistryRequest)),
        Some("audit_send") => Ok(Target::NotPermitted(Forbidden::AuditSend)),
        Some("key_generation") => Ok(Target::NotPermitted(Forbidden::KeyGeneration)),
        Some("daemon_change") => Ok(Target::NotPermitted(Forbidden::DaemonChange)),
        _ => Err("status-checks/invalid-target"),
    }
}

fn requirement(value: Option<&Value>) -> Result<Requirement, &'static str> {
    match value.and_then(Value::as_str) {
        Some("required") => Ok(Requirement::Required),
        Some("optional") => Ok(Requirement::Optional),
        _ => Err("status-checks/invalid-requirement"),
    }
}

fn read_checks(value: Option<&Value>) -> Result<Vec<Check>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(rows)) => {
            let mut out = Vec::with_capacity(rows.len());
            for row in rows {
                let row = row.as_object().ok_or("status-checks/invalid-check-row")?;
                let id = row
                    .get("id")
                    .and_then(Value::as_str)
                    .ok_or("status-checks/invalid-id")?;
                // Whether the id is a *label* is the kernel's judgement, not
                // this module's: it answers `id_not_a_label` without echoing it.
                // a7op2 (Wave23Review): **required**, and absent is not `false`.
                // This flag decides whether a check may be answered from what is
                // already on the machine, so reading silence as "no download
                // needed" made a checker that must fetch something report
                // `locally_installed` — the reassuring answer, from a fact
                // nobody stated. There is no safe default: `true` would invent
                // an outbound requirement, `false` hides one. The caller says.
                let needs_external_download = match row.get("needs_external_download") {
                    Some(Value::Bool(flag)) => *flag,
                    None | Some(Value::Null) | Some(_) => {
                        return Err("status-checks/invalid-needs-external-download")
                    }
                };
                out.push(Check {
                    id: id.to_string(),
                    requirement: requirement(row.get("requirement"))?,
                    target: target(row.get("target"))?,
                    needs_external_download,
                });
            }
            Ok(out)
        }
        Some(_) => Err("status-checks/invalid-checks"),
    }
}

fn outcome(value: Option<&Value>) -> Result<Outcome, &'static str> {
    match value.and_then(Value::as_str) {
        Some("present") => Ok(Outcome::Present),
        Some("missing") => Ok(Outcome::Missing),
        Some("broken") => Ok(Outcome::Broken),
        Some("unsupported") => Ok(Outcome::Unsupported),
        Some("no_answer") => Ok(Outcome::NoAnswer),
        _ => Err("status-checks/invalid-outcome"),
    }
}

/// The outbound report. Absent is `not_reported` — nobody watched — and that
/// is deliberately not a zero.
fn outbound(value: Option<&Value>) -> Result<OutboundReport, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(OutboundReport::NotReported),
        Some(Value::String(word)) if word == "not_reported" => Ok(OutboundReport::NotReported),
        Some(Value::String(word)) if word == "none" => Ok(OutboundReport::ReportedNone),
        Some(Value::Number(count)) => {
            let count = count
                .as_u64()
                .and_then(|n| u32::try_from(n).ok())
                .ok_or("status-checks/invalid-outbound")?;
            Ok(OutboundReport::Reported(count))
        }
        Some(_) => Err("status-checks/invalid-outbound"),
    }
}

fn read_observations(value: Option<&Value>) -> Result<Vec<Observation>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(rows)) => {
            let mut out = Vec::with_capacity(rows.len());
            for row in rows {
                let row = row
                    .as_object()
                    .ok_or("status-checks/invalid-observation-row")?;
                let owned_child = match row.get("owned_child") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(label)) => Some(label.clone()),
                    Some(_) => return Err("status-checks/invalid-owned-child"),
                };
                out.push(Observation {
                    id: row
                        .get("id")
                        .and_then(Value::as_str)
                        .ok_or("status-checks/invalid-id")?
                        .to_string(),
                    outcome: outcome(row.get("outcome"))?,
                    elapsed_ms: row
                        .get("elapsed_ms")
                        .and_then(Value::as_u64)
                        .ok_or("status-checks/invalid-elapsed")?,
                    owned_child,
                    outbound: outbound(row.get("outbound"))?,
                });
            }
            Ok(out)
        }
        Some(_) => Err("status-checks/invalid-observations"),
    }
}

// ----------------------------------------------------------------- rendering

fn forbidden_name(forbidden: Forbidden) -> &'static str {
    match forbidden {
        Forbidden::NpmExec => "npm_exec",
        Forbidden::RegistryRequest => "registry_request",
        Forbidden::AuditSend => "audit_send",
        Forbidden::KeyGeneration => "key_generation",
        Forbidden::DaemonChange => "daemon_change",
    }
}

fn status_name(status: Status) -> &'static str {
    match status {
        Status::Waiting => "waiting",
        Status::Observed => "observed",
        Status::Complete => "complete",
        Status::TimedOut => "timed_out",
        Status::Cancelled => "cancelled",
    }
}

fn reason_name(reason: Reason) -> &'static str {
    match reason {
        Reason::LocallyInstalled => "locally_installed",
        Reason::LocalNotInstalled => "local_not_installed",
        Reason::LocalInstallBroken => "local_install_broken",
        Reason::FeatureUnsupported => "feature_unsupported",
        Reason::Unconfirmed => "unconfirmed",
        Reason::OutsidePermittedVocabulary(_) => "outside_permitted_vocabulary",
        Reason::CancelledByCaller => "cancelled_by_caller",
        Reason::NotObserved => "not_observed",
        Reason::OutboundRequestReported => "outbound_request_reported",
        Reason::OutboundUnconfirmed => "outbound_unconfirmed",
        Reason::IdNotALabel => "id_not_a_label",
        Reason::ChildLabelNotALabel => "child_label_not_a_label",
    }
}

fn action_name(action: Action) -> &'static str {
    match action {
        Action::None => "none",
        Action::InstallLocally => "install_locally",
        Action::RepairLocalInstall => "repair_local_install",
        Action::RetryAsNewRead => "retry_as_new_read",
        Action::NoneUnsupported => "none_unsupported",
        Action::WithdrawDeclaration => "withdraw_declaration",
    }
}

fn overall_name(overall: Overall) -> &'static str {
    match overall {
        Overall::Ok => "ok",
        Overall::Failed => "failed",
        Overall::Unconfirmed => "unconfirmed",
        Overall::Cancelled => "cancelled",
        Overall::Refused => "refused",
    }
}

/// An id is rendered only when it is a label. A rejected one is `null`, with
/// the reason saying why — echoing it is the leak that rule exists to prevent.
fn id_json(id: &str) -> Value {
    if is_label(id) {
        Value::String(id.to_string())
    } else {
        Value::Null
    }
}

fn row_json(row: &Row) -> Value {
    let mut out = Map::new();
    out.insert("id".to_string(), id_json(&row.id));
    out.insert(
        "requirement".to_string(),
        json!(match row.requirement {
            Requirement::Required => "required",
            Requirement::Optional => "optional",
        }),
    );
    out.insert("status".to_string(), json!(status_name(row.status)));
    out.insert("reason".to_string(), json!(reason_name(row.reason)));
    if let Reason::OutsidePermittedVocabulary(forbidden) = row.reason {
        // Which forbidden thing was asked for is the caller's own declared
        // word, not a value of theirs: it is one of five fixed names.
        out.insert("forbidden".to_string(), json!(forbidden_name(forbidden)));
    }
    out.insert("elapsed_ms".to_string(), json!(row.elapsed_ms));
    out.insert("next".to_string(), json!(action_name(row.next)));
    out.insert("invoked".to_string(), json!(row.invoked));
    Value::Object(out)
}

fn render(report: &Report) -> Value {
    json!({
        "section": "A07",
        "rows": report.rows.iter().map(row_json).collect::<Vec<_>>(),
        "unfinished": report.unfinished.iter().map(|id| id_json(id)).collect::<Vec<_>>(),
        "overall": overall_name(report.overall),
        "external_requests": {
            "reported": report.external_requests.reported,
            "partly_unknown": report.external_requests.partly_unknown,
            // Only this field may be read as "nothing left this host".
            "confirmed_none": report.external_requests.is_confirmed_none(),
        },
        "reclaim": report.reclaim.iter().map(|id| id_json(id)).collect::<Vec<_>>(),
    })
}
