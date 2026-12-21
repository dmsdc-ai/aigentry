//! Local, pure evaluation of the I04–I07 gate contracts for the internal
//! `audit` operator (opt-in runtime; no IO, no clock, no network, no unsafe).
//!
//! `dispatch("audit", &payload)` selects a section evaluator by
//! `payload.section` (`"I04"`..`"I07"`) and returns a JSON report, or a static
//! error code. Every output is derived from the payload — nothing is cached,
//! defaulted to a success value, or hardcoded.
//!
//! Error codes: `unsupported_op`, `missing_section`, `unsupported_section`,
//! `empty_required`, `empty_candidate`, `invalid_observed`, `invalid_status`,
//! `invalid_direction`, `invalid_samples`, `invalid_sample`, `invalid_records`,
//! `empty_targets`, `invalid_target`.
//!
//! Runnable payload examples for each section are in `Evidence.md`.

use serde_json::{json, Map, Value};

/// Internal operator entry point. Pure function of `(op, payload)`.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    match op {
        "audit" => audit(payload),
        _ => Err("unsupported_op"),
    }
}

fn audit(payload: &Value) -> Result<Value, &'static str> {
    match payload.get("section").and_then(Value::as_str) {
        None => Err("missing_section"),
        Some("I04") => audit_i04(payload),
        Some("I05") => audit_i05(payload),
        Some("I06") => audit_i06(payload),
        Some("I07") => audit_i07(payload),
        Some(_) => Err("unsupported_section"),
    }
}

// ---------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------

/// A list of identifiers, parsed strictly: a non-array, a non-string member or
/// a blank/whitespace-only member is an error rather than something quietly
/// dropped or kept as an id nothing can ever match. Absent stays absent.
///
/// This replaces the former lenient `str_list`, which used `filter_map(as_str)`
/// and so dropped malformed members without a word. Every remaining caller in
/// this module decides whether something is *covered*, where a quietly shorter
/// list is exactly the wrong answer, so the lenient helper had no remaining use
/// and was removed with it.
fn strict_str_list(v: Option<&Value>, err: &'static str) -> Result<Vec<String>, &'static str> {
    match v {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(a)) => {
            let mut out = Vec::with_capacity(a.len());
            for item in a {
                let s = item.as_str().ok_or(err)?;
                if s.trim().is_empty() {
                    return Err(err);
                }
                out.push(s.to_string());
            }
            Ok(out)
        }
        Some(_) => Err(err),
    }
}

/// A required non-blank string field.
fn strict_str<'a>(v: Option<&'a Value>, err: &'static str) -> Result<&'a str, &'static str> {
    let s = v.and_then(Value::as_str).ok_or(err)?;
    if s.trim().is_empty() {
        return Err(err);
    }
    Ok(s)
}

fn dedup(items: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for i in items {
        if !out.contains(&i) {
            out.push(i);
        }
    }
    out
}

fn obj_or_empty(v: Option<&Value>) -> Map<String, Value> {
    v.and_then(Value::as_object).cloned().unwrap_or_default()
}

// ---------------------------------------------------------------------------
// I04 — CI and runner reachability
// ---------------------------------------------------------------------------

const EXECUTED_STATUSES: [&str; 2] = ["passed", "failed"];
const KNOWN_STATUSES: [&str; 5] = ["passed", "failed", "skipped", "cancelled", "runner_lost"];

fn audit_i04(p: &Value) -> Result<Value, &'static str> {
    let candidate = p.get("candidate").and_then(Value::as_str).unwrap_or("");
    if candidate.is_empty() {
        return Err("empty_candidate");
    }
    // Strict: a blank or non-string required id is refused. Dropping it would
    // shrink the required set silently, and keeping a blank one would add an id
    // no observation can ever match — both report coverage that is not real.
    let required = dedup(strict_str_list(p.get("required"), "invalid_required")?);
    if required.is_empty() {
        return Err("empty_required");
    }

    let observed = match p.get("observed") {
        None => Vec::new(),
        Some(Value::Array(a)) => a.clone(),
        Some(_) => return Err("invalid_observed"),
    };

    // Split observations by candidate fingerprint; foreign results never count.
    let mut matched: Vec<(String, String)> = Vec::new(); // (id, status)
    let mut mismatched: Vec<Value> = Vec::new();
    for e in &observed {
        // Each field is required and non-blank: a row that does not say which
        // case, on which candidate, with which outcome is not an observation.
        let id = strict_str(e.get("id"), "invalid_observed")?;
        let fp = strict_str(e.get("candidate"), "invalid_observed")?;
        let status = strict_str(e.get("status"), "invalid_observed")?;
        if !KNOWN_STATUSES.contains(&status) {
            return Err("invalid_status");
        }
        if fp == candidate {
            matched.push((id.to_string(), status.to_string()));
        } else {
            mismatched.push(json!({"id": id, "candidate": fp, "status": status}));
        }
    }

    let (mut found, mut executed, mut passed) = (vec![], vec![], vec![]);
    let (mut failed, mut skipped, mut unverified, mut missing) = (vec![], vec![], vec![], vec![]);
    let mut retries = Map::new();

    for id in &required {
        let obs: Vec<&str> = matched
            .iter()
            .filter(|(oid, _)| oid == id)
            .map(|(_, s)| s.as_str())
            .collect();
        if obs.is_empty() {
            missing.push(id.clone());
            continue;
        }
        found.push(id.clone());
        if obs.len() > 1 {
            retries.insert(id.clone(), json!(obs.len()));
        }
        if obs.iter().any(|s| EXECUTED_STATUSES.contains(s)) {
            executed.push(id.clone());
        }
        // A retry of the same ID can never cover a different required ID, and
        // the worst observed outcome for an ID wins.
        if obs.contains(&"failed") {
            failed.push(id.clone());
        } else if obs.contains(&"passed") {
            passed.push(id.clone());
        } else if obs.contains(&"skipped") {
            skipped.push(id.clone());
        } else {
            unverified.push(id.clone()); // cancelled / runner_lost
        }
    }

    // Legacy discovery patterns vs. actually collected files.
    let discovered = strict_str_list(p.get("discovered"), "invalid_discovered")?;
    let collected = strict_str_list(p.get("collected"), "invalid_collected")?;
    // Registration is what the runner would actually pick up. When a
    // registration list is supplied, a required id absent from it did not run
    // here, whatever a result row claims; when none is supplied, nothing is
    // claimed either way.
    let unregistered: Vec<String> = if discovered.is_empty() {
        Vec::new()
    } else {
        required
            .iter()
            .filter(|r| !discovered.contains(r))
            .cloned()
            .collect()
    };
    let stale_discovered: Vec<String> = discovered
        .iter()
        .filter(|d| !required.contains(d))
        .cloned()
        .collect();
    let uncollected: Vec<String> = discovered
        .iter()
        .filter(|d| required.contains(d) && !collected.contains(d))
        .cloned()
        .collect();

    let mut reasons: Vec<&str> = Vec::new();
    if !missing.is_empty() {
        reasons.push("required_missing");
    }
    if !failed.is_empty() {
        reasons.push("required_failed");
    }
    if !skipped.is_empty() {
        reasons.push("required_skipped");
    }
    if !unverified.is_empty() {
        reasons.push("required_unverified");
    }
    if !mismatched.is_empty() {
        reasons.push("candidate_fingerprint_mismatch");
    }
    if !uncollected.is_empty() {
        reasons.push("required_uncollected");
    }
    if !unregistered.is_empty() {
        reasons.push("required_unregistered");
    }

    // The verdict follows the reasons. Previously it was decided from
    // missing/failed/skipped/unverified alone, so a required case that was
    // discovered but never collected — or never registered, or only ever
    // observed on another candidate — could still read as `pass` because a
    // passing row existed for its id. Any reason at all now holds.
    let verdict = if !failed.is_empty() {
        "fail"
    } else if reasons.is_empty() {
        "pass"
    } else {
        "hold"
    };

    Ok(json!({
        "section": "I04",
        "candidate": candidate,
        "required_count": required.len(),
        "expected": required,
        "found": found,
        "executed": executed,
        "passed": passed,
        "failed": failed,
        "skipped": skipped,
        "missing": missing,
        "unverified": unverified,
        "mismatched_candidate": mismatched,
        "retries": Value::Object(retries),
        "stale_discovered": stale_discovered,
        "uncollected": uncollected,
        "unregistered": unregistered,
        "reasons": reasons,
        "verdict": verdict,
    }))
}

