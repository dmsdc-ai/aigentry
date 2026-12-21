//! F03 — the JSON boundary of [`crate::consent_plan`].
//!
//! Same convention as [`crate::precheck`]: one `dispatch(op, payload)`, a
//! refusal for ops it does not own, its own namespaced error vocabulary.
//!
//! Strict reading. `shown` and `answered` are three-valued and a missing one
//! is the kernel's own *not-observed*, never "not shown" and never "nobody
//! asked" — those are observations somebody made. A reply that is not one of
//! the stated words, a requirement without a name or a version, a step without
//! a name: each is a named refusal, and nothing is judged from the payload.
//!
//! What is echoed: step names and requirement names and versions, which the
//! caller itself stated and which a consent answer has to name to be usable.
//! Nothing a user typed ever reaches this module — the kernel has no field for
//! it.

#![forbid(unsafe_code)]

use serde_json::{json, Map, Value};

use crate::consent_plan::{
    plan, Answer, Answered, AskReason, Reply, Requirement, Shown, StepFacts, Unobserved, Verdict,
};

/// The single entry point. Only `"consent-plan"` is owned here.
///
/// # Errors
/// An unsupported op, a payload that is not an object, or a malformed fact.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    match op {
        "consent-plan" => consent_plan(payload),
        _ => Err("consent-plan/unsupported-op"),
    }
}

fn consent_plan(payload: &Value) -> Result<Value, &'static str> {
    let obj = payload
        .as_object()
        .ok_or("consent-plan/payload-must-be-object")?;
    let steps = read_steps(obj)?;
    Ok(render(&steps))
}

// ------------------------------------------------------------------ reading

fn text(value: Option<&Value>, error: &'static str) -> Result<String, &'static str> {
    let text = value.and_then(Value::as_str).ok_or(error)?;
    if text.trim().is_empty() {
        return Err(error);
    }
    Ok(text.to_string())
}

/// A requirement is a name **and** a version. Neither may be absent: a
/// versionless requirement would be approved by an answer about any version.
fn requirement(value: Option<&Value>) -> Result<Requirement, &'static str> {
    let obj = value
        .and_then(Value::as_object)
        .ok_or("consent-plan/invalid-requirement")?;
    Ok(Requirement::new(
        text(obj.get("name"), "consent-plan/invalid-requirement")?,
        text(obj.get("version"), "consent-plan/invalid-requirement")?,
    ))
}

fn shown(value: Option<&Value>) -> Result<Shown, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Shown::NotObserved),
        Some(Value::String(word)) => match word.as_str() {
            "not_observed" => Ok(Shown::NotObserved),
            "not_shown" => Ok(Shown::NotShown),
            "shown" => Ok(Shown::Shown),
            _ => Err("consent-plan/invalid-shown"),
        },
        Some(_) => Err("consent-plan/invalid-shown"),
    }
}

fn reply(value: Option<&Value>) -> Result<Reply, &'static str> {
    match value.and_then(Value::as_str) {
        Some("approved") => Ok(Reply::Approved),
        Some("refused") => Ok(Reply::Refused),
        Some("cancelled") => Ok(Reply::Cancelled),
        _ => Err("consent-plan/invalid-reply"),
    }
}

/// Whether an answer exists at all. `{"state": "answered", …}` must carry both
/// the reply and the requirement it was given for — an answer about nothing in
/// particular is not an answer about this requirement.
fn answered(value: Option<&Value>) -> Result<Answered, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Answered::NotObserved),
        Some(Value::String(word)) => match word.as_str() {
            "not_observed" => Ok(Answered::NotObserved),
            "nobody_asked" => Ok(Answered::NobodyAsked),
            _ => Err("consent-plan/invalid-answered"),
        },
        Some(Value::Object(obj)) => Ok(Answered::Answered(Answer {
            reply: reply(obj.get("reply"))?,
            about: requirement(obj.get("about"))?,
        })),
        Some(_) => Err("consent-plan/invalid-answered"),
    }
}

