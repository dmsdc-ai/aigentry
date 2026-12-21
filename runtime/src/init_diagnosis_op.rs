//! F06 — the JSON boundary of [`crate::init_diagnosis`].
//!
//! The kernel decides; this module only reads a payload and renders the answer,
//! in the convention [`crate::precheck`] and [`crate::gates`] use: one
//! `dispatch(op, payload)`, ops it does not own refused without running
//! anything, and an error vocabulary of its own namespaced with the op name.
//!
//! The reading is strict, and the three rules it keeps are the ones the kernel
//! would otherwise be lied to about:
//!
//! * **A missing fact is not-observed**, never a convenient value. An absent
//!   `kind`, `owner`, `other_writable`, `mode_0700` or `same_target_as_checked`
//!   arrives as the kernel's own `NotObserved`, which holds the diagnosis, and
//!   absent `root_components` is nobody having stated the path rather than a
//!   path with nothing in it.
//! * **A malformed fact is a named refusal.** A `kind` that is not one of the
//!   stated words, a bit that is not a boolean, a label that is not a non-blank
//!   string: each is its own error and nothing is judged from the payload.
//! * **Nothing is coerced and no caller string is echoed.** `"true"` is not
//!   `true` and `1` is not `true`; the answer names an ancestor by its index,
//!   never by the label the caller sent.

#![forbid(unsafe_code)]

use serde_json::{json, Map, Value};

use crate::init_diagnosis::{
    diagnose, AncestorFacts, Bit, Diagnosis, Kind, MissingFact, Owner, PathFacts, PrivateRootFacts,
    Problem, Remedy, Step,
};

/// The single entry point. Only `"init-diagnosis"` is owned here.
///
/// # Errors
/// Returns this module's own error names: an unsupported op, a payload that is
/// not an object, or a fact that was stated malformed.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    match op {
        "init-diagnosis" => init_diagnosis(payload),
        _ => Err("init-diagnosis/unsupported-op"),
    }
}

fn init_diagnosis(payload: &Value) -> Result<Value, &'static str> {
    let obj = payload
        .as_object()
        .ok_or("init-diagnosis/payload-must-be-object")?;
    let facts = read_facts(obj)?;
    Ok(render(&diagnose(&facts)))
}

// ------------------------------------------------------------------ reading

/// A three-valued bit. Absent and `null` are both "nobody looked"; anything
/// that is not a JSON boolean is malformed, because a value nobody can read is
/// not an observation and must not borrow `false`.
fn bit(value: Option<&Value>, error: &'static str) -> Result<Bit, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Bit::NotObserved),
        Some(Value::Bool(true)) => Ok(Bit::Yes),
        Some(Value::Bool(false)) => Ok(Bit::No),
        Some(_) => Err(error),
    }
}

/// A required non-blank label. It identifies a fact for the kernel and is
/// never rendered back: a blank or non-string label is a malformed payload,
/// not a nameless directory.
fn label(value: Option<&Value>, error: &'static str) -> Result<String, &'static str> {
    let text = value.and_then(Value::as_str).ok_or(error)?;
    if text.trim().is_empty() {
        return Err(error);
    }
    Ok(text.to_string())
}

/// The stated kind, by name. Absent is not-observed; an unknown word is an
/// error rather than the nearest match.
fn kind(value: Option<&Value>) -> Result<Kind, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Kind::NotObserved),
        Some(Value::String(word)) => match word.as_str() {
            "not_observed" => Ok(Kind::NotObserved),
            "missing" => Ok(Kind::Missing),
            "directory" => Ok(Kind::Directory),
            "symlink" => Ok(Kind::Symlink),
            "not_a_directory" => Ok(Kind::NotADirectory),
            _ => Err("init-diagnosis/invalid-kind"),
        },
        Some(_) => Err("init-diagnosis/invalid-kind"),
    }
}

/// Which component an ancestor entry is about. Required on every entry and
/// read strictly: absent is not position 0, a float is not an index, and a
/// negative or fractional number is malformed rather than rounded. An index
/// past the stated components is not rejected here — the kernel names it
/// `chain_entry_unknown`, which is a decision, not a parse.
fn component(value: Option<&Value>) -> Result<usize, &'static str> {
    let number = value
        .and_then(Value::as_u64)
        .ok_or("init-diagnosis/invalid-component")?;
    usize::try_from(number).map_err(|_| "init-diagnosis/invalid-component")
}

/// A stated count of path components. Not a label and not a flag: a number,
/// or a named refusal.
fn count(value: &Value) -> Result<usize, &'static str> {
    let number = value
        .as_u64()
        .ok_or("init-diagnosis/invalid-root-components-observed")?;
    usize::try_from(number).map_err(|_| "init-diagnosis/invalid-root-components-observed")
}

/// The stated owner, by name.
fn owner(value: Option<&Value>) -> Result<Owner, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Owner::NotObserved),
        Some(Value::String(word)) => match word.as_str() {
            "not_observed" => Ok(Owner::NotObserved),
            "foreign" => Ok(Owner::Foreign),
            "own" => Ok(Owner::Own),
            _ => Err("init-diagnosis/invalid-owner"),
        },
        Some(_) => Err("init-diagnosis/invalid-owner"),
    }
}