// ---------------------------------------------------------------------------
// I05 — performance comparison
// ---------------------------------------------------------------------------

struct SampleSet {
    keys: Vec<String>,
    values: Vec<f64>,
    cancelled: usize,
}

fn read_samples(side: Option<&Value>) -> Result<SampleSet, &'static str> {
    let mut keys = Vec::new();
    let mut values = Vec::new();
    match side.and_then(|s| s.get("samples")) {
        None => {}
        Some(Value::Object(o)) => {
            for (k, v) in o {
                let arr = v.as_array().ok_or("invalid_samples")?;
                keys.push(k.clone());
                for x in arr {
                    values.push(x.as_f64().ok_or("invalid_sample")?);
                }
            }
        }
        Some(_) => return Err("invalid_samples"),
    }
    let mut cancelled = 0usize;
    if let Some(Value::Object(o)) = side.and_then(|s| s.get("cancelled")) {
        for (_k, v) in o {
            cancelled += v.as_array().map(|a| a.len()).unwrap_or(0);
        }
    }
    keys.sort();
    Ok(SampleSet {
        keys,
        values,
        cancelled,
    })
}

fn median(values: &[f64]) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    let mut v = values.to_vec();
    v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let n = v.len();
    Some(if n % 2 == 1 {
        v[n / 2]
    } else {
        (v[n / 2 - 1] + v[n / 2]) / 2.0
    })
}

fn p95(values: &[f64]) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    let mut v = values.to_vec();
    v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let rank = ((0.95 * v.len() as f64).ceil() as usize).max(1) - 1;
    Some(v[rank])
}

fn side_report(s: &SampleSet, state: &str) -> Value {
    json!({
        "count": s.values.len(),
        "keys": s.keys,
        "median": median(&s.values),
        "p95": p95(&s.values),
        "cancelled_samples": s.cancelled,
        "state": state,
    })
}

fn audit_i05(p: &Value) -> Result<Value, &'static str> {
    let direction = match p.get("direction").and_then(Value::as_str) {
        Some(d @ ("decrease" | "increase")) => d,
        _ => return Err("invalid_direction"),
    };
    let base = read_samples(p.get("baseline"))?;
    let cand = read_samples(p.get("candidate"))?;

    let base_median = median(&base.values);
    let cand_median = median(&cand.values);
    let baseline_state = match base_median {
        None => "unknown",
        Some(0.0) => "zero",
        Some(_) => "ok",
    };
    let candidate_state = if cand_median.is_none() {
        "unknown"
    } else {
        "ok"
    };

    let comparable = !base.keys.is_empty() && base.keys == cand.keys;
    let baseline_only: Vec<String> = base
        .keys
        .iter()
        .filter(|k| !cand.keys.contains(k))
        .cloned()
        .collect();
    let candidate_only: Vec<String> = cand
        .keys
        .iter()
        .filter(|k| !base.keys.contains(k))
        .cloned()
        .collect();

    // Protected semantic results must be identical; a faster run that drops one
    // of them is a functional regression, not a performance win.
    let pb = obj_or_empty(p.pointer("/baseline/protected"));
    let pc = obj_or_empty(p.pointer("/candidate/protected"));
    let mut protected_violations: Vec<Value> = Vec::new();
    for (k, bv) in pb {
        let cv = pc.get(&k).cloned().unwrap_or(Value::Null);
        if cv != bv {
            protected_violations.push(json!({"key": k, "baseline": bv, "candidate": cv}));
        }
    }

    // Never substitute a denominator: an unknown or zero baseline stays unknown.
    let improvement: Option<f64> = match (comparable, baseline_state, base_median, cand_median) {
        (true, "ok", Some(b), Some(c)) => Some(if direction == "decrease" {
            (b - c) / b
        } else {
            (c - b) / b
        }),
        _ => None,
    };

    let mut reasons: Vec<&str> = Vec::new();
    if !comparable {
        reasons.push("sample_key_mismatch");
    }
    if baseline_state != "ok" {
        reasons.push("baseline_zero_or_unknown");
    }
    if candidate_state != "ok" {
        reasons.push("candidate_samples_unknown");
    }
    if !protected_violations.is_empty() {
        reasons.push("protected_result_changed");
    }

    let verdict = if !protected_violations.is_empty() {
        "functional_regression"
    } else {
        match improvement {
            None => "hold",
            Some(i) if i > 0.0 => "pass",
            Some(_) => "no_improvement",
        }
    };

    // The 86% development rule applies only to the pre-selected primary metric.
    let metric = p.get("metric").and_then(Value::as_str).unwrap_or("");
    let primary = p
        .get("primary_metric")
        .and_then(Value::as_str)
        .unwrap_or("");
    let meets_rule: Value = match improvement {
        Some(i) if !metric.is_empty() && metric == primary => json!(i >= 0.86),
        _ => Value::Null,
    };

    Ok(json!({
        "section": "I05",
        "metric": metric,
        "unit_direction": direction,
        "comparable": comparable,
        "baseline": side_report(&base, baseline_state),
        "candidate": side_report(&cand, candidate_state),
        "baseline_state": baseline_state,
        "baseline_only_keys": baseline_only,
        "candidate_only_keys": candidate_only,
        "improvement": improvement,
        "meets_development_rule": meets_rule,
        "protected_violations": protected_violations,
        "performance_success": verdict == "pass",
        "reasons": reasons,
        "verdict": verdict,
    }))
}

