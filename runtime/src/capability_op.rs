//! The JSON boundary of [`crate::capability`]. One `dispatch(op, payload)`,
//! ops it does not own refused without running anything, its own namespaced
//! errors.
//!
//! Strict reading, and one rule above the others: **support is derived, never
//! declared.** A payload that states its own conclusion — a top-level
//! `"supported"` list, or a `"support"` on a row — is refused rather than
//! read, because a caller's claim about a peer is not an observation of one.
//!
//! An absent field is "nobody looked" (`NotObserved`), an explicit `null` is
//! "looked and found nothing" (`Absent`) where the two differ, and neither is
//! ever a permission.

#![forbid(unsafe_code)]

use serde_json::{json, Map, Value};

use crate::capability::{decide, Action, Answer, Evidence, MetaCapabilities, Row, Support};
use crate::resume_plan::Observed;

/// The op this boundary owns. Named in exactly one place.
pub const OP_NAME: &str = "capability";

const INVALID: &str = "capability/invalid_invocation";
/// A conclusion stated by the caller, which this op will not take as a fact.
const DECLARED: &str = "capability/support_declared_not_observed";

/// The single entry point.
///
/// # Errors
/// An unsupported op, a payload that is not an object, a malformed fact, or a
/// payload that declares its own support.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    match op {
        OP_NAME => capability(payload),
        _ => Err("capability/unsupported_op"),
    }
}

fn capability(payload: &Value) -> Result<Value, &'static str> {
    let obj = payload.as_object().ok_or(INVALID)?;
    let asked = actions(obj.get("actions"))?;
    let evidence = read_evidence(obj)?;
    Ok(render(&decide(&evidence, &asked)))
}

// ------------------------------------------------------------------ reading

/// The actions a caller asked about. An empty or absent list is not "all
/// actions": nobody asked, so nothing is answered.
fn actions(value: Option<&Value>) -> Result<Vec<Action>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let name = item.as_str().ok_or(INVALID)?.trim();
                if name.is_empty() {
                    return Err(INVALID);
                }
                out.push(Action::parse(name));
            }
            Ok(out)
        }
        Some(_) => Err(INVALID),
    }
}

/// A string fact: absent is nobody looked, explicit null is looked and found
/// nothing, a non-string is malformed.
fn text(value: Option<&Value>) -> Result<Observed<String>, &'static str> {
    match value {
        None => Ok(Observed::NotObserved),
        Some(Value::Null) => Ok(Observed::Absent),
        Some(Value::String(word)) => Ok(Observed::Present(word.clone())),
        Some(_) => Err(INVALID),
    }
}

/// A generation: a non-negative integer, or not observed. A float or a string
/// is malformed, never rounded or parsed into one.
fn generation(value: Option<&Value>) -> Result<Observed<u64>, &'static str> {
    match value {
        None => Ok(Observed::NotObserved),
        Some(Value::Null) => Ok(Observed::Absent),
        Some(Value::Number(number)) => number.as_u64().map(Observed::Present).ok_or(INVALID),
        Some(_) => Err(INVALID),
    }
}

/// A boolean the prober observed. Absent is false — not because false is a
/// default for a fact, but because these two say "this happened", and a thing
/// nobody reported as having happened did not happen *to the prober*.
fn flag(value: Option<&Value>) -> Result<bool, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(state)) => Ok(*state),
        Some(_) => Err(INVALID),
    }
}

/// The meta of an approved connection. Its action list is the peer's claim,
/// read verbatim; a row inside it that states its own support is refused.
fn meta(value: Option<&Value>) -> Result<Observed<MetaCapabilities>, &'static str> {
    match value {
        None => Ok(Observed::NotObserved),
        // An explicit null is a connection whose meta was looked for and not
        // found, which is still not a fact about what the peer can do.
        Some(Value::Null) => Ok(Observed::Absent),
        Some(Value::Object(obj)) => {
            if obj.contains_key("supported") || obj.contains_key("support") {
                return Err(DECLARED);
            }
            let actions = match obj.get("actions") {
                Some(Value::Array(items)) => {
                    let mut out = Vec::with_capacity(items.len());
                    for item in items {
                        out.push(item.as_str().ok_or(INVALID)?.to_string());
                    }
                    out
                }
                // A meta with no action list listed no actions. That is an
                // observation, and it decides `Unsupported` for every action.
                None | Some(Value::Null) => Vec::new(),
                Some(_) => return Err(INVALID),
            };
            Ok(Observed::Present(MetaCapabilities {
                generation: generation(obj.get("generation"))?,
                actions,
            }))
        }
        Some(_) => Err(INVALID),
    }
}

fn read_evidence(obj: &Map<String, Value>) -> Result<Evidence, &'static str> {
    // A conclusion at the top level is refused before anything is read: this
    // op derives support from a meta, and takes none from a caller.
    if obj.contains_key("supported") || obj.contains_key("support") {
        return Err(DECLARED);
    }
    Ok(Evidence {
        cli_version: text(obj.get("cli_version"))?,
        daemon_id: text(obj.get("daemon_id"))?,
        meta: meta(obj.get("meta"))?,
        generation: generation(obj.get("generation"))?,
        interrupted: flag(obj.get("interrupted"))?,
        meta_conflict: flag(obj.get("meta_conflict"))?,
    })
}

// ----------------------------------------------------------------- rendering

/// One row. `why` is present exactly when nothing was decided, and `ground` is
/// `meta` exactly when something was: the two can never both be filled in, so
/// a reader cannot mistake a withheld answer for a grounded one.
fn row_json(row: &Row) -> Value {
    let (support, why) = match &row.support {
        Support::Supported => ("supported", Value::Null),
        Support::Unsupported => ("unsupported", Value::Null),
        Support::Unconfirmed(why) => ("unconfirmed", json!(why.name())),
    };
    json!({
        "action": row.action.name(),
        "known_action": row.action.is_known(),
        "support": support,
        "why": why,
        "ground": row.ground.name(),
    })
}

/// The answer. There is no field here that says compatible, incompatible or
/// ready: the three words per action are the whole of what is known.
fn render(answer: &Answer) -> Value {
    json!({
        "section": "D01",
        "per_action": answer.per_action.iter().map(row_json).collect::<Vec<Value>>(),
        "judge_again": answer.judge_again,
    })
}
