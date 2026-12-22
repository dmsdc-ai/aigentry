//! U29 — the JSON boundary of [`crate::usage_aggregate`].
//!
//! Same convention as the engine's other boundaries: one entry point, its own
//! namespaced refusals, nothing coerced, and no rejected caller value echoed
//! back. One rule of its own, from `I.md:105`: a record that carries a prompt,
//! a body, a secret or the original environment is **refused, not stripped** —
//! stripping it here would mean this process had held it.

#![forbid(unsafe_code)]

use serde_json::{json, Map, Value};

use crate::usage_aggregate::{
    aggregate, Answer, AttemptRow, Contract, EndEvent, Failure, Inclusion, Progress, Refusal,
    Request, SourceRow, Stated,
};

/// The op this module owns. **Provisional name**, in exactly one place.
pub const OP_NAME: &str = "usage-aggregate";

/// The single entry point.
///
/// # Errors
/// A payload that is not an object, an absent scope, or any refusal of the
/// kernel's closed vocabulary.
pub fn handle(payload: &Value) -> Result<Value, &'static str> {
    let request = read_request(payload)?;
    Ok(render(&aggregate(&request)))
}

// ------------------------------------------------------------------ reading

fn read_request(payload: &Value) -> Result<Request, &'static str> {
    let obj = payload
        .as_object()
        .ok_or(Refusal::RecordNotARecord.as_str())?;
    // The aggregation range is not optional: without it a partial aggregate
    // would read as the whole (`I.md:101`).
    let scope = match obj.get("scope") {
        Some(Value::String(text)) if !text.trim().is_empty() => text.clone(),
        _ => return Err(Refusal::ScopeAbsent.as_str()),
    };
    let mut request = Request {
        scope,
        ..Request::default()
    };
    for record in records(obj.get("records"))? {
        let row = record
            .as_object()
            .ok_or(Refusal::RecordNotARecord.as_str())?;
        refuse_contents(row)?;
        match row.get("kind").and_then(Value::as_str) {
            Some("usage") => request.usage.push(read_usage(row)?),
            Some("end_event") => request.end_events.push(read_end_event(row)?),
            Some("screen_progress") => request.screen_progress.push(read_progress(row)?),
            Some("observation_failure") => {
                request.observation_failures.push(read_failure(row)?);
            }
            // An unknown kind is not a record this unit can fold, and guessing
            // which kind was meant is how a billing figure acquires a token
            // count that was never charged.
            _ => return Err(Refusal::RecordNotARecord.as_str()),
        }
    }
    Ok(request)
}

fn records(value: Option<&Value>) -> Result<&[Value], &'static str> {
    match value {
        None | Some(Value::Null) => Ok(&[]),
        Some(Value::Array(rows)) => Ok(rows.as_slice()),
        Some(_) => Err(Refusal::RecordNotARecord.as_str()),
    }
}

/// Fields `I.md:105` says are not stored. A record carrying any of them is
/// refused whole: the alternative — dropping the field and folding the rest —
/// would mean this process read and held it first.
const FORBIDDEN_FIELDS: &[&str] = &[
    "prompt",
    "prompt_text",
    "body",
    "messages",
    "secret",
    "secrets",
    "api_key",
    "token",
    "environment",
    "env",
];

/// Checked on **every** record kind, before anything is read out of it.
fn refuse_contents(row: &Map<String, Value>) -> Result<(), &'static str> {
    for field in FORBIDDEN_FIELDS {
        if row.contains_key(*field) {
            // Named, never echoed: the refusal says which rule, not what was in
            // the field.
            return Err(Refusal::PromptBodyPresent.as_str());
        }
    }
    Ok(())
}

/// The identity every record must carry. An attempt id is required because
/// attempts must stay apart (`I.md:103`); folding a record whose attempt is
/// unknown into any attempt would be inventing the one fact that keeps them
/// separate.
fn identity(row: &Map<String, Value>) -> Result<(String, String), &'static str> {
    let task = row
        .get("task")
        .and_then(Value::as_str)
        .ok_or(Refusal::RecordNotARecord.as_str())?;
    let attempt = match row.get("attempt").and_then(Value::as_str) {
        Some(text) if !text.is_empty() => text,
        _ => return Err(Refusal::AttemptIdAbsent.as_str()),
    };
    Ok((task.to_string(), attempt.to_string()))
}

/// A count: a non-negative integer, or **absent**. Absent stays absent — it is
/// never read as `0` (`I.md:101`).
fn count(value: Option<&Value>) -> Result<Option<u64>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(n)) => n
            .as_u64()
            .map(Some)
            .ok_or(Refusal::RecordNotARecord.as_str()),
        Some(_) => Err(Refusal::RecordNotARecord.as_str()),
    }
}

fn read_usage(row: &Map<String, Value>) -> Result<crate::usage_aggregate::Usage, &'static str> {
    let (task, attempt) = identity(row)?;
    Ok(crate::usage_aggregate::Usage {
        task,
        attempt,
        usage_id: row
            .get("usage_id")
            .and_then(Value::as_str)
            .ok_or(Refusal::RecordNotARecord.as_str())?
            .to_string(),
        source: row
            .get("source")
            .and_then(Value::as_str)
            .ok_or(Refusal::RecordNotARecord.as_str())?
            .to_string(),
        model: row.get("model").and_then(Value::as_str).map(str::to_string),
        input: count(row.get("input"))?,
        cached: count(row.get("cached"))?,
        output: count(row.get("output"))?,
        reasoning: count(row.get("reasoning"))?,
        amount: count(row.get("amount"))?,
        inclusion: row
            .get("inclusion")
            .and_then(Value::as_str)
            .map(str::to_string),
        incomplete: matches!(row.get("incomplete"), Some(Value::Bool(true))),
    })
}

