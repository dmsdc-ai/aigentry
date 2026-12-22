//! `action-state` — the boundary of the offered-action decision.
//!
//! Parses a payload, asks the kernel, and renders the verdict. It decides
//! nothing itself.
//!
//! # Refuse, never coerce
//!
//! The one thing this boundary must get right. A `plan` arriving as `"7"`,
//! `7.5`, `1e400` or a number beyond `u64` is **refused by name**, never
//! rounded, parsed or wrapped into a value. Coercion here would be
//! indistinguishable from the caller having observed the value, and the
//! kernel would then answer `still` for an action nobody established was
//! current — the exact failure the kernel's first rule exists to prevent.
//!
//! An unknown key is refused for the same reason: a payload with
//! `genaration` misspelled must not be read as "the generation was not
//! observed" and silently get a softer answer than the caller asked for.

use serde_json::{json, Map, Value};

use crate::action_state::{
    decide, ActionId, Current, Observed, Offered, RequestId, Seen, Verdict, What, Why,
};

/// The op's name on the route. **Provisional** — a public name is the user's
/// decision before any release — and it lives in exactly this one place.
pub const OP: &str = "action-state";

/// The request's own keys. An unknown key is a caller mistake, never
/// something this op quietly ignores.
const REQUEST_FIELDS: &[&str] = &["offered", "current", "seen"];
const OFFERED_FIELDS: &[&str] = &["action", "plan", "generation", "request"];
const CURRENT_FIELDS: &[&str] = &["plan", "generation"];

/// Refusal codes, namespaced to this op. A closed set of fixed words: no
/// caller text, number or identifier ever appears in one.
const PAYLOAD_MUST_BE_OBJECT: &str = "action-state/payload_must_be_object";
const UNKNOWN_FIELD: &str = "action-state/unknown_field";
const OFFERED_MISSING: &str = "action-state/offered_missing";
const CURRENT_MISSING: &str = "action-state/current_missing";
const NOT_A_WHOLE_NUMBER: &str = "action-state/not_a_whole_number";
const NOT_A_LABEL: &str = "action-state/not_a_label";
const SEEN_NOT_A_LIST: &str = "action-state/seen_not_a_list";
const WRONG_OP: &str = "action-state/wrong_op";

/// An object with exactly these keys and no others.
fn exact_object<'a>(
    value: &'a Value,
    fields: &[&str],
) -> Result<&'a Map<String, Value>, &'static str> {
    let object = value.as_object().ok_or(PAYLOAD_MUST_BE_OBJECT)?;
    for key in object.keys() {
        if !fields.contains(&key.as_str()) {
            return Err(UNKNOWN_FIELD);
        }
    }
    Ok(object)
}

/// A `u64` that was written as one.
///
/// `serde_json`'s `as_u64` is the whole guard: it is `None` for a string, a
/// float, a negative, a boolean, a list, an object, and for anything that
/// does not fit. Nothing is parsed out of a string and nothing is rounded —
/// a caller that meant a number writes a number.
fn whole_number(value: Option<&Value>) -> Result<u64, &'static str> {
    value.and_then(Value::as_u64).ok_or(NOT_A_WHOLE_NUMBER)
}

/// The same, but where *absence of the key* is a legitimate input meaning
/// "nobody looked" — while a key that is present and malformed is still a
/// refusal. The difference matters: a missing `generation` is an honest
/// `NotObserved`, a `generation` of `"3"` is a caller error.
fn observed_number(object: &Map<String, Value>, key: &str) -> Result<Observed<u64>, &'static str> {
    match object.get(key) {
        None => Ok(Observed::NotObserved),
        // An explicit null is "looked, nothing there" — distinct from the
        // key being absent, and neither is a value.
        Some(Value::Null) => Ok(Observed::Absent),
        Some(value) => value
            .as_u64()
            .map(Observed::Present)
            .ok_or(NOT_A_WHOLE_NUMBER),
    }
}

