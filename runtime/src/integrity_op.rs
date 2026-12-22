//! U14 — the JSON boundary of [`crate::integrity`] (G09).
//!
//! Same convention as [`crate::candidate_verdict_op`]: one
//! `dispatch(op, payload)`, ops it does not own refused without running
//! anything, its own namespaced errors.
//!
//! A verdict is computed from facts and digests the caller supplies. This
//! module opens no file, and the answer carries no approval: a stored result
//! is never a stand-in for write authorisation after a restart (`G.md:201`).

#![forbid(unsafe_code)]

use serde_json::{json, Map, Value};

use crate::integrity::{verdict, Observation, State, Step, Verdict, Versions};
use crate::integrity_scope;

/// The op name. **Provisional** (the public name is the user's decision) and
/// stated here only.
pub const OP_NAME: &str = "integrity-check";

/// The product subverb this op is reached by. **Provisional**, stated here
/// only, and not on the generic CLI route until the engine reviewer accepts
/// this module.
pub const VERB: &str = "backup verify";

/// The serialised answer's fields, in order — **the one place** the verdict's
/// wire shape is stated, because U15 (replay) is built on this shape.
pub const ANSWER_FIELDS: [&str; 11] = [
    "section",
    "verdict",
    QUALIFIER_FIELD,
    QUALIFIER_KIND_FIELD,
    "order_not_observed",
    DECLARED_FIELD,
    "scope_checked",
    "not_applicable",
    "not_checked",
    "versions",
    "failures",
];

/// The answer field naming the steps the **caller** declared inapplicable.
/// **Provisional**, stated here only. It is the caller's claim, not an
/// observation of this kernel: the per-target-kind applicability table that
/// would let the kernel check it is a spec question (gap architect), and until
/// that exists a `verified` resting on one pass must at least be readable as
/// such.
pub const DECLARED_FIELD: &str = "not_applicable_declared_by_caller";

/// The name reported in `not_checked` when the caller never stated whether the
/// check was cancelled. **Provisional**, stated here only: an unobserved
/// cancellation is not "not cancelled" (review U14-3).
pub const CANCELLED_NOT_OBSERVED: &str = "cancelled_not_observed";

/// The answer field carrying a qualifier on the verdict word, and its one
/// value. **Provisional**, stated here only: a `verified` that rests on a
/// narrowed scope never renders as the bare word (review U14-4).
pub const QUALIFIER_FIELD: &str = "qualifier";
/// Some applicable steps were declared inapplicable by the caller, so the
/// scope this `verified` speaks about is narrower than the whole target.
pub const SCOPE_NARROWED: &str = "scope_narrowed";
/// The target kind a narrowed scope was narrowed *for*: a qualifier without
/// the kind it speaks about cannot be checked against the table. **Provisional**,
/// stated here only.
pub const QUALIFIER_KIND_FIELD: &str = "qualifier_kind";

/// The four version field names, apart on the wire as `G.md:195` requires.
pub const VERSION_FIELDS: [&str; 4] = [
    "store_schema",
    "checkpoint_schema",
    "manifest",
    "journal_layout",
];

/// The single entry point. Only [`OP_NAME`] is owned here.
///
/// # Errors
/// An unsupported op, a payload that is not an object, an unknown target kind,
/// steps out of the contract order, or an absent schema version.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    if op == OP_NAME {
        integrity_check(payload)
    } else {
        Err("integrity/unsupported_op")
    }
}

fn integrity_check(payload: &Value) -> Result<Value, &'static str> {
    let obj = payload
        .as_object()
        .ok_or("integrity/payload_must_be_object")?;
    Ok(render(&verdict(&read_observation(obj)?)?))
}

// ------------------------------------------------------------------ reading

fn read_observation(obj: &Map<String, Value>) -> Result<Observation, &'static str> {
    let kind_word = obj
        .get("target_kind")
        .and_then(Value::as_str)
        .ok_or("integrity/unknown_target_kind")?;
    let scope = integrity_scope::row_for(kind_word).ok_or("integrity/unknown_target_kind")?;

    let observed = match obj.get("observed") {
        Some(Value::Object(map)) => map,
        _ => return Err("integrity/payload_must_be_object"),
    };

    // Absent or null is the caller's silence, kept as silence: the kernel
    // answers `partial` for it and names it in `not_checked` (review U14-3).
    let cancelled = match obj.get("cancelled") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(flag)) => Some(*flag),
        Some(_) => return Err("integrity/payload_must_be_object"),
    };

    Ok(Observation {
        scope,
        steps: read_steps(observed.get("steps"))?,
        order_observed: matches!(observed.get("steps"), Some(Value::Array(_))),
        versions: read_versions(observed.get("versions"))?,
        cancelled,
    })
}

/// The four versions, each read by its own name. Any one absent is
/// `/version_absent`: a verdict that cannot say which schema it observed is
/// not a verdict about a known target.
fn read_versions(value: Option<&Value>) -> Result<Versions, &'static str> {
    let map = match value {
        Some(Value::Object(map)) => map,
        _ => return Err("integrity/version_absent"),
    };
    let mut found = Vec::with_capacity(VERSION_FIELDS.len());
    for field in VERSION_FIELDS {
        let stated = map
            .get(field)
            .and_then(Value::as_str)
            .ok_or("integrity/version_absent")?;
        if stated.trim().is_empty() {
            return Err("integrity/version_absent");
        }
        found.push(stated.to_string());
    }
    Ok(Versions {
        store_schema: found[0].clone(),
        checkpoint_schema: found[1].clone(),
        manifest: found[2].clone(),
        journal_layout: found[3].clone(),
    })
}

