//! Read-only migration PRECHECK (task 1384, G04) over an already-parsed
//! task-store snapshot object.
//!
//! Scope: this module produces a *plan*, never a migration. It reads no path,
//! opens nothing, writes nothing and authorises nothing: `writeAuthorized` is
//! always `false`. The source is judged only through the existing verifier in
//! [`crate::snapshot`]; this module adds no schema, no digest algorithm and no
//! target version table. Reader capabilities are facts the caller declares per
//! axis — an undeclared axis is undetermined and blocks, and emptiness of the
//! source is never read as compatibility.
//!
//! The plan carries counts, identities and an opaque `contentTag` — the
//! sha256 of the full verified serialised snapshot, which counts alone cannot
//! replace: no record body, no change id and no path ever leaves here.

#![forbid(unsafe_code)]

use serde_json::{Map, Value};

/// The format axes G04 enumerates, plus the lossless preservation of unknown
/// fields it requires a target to prove. Fixed vocabulary, no target versions.
pub const AXES: [&str; 9] = [
    "checkpoint",
    "conflicts",
    "delta",
    "editorIntent",
    "idempotencyKeys",
    "journalLayout",
    "jsonCanonical",
    "safeIntegers",
    "unknownFields",
];

const PLAN_VERSION: u64 = 1;
const REQUEST_KEYS: [&str; 6] = [
    "cancelled",
    "destination",
    "plan",
    "snapshot",
    "source",
    "target",
];

/// The single entry point. Only `"precheck"` is owned here; every other op
/// belongs to another module and is refused without running anything.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    match op {
        "precheck" => precheck(payload),
        _ => Err("precheck/unsupported-op"),
    }
}

// ------------------------------------------------------------------ helpers

fn object<'a>(
    value: &'a Value,
    error: &'static str,
) -> Result<&'a Map<String, Value>, &'static str> {
    value.as_object().ok_or(error)
}

/// A handle is an identity plus the space it lives in. A path string is not
/// an identity and is refused here (G04 I/O contract).
fn handle(value: Option<&Value>, error: &'static str) -> Result<Value, &'static str> {
    let map = object(value.ok_or(error)?, error)?;
    if map.len() != 2 {
        return Err(error);
    }
    let mut out = Map::new();
    for field in ["rootIdentity", "space"] {
        match map.get(field).and_then(Value::as_str) {
            Some(text) if !text.is_empty() => out.insert(field.into(), Value::String(text.into())),
            _ => return Err(error),
        };
    }
    Ok(Value::Object(out))
}

/// Declared reader capabilities: one boolean fact per known axis, or `null`
/// for "no capability information given". Anything else — a version label, an
/// unknown axis, a non-boolean — is malformed, never evidence.
fn capabilities(value: Option<&Value>) -> Result<Option<Map<String, Value>>, &'static str> {
    let error = "precheck/target-capabilities-malformed";
    match value.ok_or(error)? {
        Value::Null => Ok(None),
        value => {
            let map = object(value, error)?;
            for (axis, fact) in map {
                if !AXES.contains(&axis.as_str()) || !fact.is_boolean() {
                    return Err(error);
                }
            }
            Ok(Some(map.clone()))
        }
    }
}

/// Support is decided per axis against declared facts only.
fn target_support(caps: &Option<Map<String, Value>>) -> Value {
    let mut out = Map::new();
    for axis in AXES {
        let state = match caps.as_ref().and_then(|caps| caps.get(axis)) {
            Some(Value::Bool(true)) => "supported",
            Some(Value::Bool(false)) => "unsupported",
            _ => "undeclared",
        };
        out.insert(axis.into(), state.into());
    }
    Value::Object(out)
}

/// The steps a real migration would still have to take. They are described,
/// not performed, and the list is not an approval to perform them.
fn steps() -> Value {
    Value::Array(vec![
        "confirm a verified backup of the current source (G02)".into(),
        "acquire single-writer exclusivity over the source (G05)".into(),
        "re-run this precheck and compare the source binding".into(),
        "prepare a separate candidate store, leaving the source intact".into(),
        "confirm the reader can read the candidate before any switch-over".into(),
        "switch over only under an approved, resumable contract (G06)".into(),
    ])
}

