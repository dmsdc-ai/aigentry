//! U26 — the JSON boundary of [`crate::participant_selection`].
//!
//! Same convention as [`crate::candidate_verdict_op`]: one `dispatch(op,
//! payload)`, ops it does not own refused without running anything, its own
//! namespaced errors, nothing coerced.
//!
//! What is echoed: participant ids the caller itself supplied, the grounds it
//! supplied for them, and requirement words. `reasons` names **resources and
//! requirements only** — a participant id, a minimum — never a caller label,
//! which is the discipline `tests/isolation_op.rs` holds to.
//!
//! `call_list` is rendered in every state, as an array, so a caller never has
//! to tell an absent list from an empty one. It is non-empty in `started`
//! alone.

#![forbid(unsafe_code)]

use serde_json::{json, Map, Value};

use crate::attempt_store::{Binding, Journal, Stage};
use crate::participant_confirmation::{
    binding_digest, canonical_members, slot_for_topic, Confirmation, MemberFault, GATE,
};
use crate::participant_selection::{
    decide, provisional as names, Action, Available, Observed, Request, RowKey, Selection,
};

/// The single entry point.
///
/// **This op reads disk.** A confirmation is a durable journal row, so it
/// belongs in `ENGINE_ONLY_OPS` and never on the generic route
/// (`U26b-confirmation-record.md` line 93, `cli.mjs:50-55`).
///
/// With no journal root supplied nobody looked, which is its own refusal — not
/// `absent`, and never an admission.
///
/// # Errors
/// An unsupported op, a payload that is not an object, a malformed field, or
/// one of the kernel's refusals.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    dispatch_at(op, payload, None)
}

/// The entry point with the journal root named.
///
/// The root is the **engine's**, never the caller's: it arrives from the host
/// bootstrap, not from the payload. A request field stating a confirmation is
/// refused before any store read (spec case 8).
///
/// # Errors
/// As [`dispatch`].
pub fn dispatch_at(
    op: &str,
    payload: &Value,
    journal_root: Option<&std::path::Path>,
) -> Result<Value, &'static str> {
    if op != names::OP {
        return Err(names::UNSUPPORTED_OP);
    }
    let obj = payload.as_object().ok_or(names::PAYLOAD_MUST_BE_OBJECT)?;
    let mut request = read_request(obj)?;
    if request.action == Action::Start {
        request.confirmation = read_confirmation(&request, journal_root);
    }
    match decide(&request) {
        Ok(answer) => Ok(render(&answer)),
        Err(refusal) => Err(refusal.as_str()),
    }
}

/// Derive one of the facts from the journal, exactly as the spec's table says.
///
/// Every failure to read — no root, a journal that will not open, a gate the
/// store refuses, a damaged record — is [`Confirmation::NotObserved`]. It is
/// never flattened into `Absent`: an unreadable record must not read as an
/// empty one.
fn read_confirmation(request: &Request, journal_root: Option<&std::path::Path>) -> Confirmation {
    let Some(root) = journal_root else {
        return Confirmation::NotObserved;
    };
    let Ok(journal) = Journal::open(root) else {
        return Confirmation::NotObserved;
    };
    let Ok(canonical) = canonical_members(
        &request.selection.chosen,
        crate::participant_selection::provisional::MINIMUM_PARTICIPANTS,
    ) else {
        // No canonical form, so no row can be named. Not a journal fact: the
        // kernel refuses the selection itself on the same grounds.
        return Confirmation::MembersDiffer;
    };
    let slot = slot_for_topic(&request.topic);
    let stage = journal.status_slot(&request.task, &request.attempt, GATE, &slot);
    match stage {
        Ok(Stage::Absent) => Confirmation::Absent,
        // Started and settled, either way: this row is spent.
        Ok(Stage::Completed | Stage::Unresolved) => Confirmation::Consumed,
        Ok(Stage::Pending) => {
            let digest = binding_digest(&canonical);
            match journal.binding_slot(&request.task, &request.attempt, GATE, &slot, &digest) {
                Ok(Binding::Matches) => Confirmation::Observed {
                    task: request.task.clone(),
                    attempt: request.attempt.clone(),
                    topic: request.topic.clone(),
                },
                // `Unbound` never matches anything — the store's own rule.
                Ok(Binding::Differs | Binding::Unbound) => Confirmation::MembersDiffer,
                Err(_) => Confirmation::NotObserved,
            }
        }
        Err(_) => Confirmation::NotObserved,
    }
}

/// What a `confirm` instructs the engine to reserve, and what a `start`
/// instructs it to consume: `(slot, digest)` for gate [`GATE`].
///
/// # Errors
/// [`MemberFault`] when the members have no canonical form.
pub fn row_for(
    topic: &str,
    chosen: &[String],
) -> Result<(String, [u8; crate::attempt_store::BINDING_BYTES]), MemberFault> {
    let canonical = canonical_members(
        chosen,
        crate::participant_selection::provisional::MINIMUM_PARTICIPANTS,
    )?;
    Ok((slot_for_topic(topic), binding_digest(&canonical)))
}

// ------------------------------------------------------------------ reading

fn string_list(value: Option<&Value>) -> Result<Vec<String>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                item.as_str()
                    .map(str::to_string)
                    .ok_or(names::INVALID_REQUEST)
            })
            .collect(),
        Some(_) => Err(names::INVALID_REQUEST),
    }
}

