//! The JSON boundary of [`crate::handoff`].
//!
//! The kernel decides; this module reads a payload and renders the answer, in
//! the convention the other op modules use: one `dispatch(op, payload)`, ops
//! it does not own refused without running anything, and an error vocabulary
//! namespaced with the op name.
//!
//! Three things it refuses to do, each because the alternative reads as fine:
//!
//! * **A status name it does not know is refused, not mapped.** Two names
//!   callers were measured sending — `in_progress` and `cancelled` — are not
//!   states this record holds, and reading them as the nearest real one would
//!   silently turn a cancellation into an execution.
//! * **A stated fact is not an observed one.** A payload asserting that the
//!   record is persisted does not make it so; persistence comes from an
//!   observation field and is otherwise `not_observed`.
//! * **A result that is merely missing is not a new record.** A caller
//!   reporting a lost POST is refused here, because re-creating the record
//!   before the list and the evidence have been read is how one handoff
//!   becomes two.

#![forbid(unsafe_code)]

use serde_json::{json, Map, Value};

use crate::handoff::{
    decide, required_proof_is_claim, AgentSessionId, Decision, Persistence, Proof, Status,
    Transition, Why,
};

pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    match op {
        "handoff" => handoff(payload),
        _ => Err("handoff/unsupported-op"),
    }
}

fn handoff(payload: &Value) -> Result<Value, &'static str> {
    let obj = payload
        .as_object()
        .ok_or("handoff/payload-must-be-object")?;
    // A lost result is reported, never replayed into a new record.
    if obj
        .get("recreate_missing_result")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return Err("handoff/missing-result-is-not-a-new-record");
    }
    let from = read_status(obj, "from")?;
    let to = read_status(obj, "to")?;
    let proof = read_proof(obj)?;
    let persistence = read_persistence(obj)?;
    let transition = Transition { from, to, proof };
    let decision = decide(&transition, persistence);
    Ok(render(&transition, decision, persistence))
}

/// A status name, or a refusal. `in_progress` and `cancelled` land here like
/// any other word the record cannot hold: unknown, and not mapped.
fn read_status(obj: &Map<String, Value>, field: &str) -> Result<Status, &'static str> {
    let word = obj
        .get(field)
        .and_then(Value::as_str)
        .ok_or("handoff/status-must-be-a-word")?;
    Status::parse(word).ok_or_else(|| Why::UnknownStatusName.word())
}

/// The proof, by kind. A claim must name its session; a status change must
/// not carry one, so the two cannot be swapped by filling in a field.
fn read_proof(obj: &Map<String, Value>) -> Result<Proof, &'static str> {
    let proof = obj
        .get("proof")
        .and_then(Value::as_object)
        .ok_or("handoff/proof-must-be-an-object")?;
    let kind = proof
        .get("kind")
        .and_then(Value::as_str)
        .ok_or("handoff/proof-kind-must-be-a-word")?;
    match kind {
        "claim" => {
            let raw = proof
                .get("agent_session_id")
                .and_then(Value::as_str)
                .ok_or("handoff/claim-must-name-a-session")?;
            let id = AgentSessionId::new(raw).ok_or("handoff/claim-must-name-a-session")?;
            Ok(Proof::Claim(id))
        }
        "status_change" => {
            if proof.contains_key("agent_session_id") {
                // A status change that carries an identity is a claim wearing
                // the other name; refused rather than quietly accepted.
                return Err(Why::WrongProofKind.word());
            }
            Ok(Proof::StatusChange)
        }
        _ => Err("handoff/unknown-proof-kind"),
    }
}

/// Persistence comes from an observation, never from an assertion. A payload
/// claiming `"persisted": true` is refused outright, so the difference
/// between "someone said so" and "someone looked" cannot be lost.
fn read_persistence(obj: &Map<String, Value>) -> Result<Persistence, &'static str> {
    if obj.contains_key("persisted") {
        return Err("handoff/persistence-is-observed-not-asserted");
    }
    match obj.get("observed_persistence") {
        None | Some(Value::Null) => Ok(Persistence::NotObserved),
        Some(Value::String(word)) => match word.as_str() {
            "durable" => Ok(Persistence::Durable),
            "in_memory" => Ok(Persistence::InMemory),
            "not_observed" => Ok(Persistence::NotObserved),
            _ => Err("handoff/observed-persistence-must-be-a-known-word"),
        },
        Some(_) => Err("handoff/observed-persistence-must-be-a-known-word"),
    }
}

/// Render the decision. Nothing here names a command, a path or an argument:
/// the answer is about recorded state and carries no authority to act.
fn render(transition: &Transition, decision: Decision, persistence: Persistence) -> Value {
    let mut out = Map::new();
    out.insert(
        "decision".into(),
        json!(if decision.is_allowed() {
            "allowed"
        } else {
            "refused"
        }),
    );
    if let Decision::Refused(why) = decision {
        out.insert("why".into(), json!(why.word()));
    }
    out.insert("from".into(), json!(transition.from.as_str()));
    out.insert("to".into(), json!(transition.to.as_str()));
    out.insert(
        "proof_kind".into(),
        json!(match transition.proof {
            Proof::Claim(_) => "claim",
            Proof::StatusChange => "status_change",
        }),
    );
    out.insert(
        "required_proof_kind".into(),
        json!(if required_proof_is_claim(transition.from, transition.to) {
            "claim"
        } else {
            "status_change"
        }),
    );
    // Said on every answer, allowed ones included: an accepted transition is
    // not evidence that the record survives a restart.
    out.insert("persistence".into(), json!(persistence.word()));
    out.insert(
        "persistence_note".into(),
        json!("an accepted transition is not an observation of durability"),
    );
    Value::Object(out)
}
