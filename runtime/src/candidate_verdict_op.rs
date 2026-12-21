//! I07 — the JSON boundary of [`crate::candidate_verdict`].
//!
//! Same convention as [`crate::precheck`]: one `dispatch(op, payload)`, ops it
//! does not own refused without running anything, its own namespaced errors.
//!
//! Strict reading: a missing outcome or revision is the kernel's own
//! *not-observed*, never a pass; a malformed one is a named refusal; nothing
//! is coerced (`"passed"` is a word, `1` is not an outcome, `true` is not a
//! revision).
//!
//! What is echoed: the names of **required** checks — the caller's own
//! declared requirements, which a verdict has to name to be usable — and
//! nothing else. The candidate label, a row's revision and the id of a check
//! nobody required never appear in the answer.

#![forbid(unsafe_code)]

use std::collections::BTreeSet;

use serde_json::{json, Map, Value};

use crate::candidate_verdict::{
    verdict, Blocker, CheckRow, Evidence, Outcome, RanOn, Reason, Verdict,
};

/// The single entry point. Only `"candidate-verdict"` is owned here.
///
/// # Errors
/// An unsupported op, a payload that is not an object, or a malformed fact.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    match op {
        "candidate-verdict" => candidate_verdict(payload),
        _ => Err("candidate-verdict/unsupported-op"),
    }
}

fn candidate_verdict(payload: &Value) -> Result<Value, &'static str> {
    let obj = payload
        .as_object()
        .ok_or("candidate-verdict/payload-must-be-object")?;
    let evidence = read_evidence(obj)?;
    Ok(render(&verdict(&evidence), &evidence.required))
}

// ------------------------------------------------------------------ reading

/// The stated outcome, by name. Absent is not-observed — a row that reports
/// nothing is not a row that reports a pass.
fn outcome(value: Option<&Value>) -> Result<Outcome, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Outcome::NotObserved),
        Some(Value::String(word)) => match word.as_str() {
            "not_observed" => Ok(Outcome::NotObserved),
            "not_run" => Ok(Outcome::NotRun),
            "failed" => Ok(Outcome::Failed),
            "passed" => Ok(Outcome::Passed),
            _ => Err("candidate-verdict/invalid-outcome"),
        },
        Some(_) => Err("candidate-verdict/invalid-outcome"),
    }
}

/// The revision a row ran on. Absent is "nobody recorded which revision"; a
/// non-string is malformed. A blank string is *stated* and reaches the kernel,
/// which answers `revision_not_named` for it — the boundary does not decide
/// that.
fn ran_on(value: Option<&Value>) -> Result<RanOn, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(RanOn::NotObserved),
        Some(Value::String(revision)) => Ok(RanOn::Revision(revision.clone())),
        Some(_) => Err("candidate-verdict/invalid-ran-on"),
    }
}

fn read_evidence(obj: &Map<String, Value>) -> Result<Evidence, &'static str> {
    // The candidate label: a string, or absent. A blank one is stated and the
    // kernel answers `candidate_not_named`; it is not corrected here.
    let candidate = match obj.get("candidate") {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(label)) => label.clone(),
        Some(_) => return Err("candidate-verdict/invalid-candidate"),
    };

    let required = match obj.get("required") {
        None | Some(Value::Null) => BTreeSet::new(),
        Some(Value::Array(items)) => {
            let mut out = BTreeSet::new();
            for item in items {
                let name = item
                    .as_str()
                    .ok_or("candidate-verdict/invalid-required")?
                    .trim();
                // A blank required id is an id no row can ever match: it would
                // enlarge the required set with something permanently missing.
                if name.is_empty() {
                    return Err("candidate-verdict/invalid-required");
                }
                out.insert(name.to_string());
            }
            out
        }
        Some(_) => return Err("candidate-verdict/invalid-required"),
    };

    let rows = match obj.get("rows") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let row = item.as_object().ok_or("candidate-verdict/invalid-row")?;
                let check = row
                    .get("check")
                    .and_then(Value::as_str)
                    .ok_or("candidate-verdict/invalid-check")?
                    .trim();
                if check.is_empty() {
                    return Err("candidate-verdict/invalid-check");
                }
                out.push(CheckRow {
                    check: check.to_string(),
                    outcome: outcome(row.get("outcome"))?,
                    ran_on: ran_on(row.get("ran_on"))?,
                });
            }
            out
        }
        Some(_) => return Err("candidate-verdict/invalid-rows"),
    };

    Ok(Evidence {
        candidate,
        required,
        rows,
    })
}

// ----------------------------------------------------------------- rendering

fn reason_name(reason: Reason) -> &'static str {
    match reason {
        Reason::Failed => "failed",
        Reason::NotRun => "not_run",
        Reason::AnotherRevision => "another_revision",
        Reason::RevisionNotObserved => "revision_not_observed",
        Reason::OutcomeNotObserved => "outcome_not_observed",
        Reason::NoRowReported => "no_row_reported",
        Reason::RevisionNotNamed => "revision_not_named",
        Reason::CandidateNotNamed => "candidate_not_named",
    }
}

/// One blocker, with its check name — echoed only when the caller itself
/// declared that check required.
fn blocker_json(blocker: &Blocker, required: &BTreeSet<String>) -> Value {
    let named = required.contains(&blocker.check);
    json!({
        "check": if named { Value::String(blocker.check.clone()) } else { Value::Null },
        "reason": reason_name(blocker.reason),
        "observed": blocker.reason.is_observed(),
    })
}

/// The answer, under the kernel's own names. There is no field here that says
/// released, approved or complete, because there is no such verdict.
fn render(verdict: &Verdict, required: &BTreeSet<String>) -> Value {
    let mut out = Map::new();
    out.insert("section".to_string(), json!("I07"));
    out.insert("candidate".to_string(), json!(verdict.is_candidate()));
    match verdict {
        Verdict::Candidate => {
            out.insert("verdict".to_string(), json!("candidate"));
            out.insert("blocking".to_string(), json!([]));
        }
        Verdict::NotCandidate { blocking } => {
            out.insert("verdict".to_string(), json!("not_candidate"));
            out.insert(
                "blocking".to_string(),
                Value::Array(
                    blocking
                        .iter()
                        .map(|blocker| blocker_json(blocker, required))
                        .collect(),
                ),
            );
        }
        Verdict::Undetermined { pending } => {
            out.insert("verdict".to_string(), json!("undetermined"));
            out.insert(
                "pending".to_string(),
                Value::Array(
                    pending
                        .iter()
                        .map(|blocker| blocker_json(blocker, required))
                        .collect(),
                ),
            );
        }
    }
    Value::Object(out)
}