/// `available` rows. A plain string is a participant **with no grounds**,
/// which the kernel drops rather than defaults; it is not an error here.
fn available_at(value: Option<&Value>) -> Result<Vec<Available>, &'static str> {
    let items = match value {
        None | Some(Value::Null) => return Ok(Vec::new()),
        Some(Value::Array(items)) => items,
        Some(_) => return Err(names::INVALID_REQUEST),
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        match item {
            Value::String(id) => out.push(Available {
                id: id.clone(),
                grounds: None,
            }),
            Value::Object(row) => {
                let id = row
                    .get("id")
                    .and_then(Value::as_str)
                    .ok_or(names::INVALID_REQUEST)?;
                let grounds = match row.get("grounds") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(text)) if !text.trim().is_empty() => Some(text.clone()),
                    // A blank grounds string is no grounds at all.
                    Some(Value::String(_)) => None,
                    Some(_) => return Err(names::INVALID_REQUEST),
                };
                out.push(Available {
                    id: id.to_string(),
                    grounds,
                });
            }
            _ => return Err(names::INVALID_REQUEST),
        }
    }
    Ok(out)
}

fn action_at(value: Option<&Value>) -> Result<Action, &'static str> {
    match value.and_then(Value::as_str) {
        Some("candidates") => Ok(Action::Candidates),
        Some("confirm") => Ok(Action::Confirm),
        Some("start") => Ok(Action::Start),
        Some("cancel") => Ok(Action::Cancel),
        _ => Err(names::INVALID_REQUEST),
    }
}

fn read_request(obj: &Map<String, Value>) -> Result<Request, &'static str> {
    let observed = match obj.get("observed") {
        None | Some(Value::Null) => Map::new(),
        Some(Value::Object(inner)) => inner.clone(),
        Some(_) => return Err(names::INVALID_REQUEST),
    };
    let selection = match obj.get("selection") {
        None | Some(Value::Null) => Map::new(),
        Some(Value::Object(inner)) => inner.clone(),
        Some(_) => return Err(names::INVALID_REQUEST),
    };
    // Amendment 13.5's rule, applied to the confirmation: a request does not
    // get to state what the journal holds. A caller presenting a token, a
    // confirmed list or a confirmation of any shape is refused **by name** —
    // not quietly ignored, so an old caller learns the ground has moved.
    for stated in ["confirmation_token", "confirmed", "confirmation"] {
        if selection.contains_key(stated) || obj.contains_key(stated) {
            return Err(names::CONFIRMATION_IN_REQUEST);
        }
    }
    if observed.contains_key("confirmation") || observed.contains_key("confirmed") {
        return Err(names::CONFIRMATION_IN_REQUEST);
    }
    let topic = string_at(obj.get("topic"))?;
    Ok(Request {
        action: action_at(obj.get("action"))?,
        task: string_at(obj.get("task"))?,
        attempt: string_at(obj.get("attempt"))?,
        observed: Observed {
            available: available_at(observed.get("available"))?,
            authenticated: string_list(observed.get("authenticated"))?,
            browser: string_list(observed.get("browser"))?,
            received: string_list(observed.get("received"))?,
        },
        selection: Selection {
            chosen: string_list(selection.get("chosen"))?,
        },
        topic,
        // Nobody has looked yet. `dispatch_at` replaces this with whatever the
        // journal says; the default is never an admission.
        confirmation: Confirmation::default(),
        lifetime_ms: match obj.get("lifetime_ms") {
            None | Some(Value::Null) => None,
            Some(value) => Some(value.as_u64().ok_or(names::INVALID_REQUEST)?),
        },
    })
}

/// A string field. Absent and `null` read as `""` — which the kernel treats as
/// *unstated*, not as a match.
fn string_at(value: Option<&Value>) -> Result<String, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(String::new()),
        Some(Value::String(text)) => Ok(text.clone()),
        Some(_) => Err(names::INVALID_REQUEST),
    }
}

// ----------------------------------------------------------------- rendering

/// The answer, under the unit's own provisional names. Every list is always
/// present, so "absent" and "empty" never have to be told apart. There is no
/// `approved`, `release` or `deploy` key in any state.
fn render(answer: &crate::participant_selection::Answer) -> Value {
    let mut out = Map::new();
    out.insert("section".to_string(), json!("U26"));
    out.insert("state".to_string(), json!(answer.state.as_str()));
    out.insert("candidates".to_string(), json!(answer.candidates));
    out.insert(
        "grounds".to_string(),
        Value::Array(
            answer
                .grounds
                .iter()
                .map(|row| json!({"participant": row.participant, "grounds": row.grounds}))
                .collect(),
        ),
    );
    out.insert("confirmed".to_string(), json!(answer.confirmed));
    out.insert("call_list".to_string(), json!(answer.call_list));
    out.insert("reasons".to_string(), json!(answer.reasons));
    out.insert("received".to_string(), json!(answer.received));
    // The row key, when there is one. It is an **instruction to the engine**,
    // not a credential: a caller holding it can start nothing, because only
    // the journal row admits a start. Members stay a list — never joined.
    if let Some(row) = &answer.row {
        out.insert("row".to_string(), row_json(row));
    }
    Value::Object(out)
}

fn row_json(row: &RowKey) -> Value {
    json!({
        "task": row.task,
        "attempt": row.attempt,
        "topic": row.topic,
        "members": row.members,
    })
}