fn label_action(value: Option<&Value>) -> Result<ActionId, &'static str> {
    ActionId::new(value.and_then(Value::as_str).ok_or(NOT_A_LABEL)?).ok_or(NOT_A_LABEL)
}

fn label_request(value: Option<&Value>) -> Result<RequestId, &'static str> {
    RequestId::new(value.and_then(Value::as_str).ok_or(NOT_A_LABEL)?).ok_or(NOT_A_LABEL)
}

/// Decide whether an offered action may still be taken.
///
/// # Errors
/// One of this op's namespaced refusals when the payload is not what it
/// claims to be. A refusal is **not a verdict**: a caller that sent a
/// malformed plan is told so, and is not handed a softer answer it might
/// act on.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    if op != OP {
        return Err(WRONG_OP);
    }
    let root = exact_object(payload, REQUEST_FIELDS)?;

    let offered_value = root.get("offered").ok_or(OFFERED_MISSING)?;
    let offered_object = exact_object(offered_value, OFFERED_FIELDS)?;
    let offered = Offered {
        action: label_action(offered_object.get("action"))?,
        // The offer's own two numbers are required: an action offered from
        // a world nobody recorded is not an offer this op can reason about.
        plan: whole_number(offered_object.get("plan"))?,
        generation: whole_number(offered_object.get("generation"))?,
        request: label_request(offered_object.get("request"))?,
    };

    let current_value = root.get("current").ok_or(CURRENT_MISSING)?;
    let current_object = exact_object(current_value, CURRENT_FIELDS)?;
    let current = Current {
        plan: observed_number(current_object, "plan")?,
        generation: observed_number(current_object, "generation")?,
    };

    let seen = match root.get("seen") {
        // No key is no statement. It is not "nothing has been served yet",
        // which is what reading it as an empty list says, and it is not a
        // reason to refuse either: the request is well formed, the fact is
        // simply missing, and the kernel withholds on it.
        None => Observed::NotObserved,
        Some(Value::Array(ids)) => {
            let mut history = Seen::new();
            for id in ids {
                history.record(&label_request(Some(id))?);
            }
            // An explicit list is a statement, empty or not: the caller
            // looked and these are the ids.
            Observed::Present(history)
        }
        Some(_) => return Err(SEEN_NOT_A_LIST),
    };

    Ok(render(&decide(&offered, &current, &seen)))
}

/// The verdict as the wire sees it.
///
/// `actionable` is rendered from [`Verdict::is_actionable`] rather than
/// recomputed here: a boundary that decided for itself which verdicts are
/// live would be a second place for `Unsupported` to become a success.
fn render(verdict: &Verdict) -> Value {
    let mut body = json!({
        "verdict": word(verdict),
        "actionable": verdict.is_actionable(),
    });
    match verdict {
        Verdict::Stale(what) => {
            body["changed"] = json!(match what {
                What::PlanChanged => "plan",
                What::GenerationChanged => "generation",
                What::Both => "both",
            });
        }
        Verdict::Unknown(why) => {
            body["not_observed"] = json!(match why {
                Why::PlanNotObserved => "plan",
                Why::GenerationNotObserved => "generation",
                Why::HistoryNotObserved => "history",
                Why::PlanAbsent => "plan_absent",
                Why::GenerationAbsent => "generation_absent",
            });
        }
        Verdict::Duplicate(request) => {
            body["request"] = json!(request.as_str());
        }
        Verdict::Still | Verdict::Unsupported => {}
    }
    body
}

/// The operator-facing word for each verdict. A closed vocabulary, one word
/// each, and `unsupported` is not a flavour of any other.
fn word(verdict: &Verdict) -> &'static str {
    match verdict {
        Verdict::Still => "still",
        Verdict::Stale(_) => "stale",
        Verdict::Duplicate(_) => "duplicate",
        Verdict::Unsupported => "unsupported",
        Verdict::Unknown(_) => "unknown",
    }
}