// ---------------------------------------------------------------------------
// I06 — operational state and model usage
// ---------------------------------------------------------------------------

const TOKEN_FIELDS: [&str; 4] = [
    "input_tokens",
    "cache_tokens",
    "output_tokens",
    "reasoning_tokens",
];

fn audit_i06(p: &Value) -> Result<Value, &'static str> {
    let records = match p.get("records") {
        None => Vec::new(),
        Some(Value::Array(a)) => a.clone(),
        Some(_) => return Err("invalid_records"),
    };

    let mut providers: Map<String, Value> = Map::new();
    let mut seen_records: Vec<String> = Vec::new();
    let mut attempts: Vec<String> = Vec::new();
    let mut known_cost: Map<String, Value> = Map::new();
    let (mut dup_records, mut incomplete, mut unknown_cost) = (0usize, 0usize, 0usize);

    for r in &records {
        let attempt = r.get("attempt").and_then(Value::as_str);
        let provider = r.get("provider").and_then(Value::as_str);
        let record_id = r.get("record_id").and_then(Value::as_str);
        let (attempt, provider, record_id) = match (attempt, provider, record_id) {
            (Some(a), Some(p), Some(i)) => (a, p, i),
            _ => {
                incomplete += 1; // excluded and flagged, never silently aggregated
                continue;
            }
        };
        if seen_records.contains(&record_id.to_string()) {
            dup_records += 1; // one provider usage record is counted once
            continue;
        }
        seen_records.push(record_id.to_string());
        if !attempts.contains(&attempt.to_string()) {
            attempts.push(attempt.to_string());
        }

        let entry = providers.entry(provider.to_string()).or_insert_with(|| {
            let mut m = Map::new();
            for f in TOKEN_FIELDS {
                m.insert(f.to_string(), Value::Null);
            }
            m.insert("records".into(), json!(0));
            m.insert("cost_state".into(), json!("unknown"));
            m.insert("attempts".into(), json!([]));
            Value::Object(m)
        });
        let e = entry.as_object_mut().expect("provider entry");
        let n = e["records"].as_u64().unwrap_or(0) + 1;
        e.insert("records".into(), json!(n));
        if let Some(list) = e["attempts"].as_array_mut() {
            if !list.contains(&json!(attempt)) {
                list.push(json!(attempt));
            }
        }
        for f in TOKEN_FIELDS {
            // A field the provider did not supply stays unknown (null), not 0.
            if let Some(v) = r.get(f).and_then(Value::as_i64) {
                let prev = e[f].as_i64().unwrap_or(0);
                e.insert(f.to_string(), json!(prev + v));
            }
        }
        match (
            r.pointer("/cost/amount").and_then(Value::as_f64),
            r.pointer("/cost/currency").and_then(Value::as_str),
        ) {
            (Some(amount), Some(cur)) => {
                // Different billing schemes are kept per currency, never summed.
                let acc = known_cost.get(cur).and_then(Value::as_f64).unwrap_or(0.0);
                known_cost.insert(cur.to_string(), json!(acc + amount));
                e.insert("cost_state".into(), json!("known"));
            }
            _ => {
                unknown_cost += 1;
                e.insert("cost_state".into(), json!("unknown"));
            }
        }
    }

    let mut verified_completions: Vec<String> = Vec::new();
    let mut seen_events: Vec<String> = Vec::new();
    let mut dup_events = 0usize;
    for ev in p.get("events").and_then(Value::as_array).unwrap_or(&vec![]) {
        let id = match ev.get("event_id").and_then(Value::as_str) {
            Some(i) => i.to_string(),
            None => continue,
        };
        if seen_events.contains(&id) {
            dup_events += 1;
            continue;
        }
        seen_events.push(id.clone());
        if ev.get("kind").and_then(Value::as_str) == Some("completion")
            && ev.get("verified").and_then(Value::as_bool) == Some(true)
        {
            verified_completions.push(id);
        }
    }

    let display_tokens: Value = match p.get("display").and_then(Value::as_array) {
        None => Value::Null,
        Some(a) => json!(a
            .iter()
            .filter_map(|d| d.get("tokens").and_then(Value::as_i64))
            .sum::<i64>()),
    };

    let currencies: Vec<String> = known_cost.keys().cloned().collect();
    // Three-valued, and not-observed is published as itself. An absent sink is
    // not a sink that wrote: `false` is the answer of somebody who looked, so
    // silence must not be allowed to borrow it. A value that is present but not
    // a boolean is nothing anybody can read, and is reported as not-observed
    // rather than as a successful write.
    let write_failed = match p.pointer("/sink/write_failed") {
        Some(Value::Bool(failed)) => Value::Bool(*failed),
        Some(_) | None => Value::Null,
    };

    Ok(json!({
        "section": "I06",
        "task": p.get("task").cloned().unwrap_or(Value::Null),
        "attempts": attempts.len(),
        "attempt_ids": attempts,
        "providers": providers,
        "counted_records": seen_records.len(),
        "duplicate_records_dropped": dup_records,
        "incomplete_records": incomplete,
        "verified_completion_contracts": verified_completions.len(),
        "duplicate_events_dropped": dup_events,
        "display_tokens": display_tokens,
        "display_tokens_are_billing": false,
        "cost": {
            "known": known_cost,
            "currencies": currencies,
            "unknown_count": unknown_cost,
            "complete": unknown_cost == 0,
        },
        // `observation_failed` has three values and no fourth. `true` is
        // "somebody looked and the sink failed to write"; `false` is "somebody
        // looked and it wrote"; `null` is **not observed** — nobody looked, or
        // what the sink said could not be read. `null` never means "the sink
        // wrote", and the first consumer of this field is obliged to branch on
        // the three values rather than on truthiness: in JavaScript a bare
        // `if (observation_failed)` and `!observation_failed` both read `null`
        // as a successful write, which is the very claim this field refuses to
        // make. Read it as `=== true` / `=== false` / `== null`.
        "observation_failed": write_failed,
        "task_state_changed": false,
        "reexecution_requested": false,
    }))
}

// ---------------------------------------------------------------------------
// I07 — release candidate assessment (never grants release approval)
// ---------------------------------------------------------------------------

/// Evidence a supported target must show as `"pass"`. Compatibility coverage is
/// observed separately (I07-CH) and never folded into these.
const TARGET_EVIDENCE: [&str; 3] = ["ci", "signature", "install"];

fn looks_prerelease(revision: &str) -> bool {
    match revision.split_once('-') {
        Some((core, tail)) => {
            !tail.is_empty()
                && core.split('.').count() == 3
                && core
                    .split('.')
                    .all(|x| !x.is_empty() && x.chars().all(|c| c.is_ascii_digit()))
        }
        None => false,
    }
}

/// A party supplying evidence about the candidate (independent review, recovery).
struct Party {
    role: String,
    status_ok: bool,
    candidate_linked: bool,
}