fn read_progress(row: &Map<String, Value>) -> Result<Progress, &'static str> {
    let (task, attempt) = identity(row)?;
    Ok(Progress {
        task,
        attempt,
        source: row
            .get("source")
            .and_then(Value::as_str)
            .ok_or(Refusal::RecordNotARecord.as_str())?
            .to_string(),
        tokens: count(row.get("tokens"))?,
    })
}

fn read_failure(row: &Map<String, Value>) -> Result<Failure, &'static str> {
    let (task, attempt) = identity(row)?;
    Ok(Failure {
        task,
        attempt,
        reason: row
            .get("reason")
            .and_then(Value::as_str)
            .ok_or(Refusal::RecordNotARecord.as_str())?
            .to_string(),
    })
}

fn contract(value: Option<&Value>) -> Result<Contract, &'static str> {
    match value.and_then(Value::as_str) {
        Some("absent") => Ok(Contract::Absent),
        Some("pending") => Ok(Contract::Pending),
        Some("completed") => Ok(Contract::Completed),
        Some("unresolved") => Ok(Contract::Unresolved),
        // The gate's vocabulary is fixed; a word outside it is not translated.
        _ => Err(Refusal::RecordNotARecord.as_str()),
    }
}

fn read_end_event(row: &Map<String, Value>) -> Result<EndEvent, &'static str> {
    let (task, attempt) = identity(row)?;
    Ok(EndEvent {
        task,
        attempt,
        end_event_id: row
            .get("end_event_id")
            .and_then(Value::as_str)
            .ok_or(Refusal::RecordNotARecord.as_str())?
            .to_string(),
        gate: row
            .get("gate")
            .and_then(Value::as_str)
            .ok_or(Refusal::RecordNotARecord.as_str())?
            .to_string(),
        contract: contract(row.get("stage"))?,
    })
}

// ----------------------------------------------------------------- rendering

fn attempt_json(row: &AttemptRow) -> Value {
    json!({
        "task": row.task,
        "attempt": row.attempt,
        "contract": row.contract.as_str(),
        "usage_records": row.usage_records,
        "end_events": row.end_events,
    })
}

/// A count is rendered only when something supplied it. `null` says "not
/// supplied"; `0` would say "charged nothing", which nobody observed.
fn count_json(value: Option<u64>) -> Value {
    match value {
        Some(n) => json!(n),
        None => Value::Null,
    }
}

fn source_json(row: &SourceRow) -> Value {
    json!({
        "source": row.source,
        "model": row.model.clone().map_or(Value::Null, Value::String),
        "input": count_json(row.input),
        "cached": count_json(row.cached),
        "output": count_json(row.output),
        "reasoning": count_json(row.reasoning),
        "amount_known": count_json(row.amount_known),
        "amount_unconfirmed": row.amount_unconfirmed,
        "inclusion": row.inclusion.clone().map_or(Value::Null, Value::String),
        // The word, beside the value: a reader must be able to tell "nobody
        // said" from "they disagree" without inferring it from a null.
        "inclusion_state": inclusion_word(row.inclusion_state),
        "model_state": model_word(row.model_state),
    })
}

fn inclusion_word(state: Inclusion) -> &'static str {
    match state {
        Inclusion::Stated => "stated",
        Inclusion::NotStated => "not_stated",
        Inclusion::Conflicting => "conflicting",
        Inclusion::PartlyStated => "partly_stated",
    }
}

fn model_word(state: Stated) -> &'static str {
    match state {
        Stated::Stated => "stated",
        Stated::NotStated => "not_stated",
        Stated::Differs => "differs",
    }
}

fn failure_json(row: &Failure) -> Value {
    json!({"task": row.task, "attempt": row.attempt, "reason": row.reason})
}

fn render(answer: &Answer) -> Value {
    json!({
        // Always stated back: a partial aggregate must never read as the whole
        // (`I.md:101`).
        "scope": answer.scope,
        "screen_progress": answer
            .screen_progress
            .iter()
            .map(|row| json!({"task": row.task, "attempt": row.attempt,
                              "source": row.source, "tokens": count_json(row.tokens)}))
            .collect::<Vec<_>>(),
        "excluded": answer.excluded.iter().map(failure_json).collect::<Vec<_>>(),
        "observation_failures": answer
            .observation_failures
            .iter()
            .map(failure_json)
            .collect::<Vec<_>>(),
        "not_summable": answer
            .not_summable
            .iter()
            .map(|row| json!({"source": row.source, "reason": row.reason}))
            .collect::<Vec<_>>(),
        "by_source": answer.by_source.iter().map(source_json).collect::<Vec<_>>(),
        "attempts": answer.attempts.iter().map(attempt_json).collect::<Vec<_>>(),
        "unconfirmed": answer.unconfirmed,
    })
}
