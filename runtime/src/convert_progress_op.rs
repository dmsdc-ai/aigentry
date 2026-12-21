//! U2 — the JSON boundary of [`crate::convert_progress`].
//!
//! Same convention as [`crate::consent_plan_op`]: one `dispatch(op, payload)`,
//! a refusal for ops it does not own, its own namespaced error vocabulary.
//!
//! **This op writes to disk.** It is therefore deliberately *not* on the
//! generic CLI route (`cli.mjs:54-56` keeps IO-performing verbs off
//! `ALLOWED_OPS`); the product reaches it through U3's dedicated adapter.
//!
//! What is echoed: step names, which come from
//! [`crate::downgrade_plan::Step::code`] and not from the payload, and the
//! three words of the binding, which the caller stated itself. No path, no
//! body and no payload of the conversion ever reaches a record.
//!
//! The op name is **provisional** and lives in
//! [`crate::convert_progress::provisional`] alone.

#![forbid(unsafe_code)]

use std::path::Path;

use serde_json::{json, Map, Value};

use crate::convert_progress::{apply, provisional, Action, Binding, Record, Refusal, Run};

/// The single entry point. Only the provisional op name is owned here.
///
/// # Errors
/// An unsupported op, a payload that is not an object, or any
/// [`Refusal`] rendered as its wire code.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    if op == provisional::OP {
        return convert_progress(payload);
    }
    Err("convert_progress/unsupported_op")
}

fn convert_progress(payload: &Value) -> Result<Value, &'static str> {
    let obj = payload
        .as_object()
        .ok_or("convert_progress/payload_must_be_object")?;
    let root = text(obj.get("journal_root"))?;
    let run = run(obj.get("run"))?;
    let binding = binding(obj.get("binding"))?;
    let action = action(obj.get("action"))?;
    let step = obj.get("step").and_then(Value::as_str);
    match apply(Path::new(&root), &run, &binding, action, step) {
        Ok(record) => Ok(render(&record)),
        Err(refusal) => Err(code(refusal)),
    }
}

/// Each refusal's one wire code. The vocabulary is closed: a caller can
/// enumerate it, and no new word appears without a change here.
fn code(refusal: Refusal) -> &'static str {
    match refusal {
        Refusal::JournalUnavailable => "convert_progress/journal_unavailable",
        Refusal::BindingMismatch => "convert_progress/binding_mismatch",
        Refusal::UnknownStep => "convert_progress/unknown_step",
        Refusal::StepNotBegun => "convert_progress/step_not_begun",
        Refusal::AlreadyConfirmed => "convert_progress/already_confirmed",
        Refusal::RootNotAbsolute => "convert_progress/root_not_absolute",
    }
}

// ------------------------------------------------------------------ reading

/// A non-empty string, or the one refusal a malformed request gets. Strict:
/// nothing is defaulted, because a defaulted key is a record about a run
/// nobody named.
fn text(value: Option<&Value>) -> Result<String, &'static str> {
    let text = value
        .and_then(Value::as_str)
        .ok_or("convert_progress/payload_must_be_object")?;
    if text.trim().is_empty() {
        return Err("convert_progress/payload_must_be_object");
    }
    Ok(text.to_string())
}

fn object(value: Option<&Value>) -> Result<&Map<String, Value>, &'static str> {
    value
        .and_then(Value::as_object)
        .ok_or("convert_progress/payload_must_be_object")
}

fn run(value: Option<&Value>) -> Result<Run, &'static str> {
    let obj = object(value)?;
    Ok(Run {
        task: text(obj.get("task"))?,
        attempt: text(obj.get("attempt"))?,
    })
}

/// All three fields, always. A binding missing one of them would be satisfied
/// by a retry over a different input, which is the whole thing REC02 forbids.
fn binding(value: Option<&Value>) -> Result<Binding, &'static str> {
    let obj = object(value)?;
    Ok(Binding {
        reference_point: text(obj.get("reference_point"))?,
        preserved_digest: text(obj.get("preserved_digest"))?,
        source_digest: text(obj.get("source_digest"))?,
    })
}

fn action(value: Option<&Value>) -> Result<Action, &'static str> {
    match value.and_then(Value::as_str) {
        Some("begin") => Ok(Action::Begin),
        Some("claim") => Ok(Action::Claim),
        Some("confirm") => Ok(Action::Confirm),
        Some("unresolved") => Ok(Action::Unresolved),
        Some("read") => Ok(Action::Read),
        _ => Err("convert_progress/payload_must_be_object"),
    }
}

// ---------------------------------------------------------------- rendering

/// The kernel's answer, field for field. No translation and no decision of its
/// own: `candidate_exposed` is the kernel's constant, not a judgement here.
fn render(record: &Record) -> Value {
    let mut steps = Map::new();
    for (code, state) in &record.steps {
        steps.insert((*code).to_string(), json!(state.word()));
    }
    json!({
        "run_state": record.run_state,
        "steps": Value::Object(steps),
        "confirmed": record.confirmed,
        "reusable": record.reusable,
        "discarded": record.discarded,
        "candidate_exposed": record.candidate_exposed(),
    })
}
