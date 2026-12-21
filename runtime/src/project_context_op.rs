//! U18 — the JSON boundary of [`crate::project_context`].
//!
//! Same convention as [`crate::candidate_verdict_op`]: one
//! `dispatch(op, payload)`, ops it does not own refused without running
//! anything, its own namespaced errors, nothing coerced (`"upsert"` is not a
//! mode, `null` is not a clear, a number is not a time).
//!
//! What is echoed: the resolved field set the caller itself submitted or
//! observed, the field NAMES, the two times and the refusals. A refusal names
//! the rule and carries no context value at all — not a stored value, and not
//! the over-long id that was refused (`E.md:15`).
//!
//! STUB STEP for the kernel below; the boundary is written against the shape
//! the cases pin.

#![forbid(unsafe_code)]

use serde_json::{json, Map, Value};

use crate::project_context::{resolve, Mode, Request, State};

/// The single entry point. Only `"project-context"` is owned here.
///
/// # Errors
/// An unsupported op, or a payload that is not an object.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    match op {
        "project-context" => project_context(payload),
        _ => Err("project_context/unsupported_op"),
    }
}

fn project_context(payload: &Value) -> Result<Value, &'static str> {
    let obj = payload
        .as_object()
        .ok_or("project_context/payload_must_be_object")?;

    let answer = resolve(&Request {
        mode: match obj.get("mode").and_then(Value::as_str) {
            Some("merge") => Some(Mode::Merge),
            Some("replace") => Some(Mode::Replace),
            _ => None,
        },
        project_id: obj
            .get("project_id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        at: obj.get("at").and_then(Value::as_str).map(ToOwned::to_owned),
        base_revision: obj.get("base_revision").and_then(Value::as_i64),
        submitted: object_of(obj.get("submitted")),
        current_revision: obj
            .get("observed")
            .and_then(|observed| observed.get("current_revision"))
            .and_then(Value::as_i64),
        current: obj
            .get("observed")
            .and_then(|observed| observed.get("current"))
            .and_then(Value::as_object)
            .cloned(),
    });

    let mut out = json!({
        "state": answer.state.as_str(),
        "resolved": answer.resolved,
        "changed_fields": answer.changed_fields,
        "kept_fields": answer.kept_fields,
        "cleared_fields": answer.cleared_fields,
        "refusals": answer.refusals,
        "times": {
            "session": answer.times.session,
            "updated": answer.times.updated,
            "session_changed": answer.times.session_changed,
        },
    });
    if answer.times.pending_conversion == Some(true) {
        out["times"]["pending_conversion"] = json!(true);
    }
    if answer.state == State::Conflict {
        out["conflict"] = json!({
            "current": obj.get("observed").and_then(|o| o.get("current")),
            "submitted": obj.get("submitted"),
            "current_revision": obj
                .get("observed")
                .and_then(|o| o.get("current_revision")),
            "base_revision": obj.get("base_revision"),
        });
    }
    if answer.state == State::Saved {
        out["current_revision"] = json!(obj
            .get("observed")
            .and_then(|o| o.get("current_revision"))
            .and_then(Value::as_i64));
        out["next_revision"] = json!(obj
            .get("observed")
            .and_then(|o| o.get("current_revision"))
            .and_then(Value::as_i64)
            .map(|revision| revision + 1));
    }
    Ok(out)
}

/// The object members of an argument, or an empty set. A non-object submission
/// is an empty one here; the kernel decides what that means.
fn object_of(value: Option<&Value>) -> Map<String, Value> {
    value
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}