fn read_steps(obj: &Map<String, Value>) -> Result<Vec<StepFacts>, &'static str> {
    match obj.get("steps") {
        // f3op3 (Wave23Review): no steps stated is **no question**, and this op
        // does not answer one. The comment this replaces said "an empty plan,
        // not a permitted one" and was wrong about the answer that came out:
        // `all_may_proceed` was `true`, which is the most permissive sentence
        // here. Refused by name instead, so a caller that sent an empty list by
        // accident hears about it rather than being told to go ahead.
        None | Some(Value::Null) => Err("consent-plan/empty-plan"),
        Some(Value::Array(rows)) if rows.is_empty() => Err("consent-plan/empty-plan"),
        Some(Value::Array(rows)) => {
            let mut out = Vec::with_capacity(rows.len());
            for row in rows {
                let row = row.as_object().ok_or("consent-plan/invalid-step-row")?;
                out.push(StepFacts {
                    step: text(row.get("step"), "consent-plan/invalid-step")?,
                    requires: requirement(row.get("requires"))?,
                    shown: shown(row.get("shown"))?,
                    answered: answered(row.get("answered"))?,
                });
            }
            Ok(out)
        }
        Some(_) => Err("consent-plan/invalid-steps"),
    }
}

// ----------------------------------------------------------------- rendering

fn ask_reason_name(reason: AskReason) -> &'static str {
    match reason {
        AskReason::NobodyAsked => "nobody_asked",
        AskReason::NotShown => "not_shown",
        AskReason::AnotherRequirement => "another_requirement",
        AskReason::AnotherVersion => "another_version",
        AskReason::Cancelled => "cancelled",
    }
}

fn unobserved_name(unobserved: Unobserved) -> &'static str {
    match unobserved {
        Unobserved::Presentation => "presentation",
        Unobserved::Answer => "answer",
    }
}

/// One verdict, under the kernel's own names. `may_proceed` is a value of the
/// verdict, never the absence of a reason.
fn verdict_json(verdict: Verdict) -> Value {
    match verdict {
        Verdict::MayProceed => json!({"verdict": "may_proceed", "may_proceed": true}),
        Verdict::MustAsk(reason) => json!({
            "verdict": "must_ask",
            "may_proceed": false,
            "ask_reason": ask_reason_name(reason),
        }),
        Verdict::Refused => json!({"verdict": "refused", "may_proceed": false}),
        Verdict::Undetermined(unobserved) => json!({
            "verdict": "undetermined",
            "may_proceed": false,
            "unobserved": unobserved_name(unobserved),
        }),
    }
}

fn render(steps: &[StepFacts]) -> Value {
    let answer = plan(steps);
    let requirements: Vec<Value> = answer
        .requirements()
        .into_iter()
        .map(|(requirement, verdict)| {
            let mut row = Map::new();
            row.insert("name".to_string(), json!(requirement.name));
            row.insert("version".to_string(), json!(requirement.version));
            if let Value::Object(fields) = verdict_json(verdict) {
                row.extend(fields);
            }
            Value::Object(row)
        })
        .collect();
    // Every step the caller stated, with the verdict for it. A step nobody
    // stated is simply absent, which is not permission.
    let mut by_step: Vec<Value> = Vec::new();
    let mut seen: Vec<&str> = Vec::new();
    for facts in steps {
        if seen.contains(&facts.step.as_str()) {
            continue;
        }
        seen.push(facts.step.as_str());
        let Some(verdict) = answer.step(&facts.step) else {
            continue;
        };
        let mut row = Map::new();
        row.insert("step".to_string(), json!(facts.step));
        if let Value::Object(fields) = verdict_json(verdict) {
            row.extend(fields);
        }
        by_step.push(Value::Object(row));
    }
    json!({
        "section": "F03",
        "requirements": requirements,
        "steps": by_step,
        "blocked_steps": answer.blocked_steps(),
        "all_may_proceed": answer.all_may_proceed(),
    })
}