impl Party {
    fn read(v: Option<&Value>, expected_status: &str, revision: &str) -> Party {
        let field = |k: &str| v.and_then(|x| x.get(k)).and_then(Value::as_str);
        Party {
            role: field("role").unwrap_or("").to_string(),
            status_ok: field("status") == Some(expected_status),
            candidate_linked: field("candidate") == Some(revision),
        }
    }

    fn independent_of(&self, owner_role: &str) -> bool {
        !self.role.is_empty() && self.role != owner_role
    }
}

fn audit_i07(p: &Value) -> Result<Value, &'static str> {
    // A candidate with no revision is not a candidate. Defaulting it to "" let
    // every downstream check run against a nameless thing and still report a
    // compatibility range.
    let revision = strict_str(p.pointer("/candidate/revision"), "empty_revision")?.to_string();
    let revision = revision.as_str();
    let targets = match p.get("targets") {
        Some(Value::Array(a)) if !a.is_empty() => a.clone(),
        _ => return Err("empty_targets"),
    };

    let mut rejected: Vec<Value> = Vec::new();
    let mut hold_scope: Vec<String> = Vec::new();
    let mut unsupported: Vec<String> = Vec::new();
    let mut compatibility_claimed = true;
    // Two entries for one target are two different stories about it. Which one
    // is true is not something this operator can decide, so it holds.
    let mut seen_targets: Vec<String> = Vec::new();
    let mut duplicate_targets: Vec<String> = Vec::new();
    let mut target_evidence: Map<String, Value> = Map::new();

    for t in &targets {
        let name = strict_str(t.get("target"), "invalid_target")?.to_string();
        let fingerprint = json!({
            "support": t.get("support").cloned().unwrap_or(Value::Null),
            "declared_apps": t.get("declared_apps").cloned().unwrap_or(Value::Null),
            "present_files": t.get("present_files").cloned().unwrap_or(Value::Null),
            "digest_match": t.get("digest_match").cloned().unwrap_or(Value::Null),
            "evidence": t.get("evidence").cloned().unwrap_or(Value::Null),
        });
        if seen_targets.contains(&name) {
            if target_evidence.get(&name) != Some(&fingerprint)
                && !duplicate_targets.contains(&name)
            {
                duplicate_targets.push(name.clone());
            }
        } else {
            seen_targets.push(name.clone());
            target_evidence.insert(name.clone(), fingerprint);
        }
        let support = t
            .get("support")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        if support != "supported" {
            unsupported.push(name.clone());
            compatibility_claimed = false;
            continue;
        }

        // Strict: a malformed file list must not read as "no files declared",
        // which is exactly how a target with a missing app would slip through.
        // An *absent* or empty list stays legitimate — an app-less target is
        // not required to invent a file.
        let declared = strict_str_list(t.get("declared_apps"), "invalid_declared_apps")?;
        let present = strict_str_list(t.get("present_files"), "invalid_present_files")?;
        let missing_files: Vec<String> = declared
            .iter()
            .filter(|d| !present.contains(d))
            .cloned()
            .collect();
        let digest_match = t
            .get("digest_match")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let mut reject_reasons: Vec<&str> = Vec::new();
        if !missing_files.is_empty() {
            reject_reasons.push("missing_declared_files");
        }
        if !digest_match {
            reject_reasons.push("digest_mismatch");
        }
        if !reject_reasons.is_empty() {
            // A pass on another platform never offsets this target.
            rejected.push(json!({
                "target": name,
                "missing_files": missing_files,
                "digest_match": digest_match,
                "reasons": reject_reasons,
            }));
            continue;
        }

        let ev = obj_or_empty(t.get("evidence"));
        let incomplete: Vec<&str> = TARGET_EVIDENCE
            .iter()
            .filter(|k| ev.get(**k).and_then(Value::as_str).unwrap_or("unknown") != "pass")
            .copied()
            .collect();
        if ev.get("compatibility").and_then(Value::as_str) != Some("pass") {
            compatibility_claimed = false;
        }
        if !incomplete.is_empty() {
            hold_scope.push(name);
        }
    }

    let review = Party::read(p.get("independent_review"), "complete", revision);
    let recovery = Party::read(p.get("recovery"), "pass", revision);
    // The candidate owner (P10) cannot review itself, and the recovery test must
    // not come from the same role that produced the independent review.
    let review_role = review.role.as_str();
    let recovery_role = recovery.role.as_str();
    let review_complete = review.status_ok;
    let recovery_pass = recovery.status_ok;
    let review_linked = review.candidate_linked;
    let recovery_linked = recovery.candidate_linked;
    let review_independent = review.independent_of("P10");
    let recovery_independent = recovery.independent_of("P10") && recovery_role != review_role;

    let evidence_complete = rejected.is_empty()
        && hold_scope.is_empty()
        && unsupported.is_empty()
        && duplicate_targets.is_empty()
        && review_complete
        && review_independent
        && review_linked
        && recovery_pass
        && recovery_independent
        && recovery_linked;

    let mut reasons: Vec<&str> = Vec::new();
    if !rejected.is_empty() {
        reasons.push("target_rejected");
    }
    if !hold_scope.is_empty() {
        reasons.push("target_evidence_incomplete");
    }
    if !unsupported.is_empty() {
        reasons.push("unsupported_or_unknown_targets_present");
    }
    if !duplicate_targets.is_empty() {
        reasons.push("duplicate_target_conflicting_evidence");
    }
    if !review_complete {
        reasons.push("independent_review_incomplete");
    }
    if !review_independent {
        reasons.push("review_not_independent");
    }
    if !review_linked {
        reasons.push("review_not_linked_to_candidate");
    }
    if !recovery_pass {
        reasons.push("recovery_evidence_missing_or_failed");
    }
    if !recovery_independent {
        reasons.push("recovery_not_independent");
    }
    if !recovery_linked {
        reasons.push("recovery_not_linked_to_candidate");
    }
    // A compatibility claim is only *verified* when the evidence it stands on is
    // complete: an unknown signature policy, a rejected or duplicated target or
    // an incomplete evidence set leaves the range unverified however the
    // `compatibility` field itself reads. Claimed and verified are not the same
    // thing, and only the latter is reported.
    let compatibility_verified = compatibility_claimed
        && rejected.is_empty()
        && hold_scope.is_empty()
        && unsupported.is_empty()
        && duplicate_targets.is_empty();
    if !compatibility_verified {
        reasons.push("compatibility_unverified");
    }
    // Synthetic local evidence can never produce a release approval.
    let verdict = if rejected.is_empty() {
        reasons.push("synthetic_input_no_release_authority");
        "hold"
    } else {
        "rejected"
    };

    Ok(json!({
        "section": "I07",
        "candidate_revision": revision,
        "prerelease_string_accepted": looks_prerelease(revision),
        "compatibility_claimed": compatibility_claimed,
        "compatibility_verified": compatibility_verified,
        "evidence_complete": evidence_complete,
        "rejected_targets": rejected,
        "hold_scope": hold_scope,
        "unsupported_targets": unsupported,
        "duplicate_targets": duplicate_targets,
        "unsupported_targets_counted_as_pass": false,
        "review": {
            "role": review_role,
            "complete": review_complete,
            "independent": review_independent,
            "candidate_linked": review_linked,
        },
        "recovery": {
            "role": recovery_role,
            "passed": recovery_pass,
            "independent": recovery_independent,
            "candidate_linked": recovery_linked,
        },
        "approval": false,
        "release_authority": "none",
        "deploy_actions": 0,
        "reasons": reasons,
        "verdict": verdict,
    }))
}