fn precheck(payload: &Value) -> Result<Value, &'static str> {
    let map = object(payload, "precheck/not-an-object")?;
    if map.keys().any(|key| !REQUEST_KEYS.contains(&key.as_str())) {
        return Err("precheck/malformed-request");
    }
    let source = handle(map.get("source"), "precheck/source-malformed")?;
    let destination = handle(map.get("destination"), "precheck/destination-malformed")?;
    let caps = capabilities(map.get("target"))?;
    let asked_to_cancel = match map.get("cancelled") {
        None => false,
        Some(Value::Bool(flag)) => *flag,
        Some(_) => return Err("precheck/malformed-request"),
    };
    let stored = match map.get("plan") {
        None => None,
        Some(value) => {
            let plan = object(value, "precheck/stored-plan-malformed")?;
            if plan.get("planVersion").and_then(Value::as_u64) != Some(PLAN_VERSION) {
                return Err("precheck/stored-plan-version-unsupported");
            }
            if !plan.contains_key("sourceBinding") || !plan.contains_key("targetSupport") {
                return Err("precheck/stored-plan-malformed");
            }
            if !plan.contains_key("destination") {
                return Err("precheck/stored-plan-malformed");
            }
            // Cancellation is read out of this plan below, so it must be
            // stored and it must be a boolean. A missing key is not "not
            // cancelled" — dropping it, or writing anything other than a
            // boolean, is a malformed plan, refused before anything reads it.
            if !matches!(plan.get("cancelled"), Some(Value::Bool(_))) {
                return Err("precheck/stored-plan-malformed");
            }
            Some(plan.clone())
        }
    };
    // Cancellation is a property of the check, and it is carried in the
    // stored plan: dropping the flag on the retry does not resume it.
    let cancelled = asked_to_cancel
        || stored
            .as_ref()
            .is_some_and(|plan| plan["cancelled"] == Value::Bool(true));

    // The source is judged by the existing verifier only; its error wins.
    let snapshot_value = map.get("snapshot").ok_or("precheck/malformed-request")?;
    let verified = crate::snapshot::dispatch("snapshot", snapshot_value)?;
    let snapshot = object(snapshot_value, "precheck/malformed-request")?;
    let checks = &verified["checks"];
    let binding = source_binding(&source, &verified["data"], snapshot, checks);
    let observed = observed_axes(snapshot, checks);
    let support = target_support(&caps);

    let mut blockers: Vec<Value> = Vec::new();
    if cancelled {
        // A cancelled check has no authority to start, now or on resume.
        blockers.push("precheck/cancelled".into());
    } else {
        // The source and the destination are two independent things that can
        // each have moved. Neither suppresses the other: both are reported,
        // source first, so two reasons never arrive as one.
        if stored
            .as_ref()
            .is_some_and(|plan| plan["sourceBinding"] != binding)
        {
            // An observation that moved invalidates the plan; it is
            // re-derived, never patched up into a success.
            blockers.push("precheck/source-binding-changed-since-the-plan".into());
        }
        if destination == source {
            // Migrating onto the source itself is an in-place write.
            blockers.push("precheck/destination-is-not-distinct".into());
        } else if stored
            .as_ref()
            .is_some_and(|plan| plan["destination"] != destination)
        {
            // A different place to write is a different migration.
            blockers.push("precheck/destination-changed-since-the-plan".into());
        }
    }
    // The checks below only make sense for a plan nothing has invalidated.
    if blockers.is_empty() {
        if stored
            .as_ref()
            .is_some_and(|plan| plan["targetSupport"] != support)
        {
            blockers.push("precheck/target-capabilities-changed-since-the-plan".into());
        }
        let relevant = |axis: &str| observed[axis] != "absent";
        let state = |axis: &str| support[axis].as_str().unwrap_or("undeclared");
        if caps.is_none() {
            blockers.push("precheck/target-capabilities-undeclared".into());
        } else {
            // Lossless preservation of unknown fields must be proven (G04).
            if state("unknownFields") != "supported" {
                blockers.push("precheck/unknown-field-preservation-unproven".into());
            }
            if AXES.iter().any(|axis| {
                *axis != "unknownFields" && relevant(axis) && state(axis) == "undeclared"
            }) {
                blockers.push("precheck/target-capabilities-undeclared".into());
            }
            if AXES
                .iter()
                .any(|axis| relevant(axis) && state(axis) == "unsupported")
            {
                blockers.push("precheck/reader-format-mismatch".into());
            }
        }
        // A check the verifier skipped is not proof of content integrity.
        if checks["bodyDigests"]["skipped"].as_u64().unwrap_or(0) > 0 {
            blockers.push("precheck/body-digest-checks-were-skipped".into());
        }
    }

    let mut plan = Map::new();
    plan.insert("op".into(), "precheck".into());
    plan.insert("planVersion".into(), PLAN_VERSION.into());
    plan.insert(
        "status".into(),
        if blockers.is_empty() {
            "ready"
        } else {
            "blocked"
        }
        .into(),
    );
    plan.insert("revalidated".into(), stored.is_some().into());
    plan.insert("cancelled".into(), cancelled.into());
    plan.insert("blockers".into(), Value::Array(blockers));
    plan.insert("sourceBinding".into(), binding);
    plan.insert("destination".into(), destination);
    plan.insert("observedAxes".into(), observed);
    plan.insert("targetSupport".into(), support);
    plan.insert("backupRequired".into(), true.into());
    plan.insert("exclusivityRequired".into(), true.into());
    plan.insert("measuredBytes".into(), snapshot["bytes"].clone());
    // Required free space is a policy decision that has not been made:
    // undetermined, never an estimate dressed up as a measurement.
    plan.insert("estimatedBytes".into(), Value::Null);
    plan.insert("steps".into(), steps());
    // A plan is never an execution approval.
    plan.insert("writeAuthorized".into(), false.into());
    Ok(Value::Object(plan))
}