fn read_facts(obj: &Map<String, Value>) -> Result<PathFacts, &'static str> {
    let ancestors = match obj.get("ancestors") {
        // Absent is an empty chain, which the kernel judges incomplete; it is
        // not an error, and it is certainly not a sound chain.
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(rows)) => {
            let mut out = Vec::with_capacity(rows.len());
            for row in rows {
                let row = row
                    .as_object()
                    .ok_or("init-diagnosis/invalid-ancestor-row")?;
                out.push(AncestorFacts {
                    label: label(row.get("label"), "init-diagnosis/invalid-label")?,
                    component: component(row.get("component"))?,
                    kind: kind(row.get("kind"))?,
                    owner: owner(row.get("owner"))?,
                    other_writable: bit(
                        row.get("other_writable"),
                        "init-diagnosis/invalid-other-writable",
                    )?,
                });
            }
            out
        }
        Some(_) => return Err("init-diagnosis/invalid-ancestors"),
    };

    let private_root = match obj.get("private_root") {
        None | Some(Value::Null) => PrivateRootFacts::default(),
        Some(Value::Object(row)) => PrivateRootFacts {
            label: label(row.get("label"), "init-diagnosis/invalid-label")?,
            kind: kind(row.get("kind"))?,
            owner: owner(row.get("owner"))?,
            other_writable: bit(
                row.get("other_writable"),
                "init-diagnosis/invalid-other-writable",
            )?,
            mode_0700: bit(row.get("mode_0700"), "init-diagnosis/invalid-mode")?,
            // Absent is nobody having stated how deep the observed root is,
            // which the kernel holds on; a non-number is a malformed claim.
            root_components_observed: match row.get("root_components_observed") {
                None | Some(Value::Null) => None,
                Some(value) => Some(count(value)?),
            },
        },
        Some(_) => return Err("init-diagnosis/invalid-private-root"),
    };

    let root_components = match obj.get("root_components") {
        // Absent is nobody having stated the path, which the kernel holds on.
        // It is not an error and it is certainly not "a path with no parts".
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(rows)) => {
            let mut out = Vec::with_capacity(rows.len());
            for row in rows {
                out.push(label(Some(row), "init-diagnosis/invalid-root-component")?);
            }
            out
        }
        Some(_) => return Err("init-diagnosis/invalid-root-components"),
    };

    Ok(PathFacts {
        ancestors,
        root_components,
        private_root,
        same_target_as_checked: bit(
            obj.get("same_target_as_checked"),
            "init-diagnosis/invalid-same-target",
        )?,
    })
}

// ----------------------------------------------------------------- rendering

/// The step, by position rather than by the caller's label. No wildcard arm.
fn step_json(step: &Step) -> Value {
    match step {
        Step::AncestorChain => json!({"step": "ancestor_chain"}),
        Step::Ancestor { index, .. } => json!({"step": "ancestor", "index": index}),
        Step::Component { index, .. } => json!({"step": "component", "index": index}),
        Step::PrivateRoot { .. } => json!({"step": "private_root"}),
        Step::SameTarget => json!({"step": "same_target"}),
    }
}

fn problem_name(problem: Problem) -> &'static str {
    match problem {
        Problem::Missing => "missing",
        Problem::IsSymlink => "is_symlink",
        Problem::NotADirectory => "not_a_directory",
        Problem::ForeignOwner => "foreign_owner",
        Problem::OtherWritable => "other_writable",
        Problem::ModeTooOpen => "mode_too_open",
        Problem::TargetChanged => "target_changed",
        Problem::ChainIncomplete => "chain_incomplete",
        Problem::ChainDuplicated => "chain_duplicated",
        Problem::ChainEntryUnknown => "chain_entry_unknown",
        Problem::ChainOutOfOrder => "chain_out_of_order",
        Problem::RootComponentsDisagree => "root_components_disagree",
    }
}

fn remedy_name(remedy: Remedy) -> &'static str {
    match remedy {
        Remedy::CreateThisAncestor => "create_this_ancestor",
        Remedy::PrepareAnotherRoot => "prepare_another_root",
        Remedy::RestrictPermissionsElsewhere => "restrict_permissions_elsewhere",
        Remedy::RecheckFromTheStart => "recheck_from_the_start",
        Remedy::CheckTheWholeChain => "check_the_whole_chain",
    }
}

fn missing_name(missing: MissingFact) -> &'static str {
    match missing {
        MissingFact::RootComponents => "root_components",
        MissingFact::RootComponentsObserved => "root_components_observed",
        MissingFact::Kind => "kind",
        MissingFact::Owner => "owner",
        MissingFact::OtherWritable => "other_writable",
        MissingFact::Mode => "mode",
        MissingFact::SameTarget => "same_target",
    }
}

/// The answer, under the kernel's own names. `ready` is a value of
/// `diagnosis`, never an absence of problems.
fn render(diagnosis: &Diagnosis) -> Value {
    let mut out = Map::new();
    out.insert("section".to_string(), json!("F06"));
    match diagnosis {
        Diagnosis::Ready => {
            out.insert("diagnosis".to_string(), json!("ready"));
        }
        Diagnosis::Blocked {
            step,
            problem,
            remedy,
        } => {
            out.insert("diagnosis".to_string(), json!("blocked"));
            merge(&mut out, step_json(step));
            out.insert("problem".to_string(), json!(problem_name(*problem)));
            out.insert("remedy".to_string(), json!(remedy_name(*remedy)));
        }
        Diagnosis::Undetermined { step, missing } => {
            out.insert("diagnosis".to_string(), json!("undetermined"));
            merge(&mut out, step_json(step));
            out.insert("missing_fact".to_string(), json!(missing_name(*missing)));
        }
    }
    out.insert("ready".to_string(), json!(diagnosis.is_ready()));
    Value::Object(out)
}

fn merge(out: &mut Map<String, Value>, from: Value) {
    if let Value::Object(fields) = from {
        for (key, value) in fields {
            out.insert(key, value);
        }
    }
}
