//! The JSON boundary of [`crate::failure`].
//!
//! The kernel classifies; this module reads a payload and renders the answer,
//! in the convention the other op modules use: one `dispatch(op, payload)`,
//! ops it does not own refused without running anything, and an error
//! vocabulary namespaced with the op name.
//!
//! Two things this boundary refuses to do, both because the alternative reads
//! as fine:
//!
//! * **It echoes no caller text.** A token, a request body or a filesystem
//!   path handed in is read for the facts it states and never copied into the
//!   answer. The one caller string that does come back is the request id,
//!   which the caller already holds and which duplicate notifications are
//!   linked by.
//! * **It takes no code from the caller.** A payload carrying a numeric code
//!   is refused rather than ignored, so a surface cannot slip a common code
//!   into a vocabulary that has none.

#![forbid(unsafe_code)]

use serde_json::{json, Map, Value};

use crate::failure::{Action, Committed, ExistingCode, Outcome, Refusal, Report, Retry, Surface};

pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    match op {
        "failure" => classify(payload),
        _ => Err("failure/unsupported-op"),
    }
}

/// Fields through which a caller could hand in a code of its own. Named, so
/// the refusal fires on presence rather than on a guess about the value.
const CODE_FIELDS: &[&str] = &[
    "code",
    "codes",
    "exit_code",
    "status",
    "http_status",
    "errno",
];

fn classify(payload: &Value) -> Result<Value, &'static str> {
    let obj = payload
        .as_object()
        .ok_or("failure/payload-must-be-object")?;
    for field in CODE_FIELDS {
        if obj.contains_key(*field) {
            return Err(Refusal::CallerSuppliedCode.word());
        }
    }
    let outcome = read_outcome(obj)?;
    let committed = read_tristate(obj, "committed")?;
    let retry = read_retry(obj)?;
    let surfaces = read_surfaces(obj)?;
    let completed_part = read_completed_part(obj)?;
    let request_id = obj
        .get("request_id")
        .and_then(Value::as_str)
        .ok_or("failure/request-id-must-be-a-string")?;
    if request_id.trim().is_empty() {
        return Err("failure/request-id-must-be-a-string");
    }
    let report = Report::classify(
        outcome,
        committed,
        retry,
        &surfaces,
        completed_part,
        request_id,
    )
    .map_err(Refusal::word)?;
    Ok(render(&report))
}

fn read_outcome(obj: &Map<String, Value>) -> Result<Outcome, &'static str> {
    let word = obj
        .get("outcome")
        .and_then(Value::as_str)
        .ok_or("failure/outcome-must-be-a-word")?;
    Ok(match word {
        "failed" => Outcome::Failed,
        "cancelled_by_user" => Outcome::CancelledByUser,
        "result_unknown" => Outcome::ResultUnknown,
        "unsupported" => Outcome::Unsupported,
        "partly_done" => Outcome::PartlyDone,
        _ => return Err("failure/unknown-outcome"),
    })
}

/// An absent fact is `NotObserved`. It is never read as `No`, which would
/// invite a retry of a change that may have landed.
fn read_tristate(obj: &Map<String, Value>, field: &str) -> Result<Committed, &'static str> {
    match obj.get(field) {
        None | Some(Value::Null) => Ok(Committed::NotObserved),
        Some(Value::String(word)) => match word.as_str() {
            "yes" => Ok(Committed::Yes),
            "no" => Ok(Committed::No),
            "not_observed" => Ok(Committed::NotObserved),
            _ => Err("failure/committed-must-be-yes-no-or-not-observed"),
        },
        // A boolean would make the third state unsayable, which is the bug.
        Some(_) => Err("failure/committed-must-be-yes-no-or-not-observed"),
    }
}