/// Bodies are opaque to this planner: it can see that a body exists, not what
/// a future reader would have to preserve inside it. "unobserved" says so
/// instead of guessing.
fn bodies(snapshot: &Map<String, Value>) -> (usize, bool) {
    let mut total = 0;
    let mut intent = false;
    for field in ["records", "conflicts"] {
        for row in snapshot[field].as_array().into_iter().flatten() {
            total += 1;
            intent |= row
                .get("body")
                .and_then(Value::as_object)
                .is_some_and(|body| body.contains_key("editorIntent"));
        }
    }
    (total, intent)
}

/// What the verified source actually uses, per G04's fixed axis vocabulary.
fn observed_axes(snapshot: &Map<String, Value>, checks: &Value) -> Value {
    let history = checks["history"].as_u64().unwrap_or(0);
    let conflicts = checks["conflicts"].as_u64().unwrap_or(0);
    let (bodies, intent) = bodies(snapshot);
    let delta = snapshot["history"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|row| {
            row.get("base")
                .and_then(Value::as_u64)
                .is_some_and(|b| b > 0)
        });
    let state = |present: bool| if present { "present" } else { "absent" };
    let opaque = |present: bool| {
        if present {
            "present"
        } else if bodies > 0 {
            // A body exists, its unknown content is not inspectable here.
            "unobserved"
        } else {
            "absent"
        }
    };
    let mut out = Map::new();
    out.insert(
        "checkpoint".into(),
        state(!checks["checkpoint"].is_null()).into(),
    );
    out.insert("conflicts".into(), state(conflicts > 0).into());
    out.insert("delta".into(), state(delta).into());
    out.insert("editorIntent".into(), opaque(intent).into());
    out.insert("idempotencyKeys".into(), state(history > 0).into());
    out.insert("jsonCanonical".into(), state(bodies > 0).into());
    // Journal layout lives in another store; this snapshot cannot show it.
    out.insert("journalLayout".into(), "unobserved".into());
    out.insert("safeIntegers".into(), state(history > 0).into());
    out.insert("unknownFields".into(), opaque(false).into());
    Value::Object(out)
}

