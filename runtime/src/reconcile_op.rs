//! C09 — the JSON boundary of [`crate::reconcile`].
//!
//! The kernel judges; this module only reads a payload and renders the answer,
//! in the convention [`crate::precheck`] and [`crate::gates`] use: one
//! `dispatch(op, payload)`, ops it does not own refused without running
//! anything, and an error vocabulary of its own namespaced with the op name.
//!
//! What this boundary is for is E2E05: *when it cannot be decided, zero
//! additional executions*. So:
//!
//! * **No evidence is an answer, not an invitation.** An absent or empty
//!   `evidence` list is the kernel's `evidence_insufficient / no_evidence`,
//!   with `extra_workers: 0` and `may_create_next_attempt: false`. There is no
//!   shape of missing fact that produces a resume here.
//! * **A missing sub-fact is never the reassuring one.** `prior_writer_stopped`
//!   without `output_preserved`, `verified_result` without `durable`,
//!   `live_worker` without `progress_only`: each is a named refusal, because
//!   each has one value that reads as "go ahead" and defaulting to it is how
//!   committed data gets overwritten.
//! * **A malformed fact is a named refusal**, and an unknown evidence kind is
//!   refused rather than ignored — an ignored ground is a ground nobody
//!   weighed.
//! * **No caller string is echoed.** A result reference and a checkpoint
//!   identity come back as opaque tags (the sha-256 of a canonical rendering),
//!   so a caller can match its own values without one crossing the wire.

#![forbid(unsafe_code)]

use serde_json::{json, Map, Value};

use crate::reconcile::{
    judge, AttemptId, Blocked, CheckpointId, Evidence, EvidenceSet, Insufficient, Judgement, Stage,
    Verdict,
};

/// The single entry point. Only `"resume-decide"` is owned here.
///
/// # Errors
/// Returns this module's own error names: an unsupported op, a payload that is
/// not an object, or a ground that was stated malformed or incomplete.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    match op {
        "resume-decide" => resume_decide(payload),
        _ => Err("resume-decide/unsupported-op"),
    }
}

fn resume_decide(payload: &Value) -> Result<Value, &'static str> {
    let obj = payload
        .as_object()
        .ok_or("resume-decide/payload-must-be-object")?;
    let attempt = AttemptId(text(obj.get("attempt"), "resume-decide/invalid-attempt")?);
    let evidence = read_evidence(obj.get("evidence"))?;
    Ok(render(&judge(&attempt, &evidence)))
}

// ------------------------------------------------------------------ reading

/// A required non-blank string. Identifies a fact for the kernel and is never
/// rendered back as itself.
fn text(value: Option<&Value>, error: &'static str) -> Result<String, &'static str> {
    let text = value.and_then(Value::as_str).ok_or(error)?;
    if text.trim().is_empty() {
        return Err(error);
    }
    Ok(text.to_string())
}

/// A required boolean. Every one of these has a value that reads as "go
/// ahead", so none of them is defaulted: `"true"` is not `true`, `1` is not
/// `true`, and absent is not `false`.
fn flag(value: Option<&Value>) -> Result<bool, &'static str> {
    match value {
        Some(Value::Bool(flag)) => Ok(*flag),
        Some(_) | None => Err("resume-decide/invalid-evidence"),
    }
}

/// The persisted stage a checkpoint attests, by name. The ladder's own words;
/// an unknown one is refused rather than taken as the nearest rung.
fn stage(value: Option<&Value>) -> Result<Stage, &'static str> {
    match value.and_then(Value::as_str) {
        Some("prepared") => Ok(Stage::Prepared),
        Some("input_verified") => Ok(Stage::InputVerified),
        Some("staged_result_verified") => Ok(Stage::StagedResultVerified),
        Some("published") => Ok(Stage::Published),
        Some("persist_confirmed") => Ok(Stage::PersistConfirmed),
        Some(_) | None => Err("resume-decide/invalid-stage"),
    }
}

/// One collected ground. Every kind is named; nothing is inferred from the
/// absence of a kind, and an unknown kind is refused rather than skipped.
fn ground(row: &Map<String, Value>) -> Result<Evidence, &'static str> {
    match row.get("kind").and_then(Value::as_str) {
        Some("delivered") => Ok(Evidence::Delivered {
            request_id: text(row.get("request_id"), "resume-decide/invalid-request-id")?,
        }),
        Some("received") => Ok(Evidence::Received {
            request_id: text(row.get("request_id"), "resume-decide/invalid-request-id")?,
        }),
        Some("verified_result") => Ok(Evidence::VerifiedResult {
            // An absent or blank `attempt` is untied, not a refusal and not a
            // guess: the collector is allowed to not know.
            attempt: row
                .get("attempt")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .map(AttemptId::new),
            result_ref: text(row.get("result_ref"), "resume-decide/invalid-result-ref")?,
            durable: flag(row.get("durable"))?,
        }),
        Some("durable_checkpoint") => Ok(Evidence::DurableCheckpoint {
            checkpoint: CheckpointId(text(
                row.get("checkpoint"),
                "resume-decide/invalid-checkpoint",
            )?),
            stage: stage(row.get("stage"))?,
        }),
        Some("live_worker") => Ok(Evidence::LiveWorker {
            progress_only: flag(row.get("progress_only"))?,
        }),
        Some("cancelled") => Ok(Evidence::Cancelled),
        Some("prior_writer_stopped") => Ok(Evidence::PriorWriterStopped {
            output_preserved: flag(row.get("output_preserved"))?,
        }),
        Some("timeout") => Ok(Evidence::Timeout),
        Some("explicit_retry_authorized") => Ok(Evidence::ExplicitRetryAuthorized {
            attempt: AttemptId(text(row.get("attempt"), "resume-decide/invalid-attempt")?),
        }),
        Some(_) | None => Err("resume-decide/invalid-evidence-kind"),
    }
}