fn read_retry(obj: &Map<String, Value>) -> Result<Retry, &'static str> {
    match obj.get("retry") {
        None | Some(Value::Null) => Ok(Retry::NotObserved),
        Some(Value::String(word)) => match word.as_str() {
            "safe" => Ok(Retry::Safe),
            "unsafe" => Ok(Retry::Unsafe),
            "not_observed" => Ok(Retry::NotObserved),
            _ => Err("failure/retry-must-be-safe-unsafe-or-not-observed"),
        },
        Some(_) => Err("failure/retry-must-be-safe-unsafe-or-not-observed"),
    }
}

fn read_surfaces(obj: &Map<String, Value>) -> Result<Vec<Surface>, &'static str> {
    let listed = obj
        .get("surfaces")
        .and_then(Value::as_array)
        .ok_or("failure/surfaces-must-be-an-array")?;
    if listed.is_empty() {
        return Err(Refusal::NoSurface.word());
    }
    let mut surfaces = Vec::with_capacity(listed.len());
    for entry in listed {
        let word = entry
            .as_str()
            .ok_or_else(|| Refusal::UnknownSurface.word())?;
        surfaces.push(Surface::from_word(word).ok_or_else(|| Refusal::UnknownSurface.word())?);
    }
    Ok(surfaces)
}

/// The label naming what completed. Read as a label and length-bounded: it is
/// the one free-text field, and a caller must not be able to post a body
/// through it.
fn read_completed_part(obj: &Map<String, Value>) -> Result<Option<String>, &'static str> {
    match obj.get("completed_part") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(label)) => {
            let label = label.trim();
            if label.is_empty() {
                return Ok(None);
            }
            if label.len() > 120 || label.contains('\n') {
                return Err("failure/completed-part-must-be-a-short-label");
            }
            Ok(Some(label.to_string()))
        }
        Some(_) => Err("failure/completed-part-must-be-a-short-label"),
    }
}

/// Render the report. Every value here comes from the kernel; the only caller
/// string that crosses is the request id.
fn render(report: &Report) -> Value {
    let codes: Vec<Value> = report
        .codes()
        .iter()
        .map(|(surface, code)| {
            let mut row = Map::new();
            row.insert("surface".into(), json!(surface.word()));
            match code {
                // Each surface's own shape, kept apart on the wire: a status,
                // an exit value and an error name do not become one string.
                Some(ExistingCode::CliExit(exit)) => {
                    row.insert("kind".into(), json!("cli_exit"));
                    row.insert("exit".into(), json!(exit.code()));
                }
                Some(ExistingCode::HttpStatus(status)) => {
                    row.insert("kind".into(), json!("http_status"));
                    row.insert("status".into(), json!(status));
                }
                Some(ExistingCode::McpError(name)) => {
                    row.insert("kind".into(), json!("mcp_error"));
                    row.insert("error".into(), json!(name));
                }
                Some(ExistingCode::SdkException(name)) => {
                    row.insert("kind".into(), json!("sdk_exception"));
                    row.insert("exception".into(), json!(name));
                }
                // Stated, not filled in from elsewhere.
                None => {
                    row.insert("kind".into(), json!("none_for_this_surface"));
                }
            }
            Value::Object(row)
        })
        .collect();
    json!({
        "outcome": report.outcome_word(),
        "committed": committed_word(report.committed()),
        "retry": retry_word(report.retry()),
        "safe_action": { "kind": report.safe_action().word(),
                         "read_only": report.safe_action().is_read_only() },
        "codes": codes,
        "completed_part": report.completed_part(),
        "request_id": report.request_id()
    })
}

fn committed_word(committed: Committed) -> &'static str {
    match committed {
        Committed::Yes => "yes",
        Committed::No => "no",
        Committed::NotObserved => "not_observed",
    }
}

fn retry_word(retry: Retry) -> &'static str {
    match retry {
        Retry::Safe => "safe",
        Retry::Unsafe => "unsafe",
        Retry::NotObserved => "not_observed",
    }
}

/// Named so the unused-import warning does not hide a rendering that stopped
/// using the kernel's own action words.
const _: fn(Action) -> &'static str = Action::word;
