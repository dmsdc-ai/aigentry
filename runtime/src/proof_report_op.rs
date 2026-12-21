//! U13 — the JSON boundary of [`crate::proof_report`].
//!
//! Same convention as [`crate::candidate_verdict_op`]: one `dispatch(op,
//! payload)`, ops it does not own refused without running anything, its own
//! namespaced errors, nothing coerced (`null` is *not looked*, `0` is not
//! `false`, a word is not a number).
//!
//! What it never does: build, clone or serialise a [`Permit`], emit a
//! wall-clock date (durations only), or answer anything a caller could replay
//! as a permission — a request that even carries `permitted`, `matches` or
//! `verdict` is refused outright.
//!
//! [`Permit`]: crate::policy::Permit

#![forbid(unsafe_code)]

use serde_json::{json, Map, Value};

use crate::proof_report::{report, Authority, Reason, Refusal, Stated, OP_NAME, TARGET_SOURCE};

/// Keys that would turn a report into a permission, or into a verdict this op
/// does not give. Their mere presence is a refusal: the answer is never
/// something a caller could replay.
const FORBIDDEN_KEYS: &[&str] = &["permitted", "matches", "verdict"];

/// The single entry point. Only [`OP_NAME`] is owned here.
///
/// # Errors
/// An unsupported op, a payload that is not an object, a request carrying a
/// permission-shaped key, or any refusal of the kernel.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    if op == OP_NAME {
        proof_report(payload)
    } else {
        Err("proof_report/unsupported_op")
    }
}

fn proof_report(payload: &Value) -> Result<Value, &'static str> {
    let obj = payload
        .as_object()
        .ok_or("proof_report/payload_must_be_object")?;
    let stated_obj = match obj.get("stated") {
        None | Some(Value::Null) => Map::new(),
        Some(Value::Object(map)) => map.clone(),
        Some(_) => return Err("proof_report/payload_must_be_object"),
    };
    for key in FORBIDDEN_KEYS {
        if obj.contains_key(*key) || stated_obj.contains_key(*key) {
            return Err("proof_report/invalid_request");
        }
    }

    let stated = read_stated(&stated_obj)?;
    let now_ms = millis(obj.get("now_ms"))?;
    let answer = report(&stated, now_ms).map_err(Refusal::name)?;
    Ok(render(&stated, &answer))
}

// ------------------------------------------------------------------ reading

/// A stated millisecond count. Absent or `null` is **not looked**; anything
/// that is not a non-negative integer is malformed, and a negative one is not
/// turned into zero.
fn millis(value: Option<&Value>) -> Result<Option<u64>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(number)) => number
            .as_u64()
            .map(Some)
            .ok_or("proof_report/invalid_request"),
        Some(_) => Err("proof_report/invalid_request"),
    }
}

/// A stated string. Absent or `null` is not looked; a blank one is *stated*
/// and reaches the kernel, which is what makes a blank `engine_id` a named
/// engine rather than an absent one.
fn text(value: Option<&Value>) -> Result<Option<String>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(word)) => Ok(Some(word.clone())),
        Some(_) => Err("proof_report/invalid_request"),
    }
}

/// What the holder says about the authority. By name only: `0`, `1` and
/// `"yes"` are not statements about an authority.
fn authority(value: Option<&Value>) -> Result<Authority, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Authority::NotStated),
        Some(Value::String(word)) => match word.as_str() {
            "intact" => Ok(Authority::Intact),
            "rebuilt" | "replaced" => Ok(Authority::Rebuilt),
            "not_stated" => Ok(Authority::NotStated),
            _ => Err("proof_report/invalid_request"),
        },
        Some(_) => Err("proof_report/invalid_request"),
    }
}

fn read_stated(obj: &Map<String, Value>) -> Result<Stated, &'static str> {
    let capabilities = match obj.get("capabilities") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                item.as_str()
                    .map(str::to_string)
                    .ok_or("proof_report/invalid_request")
            })
            .collect::<Result<Vec<String>, _>>()?,
        Some(_) => return Err("proof_report/invalid_request"),
    };
    let spent = match obj.get("spent") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(flag)) => Some(*flag),
        Some(_) => return Err("proof_report/invalid_request"),
    };

    Ok(Stated {
        scope: text(obj.get("scope"))?,
        target: text(obj.get("target"))?,
        capabilities,
        issued_at_ms: millis(obj.get("issued_at_ms"))?,
        granted_ms: millis(obj.get("granted_ms"))?,
        ceiling_ms: millis(obj.get("ceiling_ms"))?,
        engine_id: text(obj.get("engine_id"))?,
        minted_by: text(obj.get("minted_by"))?,
        authority: authority(obj.get("authority_stamp"))?,
        spent,
    })
}

// ----------------------------------------------------------------- rendering

/// Who the proof was issued to — as stated. `target_source` is in the answer
/// on purpose: the engine never verified `target`, so a reader must not take
/// it for a verified identity.
fn issued_to(stated: &Stated) -> Value {
    json!({
        "scope": stated.scope.clone().map_or(Value::Null, Value::String),
        "target": stated.target.clone().map_or(Value::Null, Value::String),
        "target_source": TARGET_SOURCE,
    })
}

/// Validity as **durations only**. There is no field here for a date, an
/// instant or a deadline: the clock behind a permit is monotonic
/// (`policy.rs:1920-1925`), so any date computed from it would be invented.
///
/// `remaining_ms` is present only when there is validity left — an expired or
/// unknown proof carries no such key at all, rather than a zero or a negative
/// number dressed up as one.
fn validity(answer: &crate::proof_report::Report) -> Value {
    let mut out = Map::new();
    out.insert("state".to_string(), json!(answer.state.name()));
    if let Some(remaining_ms) = answer.remaining_ms {
        out.insert("remaining_ms".to_string(), json!(remaining_ms));
    }
    out.insert(
        "granted_ms".to_string(),
        answer.granted_ms.map_or(Value::Null, |ms| json!(ms)),
    );
    out.insert("clamped".to_string(), json!(answer.clamped));
    Value::Object(out)
}

/// The whole answer, under the kernel's own names and with no key beyond the
/// four the unit's interface names. In particular there is no `permitted`, no
/// `token` and nothing else a caller could carry back as an authorisation.
fn render(stated: &Stated, answer: &crate::proof_report::Report) -> Value {
    json!({
        "issued_to": issued_to(stated),
        "validity": validity(answer),
        "capabilities": stated.capabilities.clone(),
        "reasons": answer.reasons.iter().map(|r| Reason::name(*r)).collect::<Vec<_>>(),
    })
}
