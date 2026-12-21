//! U1 — the JSON boundary of [`crate::capture_store`].
//!
//! Same convention as [`crate::status_checks_op`]: one `dispatch(op, payload)`,
//! ops it does not own refused without running anything, its own namespaced
//! errors, and **no rejected caller value echoed back** — a root that is not
//! absolute is answered by name and never rendered.
//!
//! Strict reading:
//!
//! * **A missing fact is not-observed.** `observed.store = null` is "nobody
//!   looked", answered `invalid_invocation`, never "the store is empty".
//! * **A malformed fact is a named refusal.** A non-integer `limit` is
//!   `limit_must_be_integer`; a negative one is `invalid_invocation`; a
//!   non-integer or negative count is `invalid_invocation`.
//! * **No IO.** This op reads no path, opens nothing, creates nothing and
//!   initialises nothing — which is why it is admissible on `cli.mjs`'s
//!   `ALLOWED_OPS` under that list's own rule (`cli.mjs:54-56`).

#![forbid(unsafe_code)]

use serde_json::{json, Value};

use crate::capture_store::{decide, Answer, Candidate, Observed, Refusal, Request, StoreFacts};

/// The op this module owns. **Provisional name** — a public name is the user's
/// decision before any release — and it lives only here.
pub const OP_NAME: &str = "capture-inventory";

/// The wire layout of the answer, which is not the store's own layout.
const ANSWER_SCHEMA_VERSION: u64 = 1;

/// The single entry point. Only [`OP_NAME`] is owned here.
///
/// # Errors
/// An unsupported op, a payload that is not an object, or any refusal of the
/// kernel's closed vocabulary.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    if op != OP_NAME {
        return Err("capture_inventory/unsupported-op");
    }
    let request = read_request(payload)?;
    let answer = decide(&request).map_err(Refusal::as_str)?;
    Ok(render(&answer))
}

// ------------------------------------------------------------------ reading

const INVALID: &str = "capture_inventory/invalid_invocation";

/// A count field: a non-negative integer, or not observed. A float, a string, a
/// bool or a negative number is a malformed invocation, never a zero.
fn count(value: Option<&Value>) -> Result<Observed<u64>, &'static str> {
    match value {
        None => Ok(Observed::NotObserved),
        Some(Value::Null) => Ok(Observed::Absent),
        Some(Value::Number(n)) => n.as_u64().map(Observed::Present).ok_or(INVALID),
        Some(_) => Err(INVALID),
    }
}

fn store_facts(value: Option<&Value>) -> Result<Observed<StoreFacts>, &'static str> {
    match value {
        // Absent and explicit null are the same thing here: nobody looked.
        None | Some(Value::Null) => Ok(Observed::NotObserved),
        Some(Value::Object(obj)) => {
            let present = match obj.get("present") {
                Some(Value::Bool(flag)) => *flag,
                // Whether the root is readable is the one fact this op cannot
                // find out for itself, so it has no default.
                _ => return Err(INVALID),
            };
            Ok(Observed::Present(StoreFacts {
                present,
                entries_seen: count(obj.get("entries_seen"))?,
                schema_version: count(obj.get("schema_version"))?,
                entries_declared: count(obj.get("entries_declared"))?,
            }))
        }
        Some(_) => Err(INVALID),
    }
}

fn candidates(value: Option<&Value>) -> Result<Observed<Vec<Candidate>>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Observed::NotObserved),
        Some(Value::Array(rows)) => {
            let mut out = Vec::with_capacity(rows.len());
            for row in rows {
                let row = row.as_object().ok_or(INVALID)?;
                out.push(Candidate {
                    path: row
                        .get("path")
                        .and_then(Value::as_str)
                        .ok_or(INVALID)?
                        .to_string(),
                    version: row
                        .get("version")
                        .and_then(Value::as_str)
                        .ok_or(INVALID)?
                        .to_string(),
                    has_run_inventory: match row.get("has_run_inventory") {
                        Some(Value::Bool(flag)) => *flag,
                        _ => return Err(INVALID),
                    },
                });
            }
            Ok(Observed::Present(out))
        }
        Some(_) => Err(INVALID),
    }
}

/// `limit` has two distinct malformations, and the spec keeps them apart: a
/// value that is not an integer at all, and an integer that is out of range.
fn limit(value: Option<&Value>) -> Result<Option<u64>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(n)) => match n.as_u64() {
            Some(cap) => Ok(Some(cap)),
            // `-1` is an integer the caller spelled correctly and cannot mean.
            None => Err(INVALID),
        },
        Some(_) => Err("capture_inventory/limit_must_be_integer"),
    }
}

/// Did the caller's own inventory lookup throw? `true` is the report of a
/// throw; absent is "it ran and did not"; `null` is "nobody ran it".
fn inventory_error(value: Option<&Value>) -> Result<Observed<()>, &'static str> {
    match value {
        None | Some(Value::Bool(false)) => Ok(Observed::Absent),
        Some(Value::Null) => Ok(Observed::NotObserved),
        Some(Value::Bool(true)) => Ok(Observed::Present(())),
        Some(_) => Err(INVALID),
    }
}

fn read_request(payload: &Value) -> Result<Request, &'static str> {
    let obj = payload
        .as_object()
        .ok_or("capture_inventory/payload_must_be_object")?;
    let root = obj
        .get("root")
        .and_then(Value::as_str)
        .ok_or(INVALID)?
        .to_string();
    let package_root = match obj.get("package_root") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some(text.clone()),
        Some(_) => return Err(INVALID),
    };
    let observed = match obj.get("observed") {
        Some(Value::Object(map)) => map,
        // The whole observation block missing is not an empty observation.
        _ => return Err(INVALID),
    };
    Ok(Request {
        root,
        package_root,
        limit: limit(obj.get("limit"))?,
        store: store_facts(observed.get("store"))?,
        candidates: candidates(observed.get("candidates"))?,
        inventory_error: inventory_error(observed.get("inventory_error"))?,
    })
}

// ----------------------------------------------------------------- rendering

fn render(answer: &Answer) -> Value {
    let mut out = json!({
        "schema_version": ANSWER_SCHEMA_VERSION,
        "state": answer.state.as_str(),
        "exit": answer.state.exit(),
        "complete": answer.complete,
        "blockers": answer
            .blockers
            .iter()
            .map(|b| Value::String(b.as_str().to_string()))
            .collect::<Vec<_>>(),
    });
    // Rendered only when something was actually counted: a `0` where nothing
    // was looked at is the absence-as-zero this unit exists to refuse.
    if let Some(entries) = answer.entries {
        out["entries"] = json!(entries);
    }
    out
}