// ---------------------------------------------------------------------------
// Characterized baseline (kept for regression): counts trivial passes and
// ignores required-vs-observed set comparison. Not used by `dispatch`, and —
// now that this module is reachable from the runtime op table — not reachable
// from outside it either: it is compiled only for the tests that pin it.
// ---------------------------------------------------------------------------

/// Observable pre-change behaviour used to characterize this module.
#[cfg(test)]
fn naive_dispatch(payload: &Value) -> Result<Value, &'static str> {
    let section = payload.get("section").and_then(Value::as_str).unwrap_or("");
    match section {
        "I04" => {
            let passed = payload
                .get("observed")
                .and_then(Value::as_array)
                .map(|o| {
                    o.iter()
                        .filter(|e| e.get("status").and_then(Value::as_str) == Some("passed"))
                        .count()
                })
                .unwrap_or(0);
            Ok(json!({
                "section": "I04",
                "passed_count": passed,
                "verdict": if passed > 0 { "pass" } else { "hold" },
            }))
        }
        "I05" => {
            let base = naive_mean(payload.pointer("/baseline/samples"));
            let cand = naive_mean(payload.pointer("/candidate/samples"));
            let denom = if base == 0.0 { 1.0 } else { base };
            Ok(json!({
                "section": "I05",
                "comparable": true,
                "improvement": (base - cand) / denom,
                "verdict": if cand < base { "pass" } else { "hold" },
            }))
        }
        "I06" => {
            let records = payload
                .get("records")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let mut total = 0.0f64;
            for r in &records {
                total += r
                    .pointer("/cost/amount")
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0);
            }
            Ok(json!({
                "section": "I06",
                "records": records.len(),
                "cost_total": total,
                "cost_unknown_count": 0,
            }))
        }
        "I07" => Ok(json!({
            "section": "I07",
            "verdict": "approved",
            "approval": true,
        })),
        _ => Err("unsupported_section"),
    }
}