/// The collected grounds. Absent is an empty set — nothing was collected —
/// which the kernel answers `no_evidence`, and which authorises nothing.
/// Duplicates are kept: re-collecting a fact must not change a verdict.
fn read_evidence(value: Option<&Value>) -> Result<EvidenceSet, &'static str> {
    let mut set = EvidenceSet::new();
    let items = match value {
        None | Some(Value::Null) => return Ok(set),
        Some(Value::Array(items)) => items,
        Some(_) => return Err("resume-decide/invalid-evidence-list"),
    };
    for item in items {
        let row = item
            .as_object()
            .ok_or("resume-decide/invalid-evidence-row")?;
        set.push(ground(row)?);
    }
    Ok(set)
}

// ----------------------------------------------------------------- rendering

/// A caller identity as an opaque tag: the sha-256 of a canonical rendering,
/// prefixed by what it identifies. A caller matches its own values against it;
/// nobody else learns a reference or a checkpoint name.
fn tag(kind: &str, value: &str) -> Value {
    json!(crate::snapshot::sha256(
        format!("{kind}:{value}").as_bytes()
    ))
}

fn stage_name(stage: Stage) -> &'static str {
    match stage {
        Stage::Prepared => "prepared",
        Stage::InputVerified => "input_verified",
        Stage::StagedResultVerified => "staged_result_verified",
        Stage::Published => "published",
        Stage::PersistConfirmed => "persist_confirmed",
    }
}

fn insufficient_name(reason: &Insufficient) -> &'static str {
    match reason {
        Insufficient::NoEvidence => "no_evidence",
        Insufficient::DeliveredWithoutReceipt => "delivered_without_receipt",
        Insufficient::TimeoutOnly => "timeout_only",
        Insufficient::ReceivedWithoutOutcome => "received_without_outcome",
        Insufficient::UntiedDurableResult => "untied_durable_result",
    }
}

fn blocked_name(reason: &Blocked) -> &'static str {
    match reason {
        Blocked::PriorWriterNotStopped => "prior_writer_not_stopped",
        Blocked::OutputNotPreserved => "output_not_preserved",
    }
}

/// The verdict, under the kernel's own names. Every variant is listed; no
/// wildcard arm, so a verdict added later must be rendered deliberately.
fn verdict_json(verdict: &Verdict, out: &mut Map<String, Value>) -> &'static str {
    match verdict {
        Verdict::AlreadyComplete { result_ref } => {
            out.insert("result_tag".to_string(), tag("result", result_ref));
            "already_complete"
        }
        // Two durable results claiming one request. The references are
        // tagged, never echoed: a result reference can carry a path, and a
        // verdict reports no path.
        Verdict::ConflictingResultIdentities { result_refs } => {
            out.insert(
                "result_tags".to_string(),
                Value::Array(result_refs.iter().map(|r| tag("result", r)).collect()),
            );
            "conflicting_result_identities"
        }
        Verdict::Reattach => "reattach",
        Verdict::ResumeGranted {
            checkpoint,
            from_stage,
        } => {
            out.insert(
                "checkpoint_tag".to_string(),
                tag("checkpoint", &checkpoint.0),
            );
            out.insert("from_stage".to_string(), json!(stage_name(*from_stage)));
            "resume_granted"
        }
        Verdict::PublishConfirmationRequired { checkpoint } => {
            out.insert(
                "checkpoint_tag".to_string(),
                tag("checkpoint", &checkpoint.0),
            );
            "publish_confirmation_required"
        }
        Verdict::RetryAuthorized => "retry_authorized",
        Verdict::CancelledNoResume {
            published_preserved,
        } => {
            out.insert(
                "published_preserved".to_string(),
                json!(published_preserved),
            );
            "cancelled_no_resume"
        }
        Verdict::BlockedResume { reason } => {
            out.insert("reason".to_string(), json!(blocked_name(reason)));
            "blocked_resume"
        }
        Verdict::ConflictingCheckpointIdentities { stage, ids } => {
            out.insert("stage".to_string(), json!(stage_name(*stage)));
            out.insert(
                "checkpoint_tags".to_string(),
                Value::Array(ids.iter().map(|id| tag("checkpoint", &id.0)).collect()),
            );
            "conflicting_checkpoint_identities"
        }
        Verdict::EvidenceInsufficient { reason } => {
            out.insert("reason".to_string(), json!(insufficient_name(reason)));
            "evidence_insufficient"
        }
    }
}

/// The answer. `extra_workers` and `may_create_next_attempt` are the kernel's
/// own derived permissions and are always rendered, so E2E05 is readable in
/// every answer rather than inferred from the verdict name.
fn render(judgement: &Judgement) -> Value {
    let mut out = Map::new();
    out.insert("section".to_string(), json!("C09"));
    let name = verdict_json(&judgement.verdict, &mut out);
    out.insert("verdict".to_string(), json!(name));
    out.insert("extra_workers".to_string(), json!(judgement.extra_workers));
    out.insert(
        "may_create_next_attempt".to_string(),
        json!(judgement.may_create_next_attempt),
    );
    // How many grounds the verdict rests on — a count, never the grounds
    // themselves, which carry caller ids.
    out.insert("grounds".to_string(), json!(judgement.grounds.len()));
    Value::Object(out)
}