/// Identity + checkpoint + last slot + content binding of the verified
/// source: counts plus the `contentTag` over the full verified serialised
/// snapshot. Never a path, never stored content.
fn source_binding(
    source: &Value,
    verified: &Value,
    snapshot: &Map<String, Value>,
    checks: &Value,
) -> Value {
    let mut out = Map::new();
    out.insert("rootIdentity".into(), source["rootIdentity"].clone());
    out.insert("space".into(), source["space"].clone());
    out.insert("schemaVersion".into(), checks["schemaVersion"].clone());
    out.insert("checkpoint".into(), checks["checkpoint"].clone());
    out.insert("lastSlot".into(), checks["slots"].clone());
    out.insert("history".into(), checks["history"].clone());
    out.insert("records".into(), checks["records"].clone());
    out.insert("conflicts".into(), checks["conflicts"].clone());
    out.insert("receipts".into(), checks["receipts"].clone());
    out.insert(
        "digestsVerified".into(),
        checks["bodyDigests"]["verified"].clone(),
    );
    out.insert(
        "digestsSkipped".into(),
        checks["bodyDigests"]["skipped"].clone(),
    );
    out.insert("measuredBytes".into(), snapshot["bytes"].clone());
    // Counts cannot tell two same-shaped sources apart, so the binding is
    // bound to the whole verified snapshot: the existing sha256 of its
    // serialisation, reused as-is. An opaque tag — it carries no body, no
    // change id and no path, and nothing can be read back out of it.
    out.insert(
        "contentTag".into(),
        match serde_json::to_vec(verified) {
            Ok(bytes) => Value::String(crate::snapshot::sha256(&bytes)),
            Err(_) => Value::Null,
        },
    );
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Map};

    const DENSE: &str = include_str!("../fixtures/dense.json");
    const EMPTY: &str = include_str!("../fixtures/empty.json");
    const COMPACTED: &str = include_str!("../fixtures/compacted.json");

    fn parse(text: &str) -> Value {
        serde_json::from_str(text).expect("fixture parses")
    }

    /// Every format axis G04 names, declared supported. No version string:
    /// the reader's capabilities are facts the caller states, never a table
    /// this planner invents for some "target version".
    fn all_caps() -> Value {
        let mut caps = Map::new();
        for axis in AXES {
            caps.insert(axis.to_string(), Value::Bool(true));
        }
        Value::Object(caps)
    }

    fn request(snapshot: Value, target: Value) -> Value {
        json!({
            "snapshot": snapshot,
            "source": { "rootIdentity": "root-synthetic-a", "space": "space-a" },
            "destination": { "rootIdentity": "root-synthetic-b", "space": "space-b" },
            "target": target,
        })
    }

    fn plan_of(request: &Value) -> Value {
        dispatch("precheck", request).expect("a well-formed request yields a plan")
    }

    // ------------------------------- integration review: content binding
    /// Same shape, same counts, different change ids: a binding made of
    /// counts alone cannot tell these two sources apart, so the content tag
    /// must. Both snapshots verify and every count agrees.
    #[test]
    fn a_source_with_equal_counts_but_different_content_is_a_different_source() {
        let other = parse(&DENSE.replace("ch-0002", "ch-9002"));
        let first = request(parse(DENSE), all_caps());
        let plan = plan_of(&first);
        let counts = ["lastSlot", "history", "records", "conflicts", "receipts"];
        let mut again = request(other, all_caps());
        again["plan"] = plan.clone();
        let revalidated = plan_of(&again);
        for count in counts {
            assert_eq!(
                revalidated["sourceBinding"][count], plan["sourceBinding"][count],
                "{count} is unchanged, which is exactly why counts are not enough"
            );
        }
        assert_ne!(
            revalidated["sourceBinding"]["contentTag"],
            plan["sourceBinding"]["contentTag"]
        );
        assert_eq!(revalidated["status"], json!("blocked"));
        assert_eq!(
            revalidated["blockers"],
            json!(["precheck/source-binding-changed-since-the-plan"])
        );
    }

    /// The content tag is an opaque identity over the whole verified
    /// snapshot, not a path and not stored content.
    #[test]
    fn the_content_tag_is_an_opaque_tag_over_the_whole_verified_snapshot() {
        let plan = plan_of(&request(parse(DENSE), all_caps()));
        let tag = plan["sourceBinding"]["contentTag"]
            .as_str()
            .expect("content tag is a string");
        assert_eq!(tag.len(), 64, "sha256 hex of the serialised snapshot");
        assert!(tag.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(
            tag,
            crate::snapshot::sha256(&serde_json::to_vec(&parse(DENSE)).expect("serialises"))
        );
    }

    /// A migration that kept its source but changed where it writes is not
    /// the migration that was checked.
    #[test]
    fn a_destination_that_changed_since_the_plan_is_blocked() {
        let first = request(parse(DENSE), all_caps());
        let mut again = first.clone();
        again["plan"] = plan_of(&first);
        again["destination"] = json!({ "rootIdentity": "root-synthetic-c", "space": "space-c" });
        let revalidated = plan_of(&again);
        assert_eq!(revalidated["status"], json!("blocked"));
        assert_eq!(
            revalidated["blockers"],
            json!(["precheck/destination-changed-since-the-plan"])
        );
        assert_eq!(revalidated["writeAuthorized"], json!(false));
    }

    /// Migrating a store onto itself is an in-place write, which this plan
    /// never authorises.
    #[test]
    fn a_destination_equal_to_the_source_is_blocked() {
        let mut same = request(parse(DENSE), all_caps());
        same["destination"] = same["source"].clone();
        let plan = plan_of(&same);
        assert_eq!(plan["status"], json!("blocked"));
        assert_eq!(
            plan["blockers"],
            json!(["precheck/destination-is-not-distinct"])
        );
        assert_eq!(plan["writeAuthorized"], json!(false));
    }

    /// Cancellation lives in the stored plan too: dropping the flag on the
    /// retry must not silently resume a cancelled check.
    #[test]
    fn a_stored_cancelled_plan_cannot_silently_resume() {
        let first = request(parse(DENSE), all_caps());
        let mut cancelled = first.clone();
        cancelled["plan"] = plan_of(&first);
        cancelled["cancelled"] = json!(true);
        let stored = plan_of(&cancelled);
        assert_eq!(stored["cancelled"], json!(true));

        let mut resumed = first.clone();
        resumed["plan"] = stored; // no `cancelled` flag on this request
        let plan = plan_of(&resumed);
        assert_eq!(plan["status"], json!("blocked"));
        assert_eq!(plan["blockers"], json!(["precheck/cancelled"]));
        assert_eq!(plan["writeAuthorized"], json!(false));
    }

    // ------------------------------------------------------------- G04-N
    /// Capabilities that explicitly cover every observed axis: a versioned
    /// plan comes back, carrying the verified source binding and the backup
    /// and switch-over conditions a real migration would still need.
    #[test]
    fn g04_n_explicit_full_capabilities_yield_a_ready_plan() {
        let plan = plan_of(&request(parse(DENSE), all_caps()));
        assert_eq!(plan["op"], json!("precheck"));
        assert_eq!(plan["planVersion"], json!(1));
        assert_eq!(plan["status"], json!("ready"));
        assert_eq!(plan["blockers"], json!([]));
        assert_eq!(plan["backupRequired"], json!(true));
        assert_eq!(plan["exclusivityRequired"], json!(true));
        // A plan is never an execution approval (G04 transitions).
        assert_eq!(plan["writeAuthorized"], json!(false));
        assert!(!plan["steps"].as_array().expect("steps").is_empty());
    }

    /// The binding is not a path string: it names the verified root identity,
    /// the active checkpoint, the last slot and the content binding.
    #[test]
    fn g04_n_source_binding_covers_identity_checkpoint_and_content() {
        let plan = plan_of(&request(parse(COMPACTED), all_caps()));
        let binding = &plan["sourceBinding"];
        assert_eq!(binding["rootIdentity"], json!("root-synthetic-a"));
        assert_eq!(binding["space"], json!("space-a"));
        assert_eq!(binding["schemaVersion"], json!(1));
        assert_eq!(binding["checkpoint"], json!(5));
        assert_eq!(binding["lastSlot"], json!(7));
        assert_eq!(binding["history"], json!(7));
        assert_eq!(binding["digestsVerified"], json!(5));
        assert_eq!(
            plan["destination"]["rootIdentity"],
            json!("root-synthetic-b")
        );
    }

    /// Observed axes are reported for the whole fixed vocabulary, and disk
    /// space is returned as undetermined rather than estimated (G04 I/O).
    #[test]
    fn g04_n_reports_every_axis_and_refuses_to_estimate_capacity() {
        let plan = plan_of(&request(parse(DENSE), all_caps()));
        let observed = plan["observedAxes"].as_object().expect("axes object");
        let mut names: Vec<&str> = observed.keys().map(String::as_str).collect();
        names.sort_unstable();
        assert_eq!(names, AXES.to_vec());
        assert_eq!(plan["observedAxes"]["checkpoint"], json!("absent"));
        assert_eq!(plan["observedAxes"]["journalLayout"], json!("unobserved"));
        assert_eq!(plan["estimatedBytes"], Value::Null);
        assert_eq!(plan["measuredBytes"], json!(2156));
    }

    /// No body, no digest and no id of any record leaves the planner.
    #[test]
    fn g04_n_the_plan_echoes_no_stored_content() {
        let plan = plan_of(&request(parse(DENSE), all_caps()));
        let text = serde_json::to_string(&plan).expect("plan serialises");
        for leak in ["body", "\"digest\"", "ch-0002", "data"] {
            assert!(!text.contains(leak), "plan must not carry {leak}");
        }
    }

    // ------------------------------------------------------------- G04-B
    /// An empty source with no capability information: emptiness is not
    /// evidence of compatibility, so the plan is blocked as undetermined.
    #[test]
    fn g04_b_empty_source_without_capabilities_is_blocked_not_assumed() {
        let plan = plan_of(&request(parse(EMPTY), Value::Null));
        assert_eq!(plan["status"], json!("blocked"));
        assert_eq!(
            plan["blockers"],
            json!(["precheck/target-capabilities-undeclared"])
        );
        assert_eq!(plan["writeAuthorized"], json!(false));
        // Still read-only facts about the source, reported honestly.
        assert_eq!(plan["sourceBinding"]["lastSlot"], json!(0));
        for axis in AXES {
            assert_eq!(plan["targetSupport"][axis], json!("undeclared"));
        }
    }

    /// A declared axis that is missing from the capability facts is
    /// undetermined, never "probably fine".
    #[test]
    fn g04_b_a_missing_axis_blocks_as_undetermined() {
        let mut caps = all_caps();
        caps.as_object_mut().expect("caps").remove("unknownFields");
        let plan = plan_of(&request(parse(DENSE), caps));
        assert_eq!(plan["status"], json!("blocked"));
        assert_eq!(plan["targetSupport"]["unknownFields"], json!("undeclared"));
        assert_eq!(
            plan["blockers"],
            json!(["precheck/unknown-field-preservation-unproven"])
        );
    }

    /// An axis the source uses and the target denies is a distinct, named
    /// reader-format mismatch (G04 errors).
    #[test]
    fn g04_b_a_denied_observed_axis_is_a_reader_mismatch() {
        let mut caps = all_caps();
        caps["conflicts"] = json!(false);
        let plan = plan_of(&request(parse(DENSE), caps));
        assert_eq!(plan["status"], json!("blocked"));
        assert_eq!(plan["targetSupport"]["conflicts"], json!("unsupported"));
        assert_eq!(plan["blockers"], json!(["precheck/reader-format-mismatch"]));
    }

    /// A version label is not capability evidence and no support table is
    /// derived from it.
    #[test]
    fn g04_b_a_target_version_label_is_not_capability_evidence() {
        let plan = dispatch(
            "precheck",
            &request(parse(DENSE), json!({ "version": "1.2" })),
        );
        assert_eq!(plan, Err("precheck/target-capabilities-malformed"));
    }

    // ------------------------------------------------------------- G04-X
    /// Revalidation at migration start against a source that gained a commit:
    /// the stale plan loses its standing instead of authorising a write.
    #[test]
    fn g04_x_a_source_that_changed_since_the_plan_is_blocked() {
        let before = request(parse(EMPTY), all_caps());
        let plan = plan_of(&before);
        assert_eq!(plan["status"], json!("ready"));

        let mut again = request(parse(DENSE), all_caps());
        again["plan"] = plan;
        let revalidated = plan_of(&again);
        assert_eq!(revalidated["status"], json!("blocked"));
        assert_eq!(
            revalidated["blockers"],
            json!(["precheck/source-binding-changed-since-the-plan"])
        );
        assert_eq!(revalidated["writeAuthorized"], json!(false));
    }

    /// An unchanged source revalidates, and the answer is still only a plan.
    #[test]
    fn g04_x_an_unchanged_source_revalidates_without_authorising_a_write() {
        let first = request(parse(DENSE), all_caps());
        let plan = plan_of(&first);
        let mut again = first.clone();
        again["plan"] = plan.clone();
        let revalidated = plan_of(&again);
        assert_eq!(revalidated["status"], json!("ready"));
        assert_eq!(revalidated["revalidated"], json!(true));
        assert_eq!(revalidated["sourceBinding"], plan["sourceBinding"]);
        assert_eq!(revalidated["writeAuthorized"], json!(false));
    }

    /// Same logical state, different physical layout: the binding is bound to
    /// the checkpoint too, so compaction between check and start blocks.
    #[test]
    fn g04_x_compaction_between_check_and_start_blocks() {
        let mut again = request(parse(COMPACTED), all_caps());
        again["plan"] = plan_of(&request(parse(DENSE), all_caps()));
        let revalidated = plan_of(&again);
        assert_eq!(revalidated["status"], json!("blocked"));
        assert_eq!(
            revalidated["blockers"],
            json!(["precheck/source-binding-changed-since-the-plan"])
        );
    }

    // ------------------------------------------------------------- G04-R
    /// A cancelled check carries no authority to start, on resume or ever.
    #[test]
    fn g04_r_a_cancelled_plan_grants_no_start() {
        let mut resumed = request(parse(DENSE), all_caps());
        resumed["plan"] = plan_of(&request(parse(DENSE), all_caps()));
        resumed["cancelled"] = json!(true);
        let plan = plan_of(&resumed);
        assert_eq!(plan["status"], json!("blocked"));
        assert_eq!(plan["blockers"], json!(["precheck/cancelled"]));
        assert_eq!(plan["writeAuthorized"], json!(false));
    }

    /// Resume re-checks the target capabilities too; a stored plan is never
    /// assumed to still describe the current reader.
    #[test]
    fn g04_r_capabilities_that_changed_since_the_plan_block_the_resume() {
        let mut caps = all_caps();
        let stored = plan_of(&request(parse(DENSE), caps.clone()));
        caps["delta"] = json!(false);
        let mut resumed = request(parse(DENSE), caps);
        resumed["plan"] = stored;
        let plan = plan_of(&resumed);
        assert_eq!(plan["status"], json!("blocked"));
        let blockers = plan["blockers"].as_array().expect("blockers");
        assert!(
            blockers.contains(&json!(
                "precheck/target-capabilities-changed-since-the-plan"
            )),
            "got {blockers:?}"
        );
    }

    /// A stored plan of another version is re-derived, not trusted.
    #[test]
    fn g04_r_a_stored_plan_of_an_unknown_version_is_rejected() {
        let mut resumed = request(parse(DENSE), all_caps());
        let mut stored = plan_of(&request(parse(DENSE), all_caps()));
        stored["planVersion"] = json!(2);
        resumed["plan"] = stored;
        assert_eq!(
            dispatch("precheck", &resumed),
            Err("precheck/stored-plan-version-unsupported")
        );
    }

    // ------------------------------------------------- read-only invariants
    /// The snapshot is validated by the existing verifier; its error is
    /// surfaced unchanged, never re-judged here.
    #[test]
    fn an_invalid_snapshot_fails_with_the_existing_verifier_error() {
        let mut broken = parse(DENSE);
        broken["slots"] = json!(7);
        assert_eq!(
            dispatch("precheck", &request(broken, all_caps())),
            Err("snapshot/slot-count-does-not-cover-the-history")
        );
    }

    /// Checks the verifier skipped are not counted as proof of anything.
    #[test]
    fn skipped_body_digest_checks_block_the_plan() {
        let mut source = parse(DENSE);
        source["records"][0]["body"] = json!({ "weight": 1.5 });
        let plan = plan_of(&request(source, all_caps()));
        assert_eq!(plan["status"], json!("blocked"));
        assert_eq!(plan["sourceBinding"]["digestsSkipped"], json!(1));
        assert_eq!(
            plan["blockers"],
            json!(["precheck/body-digest-checks-were-skipped"])
        );
    }

    /// Identity facts are required; a path string does not stand in for one.
    #[test]
    fn a_missing_source_or_destination_identity_is_malformed() {
        let mut no_identity = request(parse(DENSE), all_caps());
        no_identity["source"] = json!({ "path": "/tmp/store", "space": "space-a" });
        assert_eq!(
            dispatch("precheck", &no_identity),
            Err("precheck/source-malformed")
        );
        let mut no_destination = request(parse(DENSE), all_caps());
        no_destination["destination"] = json!({ "rootIdentity": "" , "space": "space-b" });
        assert_eq!(
            dispatch("precheck", &no_destination),
            Err("precheck/destination-malformed")
        );
    }

    /// Unknown ops and unknown request fields stop before any work.
    #[test]
    fn unknown_ops_and_unknown_request_fields_are_refused() {
        assert_eq!(
            dispatch("migrate", &request(parse(DENSE), all_caps())),
            Err("precheck/unsupported-op")
        );
        let mut extra = request(parse(DENSE), all_caps());
        extra["apply"] = json!(true);
        assert_eq!(
            dispatch("precheck", &extra),
            Err("precheck/malformed-request")
        );
    }
}