#[cfg(test)]
fn naive_mean(v: Option<&Value>) -> f64 {
    let obj = match v.and_then(Value::as_object) {
        Some(o) => o,
        None => return 0.0,
    };
    let mut n = 0usize;
    let mut sum = 0.0f64;
    for (_k, val) in obj {
        for x in val.as_array().cloned().unwrap_or_default() {
            if let Some(f) = x.as_f64() {
                sum += f;
                n += 1;
            }
        }
    }
    if n == 0 {
        0.0
    } else {
        sum / n as f64
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn audit(p: Value) -> Value {
        dispatch("audit", &p).expect("audit ok")
    }
    fn err(p: Value) -> &'static str {
        dispatch("audit", &p).expect_err("audit err")
    }
    fn ids(v: &Value, key: &str) -> Vec<String> {
        v.get(key)
            .and_then(Value::as_array)
            .unwrap_or_else(|| panic!("missing key {key} in {v}"))
            .iter()
            .map(|x| x.as_str().unwrap_or("?").to_string())
            .collect()
    }

    // --- payload builders -------------------------------------------------

    fn i04_payload(observed: Value) -> Value {
        json!({
            "section": "I04",
            "candidate": "fp-a",
            "required": ["I01-N", "I02-N", "I03-N"],
            "observed": observed,
        })
    }

    fn i05_payload(base: Value, cand: Value) -> Value {
        json!({
            "section": "I05",
            "metric": "duration_ms",
            "primary_metric": "duration_ms",
            "direction": "decrease",
            "baseline": base,
            "candidate": cand,
        })
    }

    // --- CH: characterize the naive baseline ------------------------------

    #[test]
    fn ch_i04_baseline_counts_trivial_passes() {
        let p = i04_payload(json!([
            {"id": "I01-N", "candidate": "fp-a", "status": "passed", "shard": "s1"},
            {"id": "I01-N", "candidate": "fp-a", "status": "passed", "shard": "s2"},
            {"id": "I02-N", "candidate": "fp-OTHER", "status": "passed", "shard": "s1"},
            {"id": "I03-N", "candidate": "fp-a", "status": "skipped", "shard": "s2"}
        ]));
        let got = naive_dispatch(&p).unwrap();
        assert_eq!(got["verdict"], "pass", "baseline declares pass");
        assert_eq!(got["passed_count"], 3);
    }

    #[test]
    fn ch_i06_baseline_reports_missing_cost_as_zero() {
        let p = json!({
            "section": "I06",
            "records": [
                {"attempt": "a1", "provider": "x", "record_id": "r1", "cost": {"amount": 1.5, "currency": "USD"}},
                {"attempt": "a1", "provider": "x", "record_id": "r2"}
            ]
        });
        let got = naive_dispatch(&p).unwrap();
        assert_eq!(got["cost_unknown_count"], 0);
        assert_eq!(got["cost_total"].as_f64().unwrap(), 1.5);
    }

    #[test]
    fn ch_i07_baseline_approves_without_evidence() {
        let got = naive_dispatch(&json!({"section": "I07"})).unwrap();
        assert_eq!(got["approval"], true);
    }

    // --- dispatch surface -------------------------------------------------

    #[test]
    fn c01_unsupported_op_is_rejected() {
        assert_eq!(dispatch("release", &json!({})), Err("unsupported_op"));
    }

    #[test]
    fn c02_unsupported_section_is_rejected() {
        assert_eq!(err(json!({"section": "Z99"})), "unsupported_section");
        assert_eq!(err(json!({})), "missing_section");
    }

    // --- I04 --------------------------------------------------------------

    #[test]
    fn i04_ch_distinguishes_discovered_stale_from_uncollected() {
        let p = json!({
            "section": "I04",
            "candidate": "fp-a",
            "required": ["I01-N"],
            "discovered": ["I01-N", "LEGACY-7"],
            "collected": ["I01-N"],
            "observed": [{"id": "I01-N", "candidate": "fp-a", "status": "passed", "shard": "s1"}]
        });
        let got = audit(p);
        assert_eq!(ids(&got, "stale_discovered"), vec!["LEGACY-7"]);
        assert_eq!(ids(&got, "uncollected"), Vec::<String>::new());
    }

    #[test]
    fn i04_n_two_shards_cover_required_on_one_candidate() {
        let got = audit(i04_payload(json!([
            {"id": "I01-N", "candidate": "fp-a", "status": "passed", "shard": "s1"},
            {"id": "I02-N", "candidate": "fp-a", "status": "passed", "shard": "s2"},
            {"id": "I03-N", "candidate": "fp-a", "status": "passed", "shard": "s2"}
        ])));
        assert_eq!(got["verdict"], "pass");
        assert_eq!(ids(&got, "missing"), Vec::<String>::new());
        assert_eq!(got["candidate"], "fp-a");
    }

    #[test]
    fn i04_b_repeat_of_same_id_does_not_cover_other_required_ids() {
        let got = audit(i04_payload(json!([
            {"id": "I01-N", "candidate": "fp-a", "status": "passed", "shard": "s1"},
            {"id": "I01-N", "candidate": "fp-a", "status": "passed", "shard": "s2"},
            {"id": "I02-N", "candidate": "fp-a", "status": "passed", "shard": "s1"}
        ])));
        assert_eq!(got["verdict"], "hold");
        assert_eq!(ids(&got, "missing"), vec!["I03-N"]);
        assert_eq!(got["retries"]["I01-N"], 2);
    }

    #[test]
    fn i04_x_one_unregistered_required_case_holds_despite_all_green() {
        let got = audit(i04_payload(json!([
            {"id": "I01-N", "candidate": "fp-a", "status": "passed", "shard": "s1"},
            {"id": "I02-N", "candidate": "fp-a", "status": "passed", "shard": "s1"}
        ])));
        assert_eq!(got["verdict"], "hold");
        assert_eq!(ids(&got, "missing"), vec!["I03-N"]);
        assert!(got["reasons"]
            .as_array()
            .unwrap()
            .contains(&json!("required_missing")));
    }

    #[test]
    fn i04_r_results_from_another_candidate_are_not_summed() {
        let got = audit(i04_payload(json!([
            {"id": "I01-N", "candidate": "fp-a", "status": "passed", "shard": "s1"},
            {"id": "I02-N", "candidate": "fp-old", "status": "passed", "shard": "s1"},
            {"id": "I03-N", "candidate": "fp-a", "status": "cancelled", "shard": "s2"}
        ])));
        assert_eq!(ids(&got, "missing"), vec!["I02-N"]);
        assert_eq!(ids(&got, "unverified"), vec!["I03-N"]);
        assert_eq!(got["mismatched_candidate"][0]["id"], "I02-N");
        assert_eq!(got["mismatched_candidate"][0]["candidate"], "fp-old");
        assert_eq!(got["verdict"], "hold");
    }

    #[test]
    fn i04_rejects_empty_required_and_bad_input() {
        assert_eq!(
            err(json!({"section": "I04", "candidate": "fp-a", "required": [], "observed": []})),
            "empty_required"
        );
        assert_eq!(
            err(json!({"section": "I04", "candidate": "fp-a", "observed": []})),
            "empty_required"
        );
        assert_eq!(
            err(json!({"section": "I04", "candidate": "", "required": ["x"], "observed": []})),
            "empty_candidate"
        );
        assert_eq!(
            err(
                json!({"section": "I04", "candidate": "fp-a", "required": ["x"],
                       "observed": [{"id": "x", "candidate": "fp-a", "status": "green"}]})
            ),
            "invalid_status"
        );
    }

    #[test]
    fn i04_failed_case_is_reported_as_fail_not_hold() {
        let got = audit(i04_payload(json!([
            {"id": "I01-N", "candidate": "fp-a", "status": "passed", "shard": "s1"},
            {"id": "I02-N", "candidate": "fp-a", "status": "failed", "shard": "s1"},
            {"id": "I03-N", "candidate": "fp-a", "status": "passed", "shard": "s1"}
        ])));
        assert_eq!(got["verdict"], "fail");
        assert_eq!(ids(&got, "failed"), vec!["I02-N"]);
    }

    // --- I05 --------------------------------------------------------------

    #[test]
    fn i05_ch_zero_or_absent_baseline_is_unknown_not_improvement() {
        let got = audit(i05_payload(
            json!({"samples": {"k1": [0.0, 0.0]}}),
            json!({"samples": {"k1": [5.0, 5.0]}}),
        ));
        assert_eq!(got["improvement"], Value::Null);
        assert_eq!(got["baseline_state"], "zero");
        assert_eq!(got["verdict"], "hold");

        let got2 = audit(i05_payload(json!({}), json!({"samples": {"k1": [5.0]}})));
        assert_eq!(got2["baseline_state"], "unknown");
        assert_eq!(got2["improvement"], Value::Null);
        assert_eq!(got2["verdict"], "hold");
    }

    #[test]
    fn i05_n_identical_keys_give_recomputable_rate() {
        let got = audit(i05_payload(
            json!({"samples": {"k1": [100.0, 200.0, 300.0], "k2": [400.0]}}),
            json!({"samples": {"k1": [50.0, 100.0, 150.0], "k2": [200.0]}}),
        ));
        assert_eq!(got["comparable"], true);
        assert_eq!(got["baseline"]["median"].as_f64().unwrap(), 250.0);
        assert_eq!(got["candidate"]["median"].as_f64().unwrap(), 125.0);
        assert_eq!(got["improvement"].as_f64().unwrap(), 0.5);
        assert_eq!(got["unit_direction"], "decrease");
        assert_eq!(got["meets_development_rule"], false);
    }

    #[test]
    fn i05_b_mismatched_sample_keys_hold_without_substituting_denominator() {
        let got = audit(i05_payload(
            json!({"samples": {"k1": [10.0]}}),
            json!({"samples": {"k2": [1.0]}}),
        ));
        assert_eq!(got["comparable"], false);
        assert_eq!(got["improvement"], Value::Null);
        assert_eq!(got["verdict"], "hold");
        assert!(got["reasons"]
            .as_array()
            .unwrap()
            .contains(&json!("sample_key_mismatch")));
        assert_eq!(ids(&got, "baseline_only_keys"), vec!["k1"]);
        assert_eq!(ids(&got, "candidate_only_keys"), vec!["k2"]);
    }

    #[test]
    fn i05_x_faster_but_lost_record_is_a_functional_regression() {
        let got = audit(i05_payload(
            json!({"samples": {"k1": [100.0]}, "protected": {"records_emitted": 5}}),
            json!({"samples": {"k1": [10.0]}, "protected": {"records_emitted": 4}}),
        ));
        assert_eq!(got["verdict"], "functional_regression");
        assert_eq!(got["performance_success"], false);
        assert_eq!(got["protected_violations"][0]["key"], "records_emitted");
        assert_eq!(
            got["protected_violations"][0]["baseline"].as_f64().unwrap(),
            5.0
        );
    }

    #[test]
    fn i05_r_cancelled_samples_are_partial_and_kept() {
        let got = audit(i05_payload(
            json!({"samples": {"k1": [100.0, 100.0]}}),
            json!({"samples": {"k1": [10.0, 10.0]}, "cancelled": {"k1": [999.0]}}),
        ));
        assert_eq!(got["candidate"]["cancelled_samples"], 1);
        assert_eq!(got["candidate"]["median"].as_f64().unwrap(), 10.0);
        assert_eq!(got["improvement"].as_f64().unwrap(), 0.9);
        assert_eq!(got["meets_development_rule"], true);
        assert_eq!(got["verdict"], "pass");
    }

    #[test]
    fn i05_rejects_non_numeric_and_unknown_direction() {
        assert_eq!(
            err(
                json!({"section": "I05", "metric": "m", "direction": "sideways",
                       "baseline": {"samples": {"k": [1.0]}},
                       "candidate": {"samples": {"k": [1.0]}}})
            ),
            "invalid_direction"
        );
        assert_eq!(
            err(
                json!({"section": "I05", "metric": "m", "direction": "decrease",
                       "baseline": {"samples": {"k": ["fast"]}},
                       "candidate": {"samples": {"k": [1.0]}}})
            ),
            "invalid_sample"
        );
    }

    // --- I06 --------------------------------------------------------------

    #[test]
    fn i06_ch_display_tokens_are_separate_from_billing_records() {
        let got = audit(json!({
            "section": "I06",
            "task": "1384",
            "records": [{"attempt": "a1", "provider": "p1", "record_id": "r1",
                         "model": "m-1", "input_tokens": 10, "output_tokens": 5,
                         "cost": {"amount": 0.25, "currency": "USD"}}],
            "display": [{"attempt": "a1", "tokens": 999}]
        }));
        assert_eq!(got["providers"]["p1"]["input_tokens"], 10);
        assert_eq!(got["display_tokens"], 999);
        assert_eq!(got["display_tokens_are_billing"], false);
    }

    #[test]
    fn i06_n_two_attempts_and_duplicate_completion_collapse() {
        let got = audit(json!({
            "section": "I06",
            "task": "1384",
            "records": [
                {"attempt": "a1", "provider": "p1", "record_id": "r1", "input_tokens": 1, "output_tokens": 1,
                 "cost": {"amount": 1.0, "currency": "USD"}},
                {"attempt": "a2", "provider": "p1", "record_id": "r2", "input_tokens": 2, "output_tokens": 2,
                 "cost": {"amount": 2.0, "currency": "USD"}}
            ],
            "events": [
                {"attempt": "a2", "kind": "completion", "event_id": "e1", "verified": true},
                {"attempt": "a2", "kind": "completion", "event_id": "e1", "verified": true}
            ]
        }));
        assert_eq!(got["attempts"], 2);
        assert_eq!(got["verified_completion_contracts"], 1);
        assert_eq!(got["duplicate_events_dropped"], 1);
    }

    #[test]
    fn i06_b_missing_cost_is_unknown_count_not_zero() {
        let got = audit(json!({
            "section": "I06",
            "records": [
                {"attempt": "a1", "provider": "p1", "record_id": "r1", "cost": {"amount": 3.0, "currency": "USD"}},
                {"attempt": "a1", "provider": "p2", "record_id": "r2"}
            ]
        }));
        assert_eq!(got["cost"]["known"]["USD"].as_f64().unwrap(), 3.0);
        assert_eq!(got["cost"]["unknown_count"], 1);
        assert_eq!(got["cost"]["complete"], false);
        assert_eq!(got["providers"]["p2"]["cost_state"], "unknown");
        assert_eq!(got["providers"]["p2"]["input_tokens"], Value::Null);
    }

    #[test]
    fn i06_x_write_failure_is_observation_failure_only() {
        let got = audit(json!({
            "section": "I06",
            "records": [{"attempt": "a1", "provider": "p1", "record_id": "r1",
                         "cost": {"amount": 1.0, "currency": "USD"}}],
            "sink": {"write_failed": true}
        }));
        assert_eq!(got["observation_failed"], true);
        assert_eq!(got["task_state_changed"], false);
        assert_eq!(got["reexecution_requested"], false);
    }

    #[test]
    fn i06_r_incomplete_rows_excluded_and_recollection_counted_once() {
        let got = audit(json!({
            "section": "I06",
            "records": [
                {"attempt": "a1", "provider": "p1", "record_id": "r1", "input_tokens": 4, "output_tokens": 1,
                 "cost": {"amount": 1.0, "currency": "USD"}},
                {"attempt": "a1", "provider": "p1", "record_id": "r1", "input_tokens": 4, "output_tokens": 1,
                 "cost": {"amount": 1.0, "currency": "USD"}},
                {"provider": "p1", "record_id": "r9", "input_tokens": 7}
            ]
        }));
        assert_eq!(got["providers"]["p1"]["input_tokens"], 4);
        assert_eq!(got["duplicate_records_dropped"], 1);
        assert_eq!(got["incomplete_records"], 1);
        assert_eq!(got["cost"]["known"]["USD"].as_f64().unwrap(), 1.0);
    }

    #[test]
    fn i06_mixed_currency_is_not_summed() {
        let got = audit(json!({
            "section": "I06",
            "records": [
                {"attempt": "a1", "provider": "p1", "record_id": "r1", "cost": {"amount": 1.0, "currency": "USD"}},
                {"attempt": "a1", "provider": "p2", "record_id": "r2", "cost": {"amount": 1200.0, "currency": "KRW"}}
            ]
        }));
        assert_eq!(got["cost"]["known"]["USD"].as_f64().unwrap(), 1.0);
        assert_eq!(got["cost"]["known"]["KRW"].as_f64().unwrap(), 1200.0);
        assert_eq!(got["cost"]["currencies"].as_array().unwrap().len(), 2);
    }

    // --- I07 --------------------------------------------------------------

    fn i07_payload(targets: Value, review: Value, recovery: Value) -> Value {
        json!({
            "section": "I07",
            "candidate": {"revision": "rev-1"},
            "targets": targets,
            "independent_review": review,
            "recovery": recovery,
        })
    }

    fn ok_target(name: &str) -> Value {
        json!({"target": name, "support": "supported",
               "evidence": {"ci": "pass", "signature": "pass", "install": "pass"},
               "declared_apps": ["app-a"], "present_files": ["app-a"], "digest_match": true})
    }

    #[test]
    fn i07_ch_prerelease_string_accepted_is_not_compatibility_met() {
        let mut p = i07_payload(
            json!([ok_target("mac-arm64")]),
            json!({"role": "P9", "status": "complete", "candidate": "rev-1"}),
            json!({"role": "P7", "status": "pass", "candidate": "rev-1"}),
        );
        p["candidate"]["revision"] = json!("1.2.3-rc.1");
        p["targets"][0]["evidence"]["compatibility"] = json!("unknown");
        let got = audit(p);
        assert_eq!(got["prerelease_string_accepted"], true);
        assert_eq!(got["compatibility_verified"], false);
        assert_eq!(got["verdict"], "hold");
    }

    #[test]
    fn i07_n_complete_evidence_still_never_approves_from_synthetic_data() {
        let got = audit(i07_payload(
            json!([ok_target("mac-arm64"), ok_target("linux-x64")]),
            json!({"role": "P9", "status": "complete", "candidate": "rev-1"}),
            json!({"role": "P7", "status": "pass", "candidate": "rev-1"}),
        ));
        assert_eq!(got["evidence_complete"], true);
        assert_eq!(got["approval"], false);
        assert_eq!(got["release_authority"], "none");
        assert_eq!(got["deploy_actions"], 0);
        assert_eq!(got["verdict"], "hold");
        assert!(got["reasons"]
            .as_array()
            .unwrap()
            .contains(&json!("synthetic_input_no_release_authority")));
    }

    #[test]
    fn i07_b_unknown_signature_or_unsupported_target_holds_with_scope() {
        let mut t2 = ok_target("win-x64");
        t2["evidence"]["signature"] = json!("unknown");
        let got = audit(i07_payload(
            json!([ok_target("mac-arm64"), t2]),
            json!({"role": "P9", "status": "complete", "candidate": "rev-1"}),
            json!({"role": "P7", "status": "pass", "candidate": "rev-1"}),
        ));
        assert_eq!(got["evidence_complete"], false);
        assert_eq!(got["verdict"], "hold");
        assert_eq!(ids(&got, "hold_scope"), vec!["win-x64"]);

        let mut t3 = ok_target("linux-arm64");
        t3["support"] = json!("unsupported");
        let got2 = audit(i07_payload(
            json!([ok_target("mac-arm64"), t3]),
            json!({"role": "P9", "status": "complete", "candidate": "rev-1"}),
            json!({"role": "P7", "status": "pass", "candidate": "rev-1"}),
        ));
        assert_eq!(ids(&got2, "unsupported_targets"), vec!["linux-arm64"]);
        assert_eq!(got2["unsupported_targets_counted_as_pass"], false);
    }

    #[test]
    fn i07_x_declared_app_missing_or_bad_digest_rejects_without_offset() {
        let mut bad = ok_target("win-x64");
        bad["present_files"] = json!([]);
        let got = audit(i07_payload(
            json!([ok_target("mac-arm64"), bad]),
            json!({"role": "P9", "status": "complete", "candidate": "rev-1"}),
            json!({"role": "P7", "status": "pass", "candidate": "rev-1"}),
        ));
        assert_eq!(got["verdict"], "rejected");
        assert_eq!(got["rejected_targets"][0]["target"], "win-x64");
        assert_eq!(
            ids(&got["rejected_targets"][0], "missing_files"),
            vec!["app-a"]
        );

        let mut bad2 = ok_target("win-x64");
        bad2["digest_match"] = json!(false);
        let got2 = audit(i07_payload(
            json!([ok_target("mac-arm64"), bad2]),
            json!({"role": "P9", "status": "complete", "candidate": "rev-1"}),
            json!({"role": "P7", "status": "pass", "candidate": "rev-1"}),
        ));
        assert_eq!(got2["verdict"], "rejected");
        assert!(got2["rejected_targets"][0]["reasons"]
            .as_array()
            .unwrap()
            .contains(&json!("digest_mismatch")));
    }

    #[test]
    fn i07_r_review_and_recovery_must_be_independent_and_candidate_linked() {
        let got = audit(i07_payload(
            json!([ok_target("mac-arm64")]),
            json!({"role": "P9", "status": "complete", "candidate": "rev-0"}),
            json!({"role": "P9", "status": "pass", "candidate": "rev-1"}),
        ));
        assert_eq!(got["review"]["candidate_linked"], false);
        assert_eq!(got["recovery"]["independent"], false);
        assert_eq!(got["evidence_complete"], false);
        assert_eq!(got["verdict"], "hold");
        assert!(got["reasons"]
            .as_array()
            .unwrap()
            .contains(&json!("review_not_linked_to_candidate")));
    }

    #[test]
    fn i07_rejects_empty_targets() {
        assert_eq!(
            err(json!({"section": "I07", "candidate": {"revision": "r"}, "targets": []})),
            "empty_targets"
        );
    }
    /// The field has exactly three values, and the case pins the values —
    /// not whether they are truthy. `null` is not-observed and is neither
    /// `false` nor "the sink wrote".
    #[test]
    fn i06_x_the_sink_observation_has_three_values_and_no_fourth() {
        let base = json!({
            "section": "I06",
            "records": [{"attempt": "a1", "provider": "p1", "record_id": "r1",
                         "cost": {"amount": 1.0, "currency": "USD"}}]
        });
        let with_sink = |sink: Option<Value>| {
            let mut payload = base.clone();
            if let Some(sink) = sink {
                payload["sink"] = sink;
            }
            audit(payload)["observation_failed"].clone()
        };

        // Observed, and the sink failed.
        assert_eq!(
            with_sink(Some(json!({"write_failed": true}))),
            Value::Bool(true)
        );
        // Observed, and the sink wrote. Only this says a write happened.
        assert_eq!(
            with_sink(Some(json!({"write_failed": false}))),
            Value::Bool(false)
        );
        // Not observed — four ways of saying nothing, all `null`.
        for (sink, note) in [
            (None, "no sink at all"),
            (Some(json!({})), "a sink that says nothing about the write"),
            (
                Some(json!({"write_failed": Value::Null})),
                "an explicit null",
            ),
            (
                Some(json!({"write_failed": "no"})),
                "a value nobody can read",
            ),
        ] {
            let got = with_sink(sink);
            assert_eq!(got, Value::Null, "{note}");
            // Pinned by value, not truthiness: not-observed is not `false`.
            assert_ne!(got, Value::Bool(false), "{note}");
            assert_ne!(got, Value::Bool(true), "{note}");
        }

        // And an unobserved sink is still not an event.
        let got = audit(base);
        assert_eq!(got["task_state_changed"], false);
        assert_eq!(got["reexecution_requested"], false);
    }

    /// The rebase case (J6QA F6 / Wave18 review): strictness the audit4 cut
    /// put in must survive this change. A declared-files list with a
    /// non-string member is not a shorter list — it is unreadable, and
    /// answering coverage over the member that parsed reports coverage that
    /// was never observed.
    #[test]
    fn g1b_a_malformed_declared_files_list_is_an_error() {
        let mut p = i07_payload(
            json!([ok_target("mac-arm64")]),
            json!({"role": "P9", "status": "complete", "candidate": "rev-1"}),
            json!({"role": "P7", "status": "pass", "candidate": "rev-1"}),
        );
        p["targets"][0]["declared_apps"] = json!(["a", 7]);
        p["targets"][0]["present_files"] = json!(["a"]);
        let got = dispatch("audit", &p);
        assert_eq!(
            got.as_ref().err().copied(),
            Some("invalid_declared_apps"),
            "a non-string member must be an error, not coverage over the rest: {got:?}"
        );
    }
}