/// `steps` in either of the two stated forms.
///
/// - an **array** of `{ step, state }` is the order the caller performed them,
///   and it is the only form that carries an order: a `serde_json` object is a
///   sorted `BTreeMap`, so key order never reaches this function.
/// - an **object** `{ <step>: <state> }` is the spec's literal shape. It is
///   unordered material, so the order check does not run on it — claiming to
///   have checked an order that cannot be seen would be exactly the pretence
///   `G.md:199` forbids.
fn read_steps(value: Option<&Value>) -> Result<Vec<(Step, State)>, &'static str> {
    match value {
        Some(Value::Array(items)) => {
            let mut steps = Vec::with_capacity(items.len());
            for item in items {
                let row = item.as_object().ok_or("integrity/payload_must_be_object")?;
                let step = row
                    .get("step")
                    .and_then(Value::as_str)
                    .and_then(Step::parse)
                    .ok_or("integrity/unknown_step")?;
                steps.push((step, read_state(row.get("state"))?));
            }
            // The declared sequence must rise through the contract order: a
            // step performed before one it depends on is refused, and a
            // repeated step is not an order either.
            let out_of_order = steps
                .windows(2)
                .any(|pair| pair[0].0.rank() >= pair[1].0.rank());
            if out_of_order {
                return Err("integrity/step_out_of_order");
            }
            Ok(steps)
        }
        Some(Value::Object(map)) => {
            let mut steps = Vec::with_capacity(map.len());
            for (word, state) in map {
                let step = Step::parse(word).ok_or("integrity/unknown_step")?;
                steps.push((step, read_state(Some(state))?));
            }
            steps.sort_by_key(|(step, _)| step.rank());
            Ok(steps)
        }
        _ => Err("integrity/payload_must_be_object"),
    }
}

/// A stated state, by name. Absent is `not_checked` — a step nobody reported
/// is not a step that reported a pass.
fn read_state(value: Option<&Value>) -> Result<State, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(State::NotChecked),
        Some(Value::String(word)) => State::parse(word).ok_or("integrity/unknown_state"),
        Some(_) => Err("integrity/unknown_state"),
    }
}

// ----------------------------------------------------------------- rendering

fn names(steps: &[Step]) -> Value {
    Value::Array(steps.iter().map(|step| json!(step.name())).collect())
}

fn versions_json(versions: &Versions) -> Value {
    json!({
        "store_schema": versions.store_schema,
        "checkpoint_schema": versions.checkpoint_schema,
        "manifest": versions.manifest,
        "journal_layout": versions.journal_layout,
    })
}

/// The answer, under the kernel's own names. There is no `approved`, no
/// `may_write` and no `complete` field here, because there is no such verdict
/// (`G.md:201`). A failed step is named; no empty record and no truncated
/// material is ever put in its place (`12-recovery.md:23`).
fn render(verdict: &Verdict) -> Value {
    let mut out = Map::new();
    out.insert("section".to_string(), json!("G09"));
    out.insert("verdict".to_string(), json!(verdict.word.name()));
    out.insert("scope_checked".to_string(), names(&verdict.scope_checked));
    out.insert("not_applicable".to_string(), names(&verdict.not_applicable));
    // The same steps, stated as the caller's own claim. The kernel checked
    // *that* they were declared, never *that* they do not apply: it has no
    // per-target-kind table and does not invent one.
    out.insert(DECLARED_FIELD.to_string(), names(&verdict.not_applicable));
    // An unobserved cancellation is one of the things this verdict did not
    // check, and it is named in the same list as the steps.
    let mut unchecked = verdict
        .not_checked
        .iter()
        .map(|step| json!(step.name()))
        .collect::<Vec<Value>>();
    if verdict.cancelled.is_none() {
        unchecked.push(json!(CANCELLED_NOT_OBSERVED));
    }
    out.insert("not_checked".to_string(), Value::Array(unchecked));
    // A narrowed `verified` is never published as the bare word.
    out.insert(
        QUALIFIER_FIELD.to_string(),
        if verdict.scope_narrowed {
            json!(SCOPE_NARROWED)
        } else {
            Value::Null
        },
    );
    out.insert(
        QUALIFIER_KIND_FIELD.to_string(),
        verdict.scope_kind.map_or(Value::Null, |kind| json!(kind)),
    );
    out.insert("versions".to_string(), versions_json(&verdict.versions));
    // Review U14-2: the object form of `steps` carries no order, so the
    // answer says so instead of letting `/step_out_of_order` be evaded by
    // choosing that form. An unchecked order is reported, never implied.
    out.insert(
        "order_not_observed".to_string(),
        json!(!verdict.order_observed),
    );
    out.insert("failures".to_string(), names(&verdict.failures));
    Value::Object(out)
}
