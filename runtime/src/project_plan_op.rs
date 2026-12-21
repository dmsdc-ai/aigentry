//! A05 — the JSON boundary of [`crate::project_plan`].
//!
//! Same convention as [`crate::precheck`]: one `dispatch(op, payload)`, ops it
//! does not own refused without running anything, its own namespaced errors.
//!
//! Strict reading, and the fact this boundary exists to protect is the tree
//! listing:
//!
//! * **A missing fact is not-observed.** An absent `observed` is
//!   [`Observation::NotObserved`] — *not* an empty tree. Reading silence as
//!   emptiness is exactly what turns a create into a write over a user's own
//!   files, and the kernel refuses it (`tree_not_observed`).
//! * **A malformed fact is a named refusal**: an unknown kind, a listing that
//!   is not an array, an entry without a digest.
//! * **No caller label is echoed.** Entry labels are the caller's own managed
//!   template names and come back as the plan's steps, because a plan nobody
//!   can read is useless; the root, the requester and every digest do not.
//!
//! **The plan fingerprint is not rendered raw.** The kernel's fingerprint is a
//! concatenation of the template's labels and digests (`a05v1:LABEL=DIGEST…`),
//! so putting it on the wire would echo every digest the caller sent. This
//! boundary publishes `plan_tag` instead — the sha256 of that fingerprint, the
//! same opaque-tag convention [`crate::precheck`] uses. It compares equal for
//! equal plans and carries none of the caller's values. `manifest_tag` is the
//! same treatment of the manifest's own fingerprint.
//!
//! The single-creator claim is a caller-held register, so this boundary takes
//! a fresh, empty one per request: it answers "what would this plan be",
//! never "who owns this root now". A caller that needs the claim enforced
//! calls the kernel directly with its own [`CreatorClaims`].

#![forbid(unsafe_code)]

use std::collections::BTreeSet;

use serde_json::{json, Value};

use crate::project_plan::{
    plan, CreatorClaims, Entry, Manifest, Observation, Plan, PlanRequest, PlannedEntry, Refusal,
    RequestKind, Step,
};

/// The single entry point. Only `"project-plan"` is owned here.
///
/// # Errors
/// An unsupported op, a payload that is not an object, or a malformed fact.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    match op {
        "project-plan" => project_plan(payload),
        _ => Err("project-plan/unsupported-op"),
    }
}

fn project_plan(payload: &Value) -> Result<Value, &'static str> {
    let obj = payload
        .as_object()
        .ok_or("project-plan/payload-must-be-object")?;
    let request = PlanRequest {
        kind: kind(obj.get("kind"))?,
        requester: string(obj.get("requester"), "project-plan/invalid-requester")?,
        root: string(obj.get("root"), "project-plan/invalid-root")?,
        template: entries(obj.get("template"), "project-plan/invalid-template")?,
        observed: observation(obj.get("observed"))?,
        manifest: manifest(obj.get("manifest"))?,
    };
    // A fresh register: this op reports a plan, it does not hold a claim.
    let mut claims = CreatorClaims::new();
    Ok(match plan(&request, &mut claims) {
        Ok(answer) => render(&answer),
        Err(refusal) => json!({
            "section": "A05",
            "planned": false,
            "refusal": refusal_name(refusal),
        }),
    })
}

// ------------------------------------------------------------------ reading

fn string(value: Option<&Value>, error: &'static str) -> Result<String, &'static str> {
    // Whether it is a *label* is the kernel's judgement, which refuses by name
    // without echoing the value. Absent is simply not a string.
    Ok(value.and_then(Value::as_str).ok_or(error)?.to_string())
}

fn kind(value: Option<&Value>) -> Result<RequestKind, &'static str> {
    match value.and_then(Value::as_str) {
        Some("discover") => Ok(RequestKind::Discover),
        Some("create") => Ok(RequestKind::Create),
        Some("open") => Ok(RequestKind::Open),
        _ => Err("project-plan/invalid-kind"),
    }
}

fn entries(value: Option<&Value>, error: &'static str) -> Result<Vec<Entry>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(rows)) => {
            let mut out = Vec::with_capacity(rows.len());
            for row in rows {
                let row = row.as_object().ok_or(error)?;
                out.push(Entry {
                    label: string(row.get("label"), error)?,
                    // A digest is what tells `Keep` from `Conflict`; an absent
                    // one would make every present entry a conflict, or worse,
                    // match one by accident.
                    digest: string(row.get("digest"), error)?,
                });
            }
            Ok(out)
        }
        Some(_) => Err(error),
    }
}

