//! The JSON boundary of [`crate::resume_plan`].
//!
//! Same convention as the other boundary modules: one `dispatch(op,
//! payload)`, ops it does not own refused without running anything, its own
//! namespaced static errors, and nothing coerced — `null` is *absent*, a
//! missing key is *nobody looked*, `0` is not `false` and a word is not a
//! number.
//!
//! **The three states are never merged.** Where the kernel's type is
//! `Observed<T>`, a key that is not in the payload is `NotObserved` and a key
//! whose value is `null` is `Absent`. A record that was never read is not a
//! record that says nothing happened, so an unread fact can only block or
//! answer unknown — it can never permit a resume.
//!
//! **Nothing of the payload appears in an error.** Not a field name, not a
//! value, not a length: the error says which rule was broken and no more.

#![forbid(unsafe_code)]

use serde_json::{json, Map, Value};

use crate::resume_plan::{decide, Decision, Facts, Observed, ProgressRecord, Step};

/// The one op this module owns.
pub const OP_NAME: &str = "resume-plan";

/// The facts the kernel names, and no others. A key outside this set is a
/// request about something this boundary does not know, which is refused
/// rather than ignored: silently dropping it would answer a question nobody
/// asked.
const FACT_KEYS: &[&str] = &[
    "ownership",
    "record",
    "source_binding_now",
    "publication_identity_now",
    "published_target",
    "cancelled",
];

/// The fields of the progress record, exactly as the kernel holds them.
const RECORD_KEYS: &[&str] = &[
    "format",
    "job",
    "source_binding",
    "target_format",
    "temporary_identity",
    "publication_identity",
    "last_durable_step",
];

/// The single entry point. Only [`OP_NAME`] is owned here.
///
/// # Errors
/// An unsupported op, a payload that is not an object, a payload carrying a
/// key this boundary does not know, or a fact that is not of the shape the
/// kernel's type requires.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    if op == OP_NAME {
        plan(payload)
    } else {
        Err("resume_plan/unsupported_op")
    }
}

fn plan(payload: &Value) -> Result<Value, &'static str> {
    let root = payload
        .as_object()
        .ok_or("resume_plan/payload_must_be_object")?;
    exact_keys(root, &["facts"])?;
    let stated = match root.get("facts") {
        Some(Value::Object(map)) => map.clone(),
        None | Some(Value::Null) => Map::new(),
        Some(_) => return Err("resume_plan/facts_must_be_object"),
    };
    exact_keys(&stated, FACT_KEYS)?;

    let facts = read_facts(&stated)?;
    Ok(render(&decide(&facts)))
}

/// Every key must be one the kernel names. An unknown key is refused.
fn exact_keys(object: &Map<String, Value>, allowed: &[&str]) -> Result<(), &'static str> {
    if object.keys().all(|key| allowed.contains(&key.as_str())) {
        Ok(())
    } else {
        Err("resume_plan/unknown_key")
    }
}

// ------------------------------------------------------------------ reading

/// The three states, read and never merged.
fn observed<T>(
    object: &Map<String, Value>,
    key: &str,
    read: impl Fn(&Value) -> Result<T, &'static str>,
) -> Result<Observed<T>, &'static str> {
    match object.get(key) {
        None => Ok(Observed::NotObserved),
        Some(Value::Null) => Ok(Observed::Absent),
        Some(value) => Ok(Observed::Present(read(value)?)),
    }
}

fn flag(value: &Value) -> Result<bool, &'static str> {
    value.as_bool().ok_or("resume_plan/not_a_boolean")
}

fn word(value: &Value) -> Result<String, &'static str> {
    value
        .as_str()
        .map(str::to_string)
        .ok_or("resume_plan/not_a_string")
}

/// A step is one of the kernel's own words, in the kernel's own order. A
/// number is not a step, and neither is a word the kernel does not use.
fn step(value: &Value) -> Result<Step, &'static str> {
    let stated = value.as_str().ok_or("resume_plan/not_a_step")?;
    [
        Step::NotStarted,
        Step::InputsValidated,
        Step::TemporaryVerified,
        Step::Published,
        Step::PublicationConfirmed,
    ]
    .into_iter()
    .find(|step| step.label() == stated)
    .ok_or("resume_plan/not_a_step")
}

fn progress_record(value: &Value) -> Result<ProgressRecord, &'static str> {
    let object = value
        .as_object()
        .ok_or("resume_plan/record_must_be_object")?;
    exact_keys(object, RECORD_KEYS)?;
    let text = |key: &str| -> Result<String, &'static str> {
        object
            .get(key)
            .ok_or("resume_plan/record_incomplete")
            .and_then(word)
    };
    let format = object
        .get("format")
        .and_then(Value::as_u64)
        .ok_or("resume_plan/record_incomplete")?;
    Ok(ProgressRecord {
        format: u32::try_from(format).map_err(|_| "resume_plan/record_incomplete")?,
        job: text("job")?,
        source_binding: text("source_binding")?,
        target_format: text("target_format")?,
        temporary_identity: text("temporary_identity")?,
        publication_identity: text("publication_identity")?,
        last_durable_step: object
            .get("last_durable_step")
            .ok_or("resume_plan/record_incomplete")
            .and_then(step)?,
    })
}

fn read_facts(stated: &Map<String, Value>) -> Result<Facts, &'static str> {
    Ok(Facts {
        ownership: observed(stated, "ownership", flag)?,
        record: observed(stated, "record", progress_record)?,
        source_binding_now: observed(stated, "source_binding_now", word)?,
        publication_identity_now: observed(stated, "publication_identity_now", word)?,
        published_target: observed(stated, "published_target", flag)?,
        cancelled: observed(stated, "cancelled", flag)?,
    })
}

// ------------------------------------------------------------------ writing

/// The six decisions, named in one place. The kernel labels its steps and its
/// blocked reasons itself; these words are the boundary's own and are
/// provisional until the boundary is reviewed.
fn decision_word(decision: &Decision) -> &'static str {
    match decision {
        Decision::NotStarted { .. } => "not-started",
        Decision::Preparing { .. } => "preparing",
        Decision::PublicationConfirmationNeeded => "publication-confirmation-needed",
        Decision::Complete => "complete",
        Decision::Cancelled { .. } => "cancelled",
        Decision::Blocked { .. } => "blocked",
    }
}

fn render(decision: &Decision) -> Value {
    let resumable_at = match decision {
        Decision::NotStarted { resumable } | Decision::Preparing { resumable } => {
            json!(resumable.label())
        }
        _ => Value::Null,
    };
    let blocked = match decision {
        Decision::Blocked { reason } => json!([reason.label()]),
        _ => json!([]),
    };
    let mut answer = json!({
        "decision": decision_word(decision),
        "resumable_at": resumable_at,
        "blocked": blocked,
    });
    // A cancellation carries one more decided fact: whether anything was
    // published. Dropping it would discard an answer the kernel gives, and
    // inventing a second decision word for it would put a word on the wire
    // the kernel does not have.
    if let Decision::Cancelled { published } = decision {
        answer["published"] = json!(published);
    }
    answer
}