/// The tree listing. Absent is **not observed**, which refuses every request;
/// `{"state": "empty"}` is the harness saying it listed the tree and found
/// nothing, which is a fact.
fn observation(value: Option<&Value>) -> Result<Observation, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Observation::NotObserved),
        Some(Value::String(word)) => match word.as_str() {
            "not_observed" => Ok(Observation::NotObserved),
            "empty" => Ok(Observation::ObservedEmpty),
            _ => Err("project-plan/invalid-observed"),
        },
        // A complete listing, as the type requires. A partial one cannot be
        // expressed and must be sent as `not_observed`.
        Some(Value::Array(_)) => {
            let rows = entries(value, "project-plan/invalid-observed")?;
            // a5op2 (Wave23Review): one name twice is refused here, not
            // reconciled. The kernel decides each template entry by looking its
            // label up in a map built from this list, so two rows for one name
            // collapsed last-wins and hid the user's own file behind the
            // template's digest. No tree holds one name twice, so a list that
            // says it does describes no tree; picking one of the two rows would
            // be a guess about the user's content.
            let mut seen: BTreeSet<&str> = BTreeSet::new();
            for row in &rows {
                if !seen.insert(row.label.as_str()) {
                    return Err("project-plan/duplicate-observed-entry");
                }
            }
            Ok(Observation::observed(rows))
        }
        Some(_) => Err("project-plan/invalid-observed"),
    }
}

fn manifest(value: Option<&Value>) -> Result<Manifest, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Manifest::Absent),
        Some(Value::String(word)) => match word.as_str() {
            "absent" => Ok(Manifest::Absent),
            // Present but unreadable: unknown is never clean.
            "unreadable" => Ok(Manifest::Unreadable),
            _ => Err("project-plan/invalid-manifest"),
        },
        Some(Value::Object(obj)) => Ok(Manifest::Read {
            version: obj
                .get("version")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
                .ok_or("project-plan/invalid-manifest-version")?,
            fingerprint: string(obj.get("fingerprint"), "project-plan/invalid-manifest")?,
            root: string(obj.get("root"), "project-plan/invalid-manifest")?,
        }),
        Some(_) => Err("project-plan/invalid-manifest"),
    }
}

// ----------------------------------------------------------------- rendering

fn refusal_name(refusal: Refusal) -> &'static str {
    match refusal {
        Refusal::RootNotALabel => "root_not_a_label",
        Refusal::RequesterNotALabel => "requester_not_a_label",
        Refusal::TemplateEntryNotALabel => "template_entry_not_a_label",
        Refusal::ObservedEntryNotALabel => "observed_entry_not_a_label",
        Refusal::TreeNotObserved => "tree_not_observed",
        Refusal::DuplicateTemplateEntry => "duplicate_template_entry",
        Refusal::DuplicateObservedEntry => "duplicate_observed_entry",
        Refusal::ManifestUnreadable => "manifest_unreadable",
        Refusal::ManifestVersionUnknown => "manifest_version_unknown",
        Refusal::RootChanged => "root_changed",
        Refusal::CreatorClaimHeld => "creator_claim_held",
        Refusal::NotAProject => "not_a_project",
        Refusal::EmptyTemplate => "empty_template",
    }
}

fn step_name(step: Step) -> &'static str {
    match step {
        Step::Add => "add",
        Step::Keep => "keep",
        Step::Conflict => "conflict",
    }
}

fn entry_json(entry: &PlannedEntry) -> Value {
    json!({"label": entry.label, "step": step_name(entry.step)})
}

/// The answer, under the kernel's own names. The root and the requester are
/// not echoed; the plan fingerprint is the kernel's own value.
fn render(answer: &Plan) -> Value {
    json!({
        "section": "A05",
        "planned": true,
        "kind": match answer.kind {
            RequestKind::Discover => "discover",
            RequestKind::Create => "create",
            RequestKind::Open => "open",
        },
        "identity": {
            "plan_tag": crate::snapshot::sha256(answer.identity.plan_fingerprint.as_bytes()),
            "manifest_tag": answer.identity.manifest_fingerprint.as_ref()
                .map(|f| Value::String(crate::snapshot::sha256(f.as_bytes())))
                .unwrap_or(Value::Null),
            "managed": answer.identity.managed,
            // True when the manifest was produced by exactly this plan.
            "manifest_matches_plan": answer.identity.manifest_fingerprint.as_deref()
                == Some(answer.identity.plan_fingerprint.as_str()),
        },
        "entries": answer.entries.iter().map(entry_json).collect::<Vec<_>>(),
        "writes": answer.writes,
        "conflicts": answer.conflicts,
        "read_only": answer.is_read_only(),
    })
}
