//! E06 task-context selection — pure local operator for op `"context"`.
//!
//! Replaces the characterized legacy behaviour (ctx/in/context/src) which had
//! no project/owner/permission scope, no revocation or generation filtering,
//! ASCII-only dedup that collapsed distinct Korean items, and a chars/4 token
//! guess. This module scopes first, filters current generation and revocation
//! **before** dedup and ranking, and uses the caller's explicit per-item
//! estimates. Estimates are estimates — never a billing figure.
//!
//! # Input (`payload`, op `"context"`)
//! ```json
//! {
//!   "project": "alpha",            // required, non-empty
//!   "owner": "u1",                 // required, non-empty
//!   "task": "alpha decision repo split",
//!   "current_generation": 2,       // no default; absent => nothing is current
//!   "request_generation": 2,       // optional; mismatch => Err("stale_request"),
//!                                  //   compared only against a recorded current
//!   "budget_tokens": 1000,         // optional; absent => status budget_unknown
//!   "items": [
//!     { "id": "a1", "project": "alpha", "owner": "u1", "kind": "decision",
//!       "required": true, "text": "…", "estimated_tokens": 40,
//!       "generation": 2, "revoked": false, "visibility": "permitted" }
//!   ]
//! }
//! ```
//!
//! # Output
//! `{ status, project, included[{id,reason,relevance,estimated_tokens,order}],
//!    excluded[{id,reason}], estimate{basis,total_estimated_tokens,is_estimate,
//!    is_billing}, split[{part,ids,estimated_tokens}], external_requests }`
//!
//! `status` is `"ok"`, `"budget_unknown"` (no budget given — nothing is emitted
//! rather than silently shipping the full text) or `"split_required"` (required
//! content alone exceeds the budget; `split` partitions it losslessly).
//!
//! Exclusion reasons: `other_project`, `invalid_project_id`, `not_owned`,
//! `not_permitted`, `revoked`, `stale_generation`, `duplicate_of:<id>`,
//! `over_budget`, `budget_unknown`.
//!
//! A fact nobody recorded has its own reason and never borrows one of those:
//! `owner_unstated`, `visibility_not_observed`, `revocation_not_observed`,
//! `generation_not_observed`, `current_generation_not_observed`. These say
//! only that nothing recorded the fact — not that the item is forbidden, and
//! not that the input is malformed. The last names the *request's* side of
//! the generation comparison: a comparison has two sides, and an unrecorded
//! one is not satisfied by whichever items state the placeholder value.
//!
//! # Errors
//! `unknown_op`, `payload_must_be_object`, `project_required`, `owner_required`,
//! `items_must_be_array`, `item_must_be_object`, `item_id_required`,
//! `item_estimate_required`, `invalid_budget`, `stale_request`.

use serde_json::{json, Map, Value};

const DUP_THRESHOLD: f64 = 0.85;

/// Unicode-aware word set: keeps Korean and any other alphanumeric script.
fn word_set(text: &str) -> Vec<String> {
    let cleaned: String = text
        .to_lowercase()
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '_' {
                c
            } else {
                ' '
            }
        })
        .collect();
    let mut out: Vec<String> = Vec::new();
    for w in cleaned.split_whitespace() {
        if !out.iter().any(|x| x == w) {
            out.push(w.to_string());
        }
    }
    out
}

fn jaccard(a: &[String], b: &[String]) -> f64 {
    if a.is_empty() && b.is_empty() {
        return 1.0;
    }
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let inter = a.iter().filter(|w| b.contains(w)).count() as f64;
    let union = a.len() as f64 + b.len() as f64 - inter;
    inter / union
}

/// Overlap of the task's terms with an item's terms, 0.0–1.0.
fn relevance(task_terms: &[String], item_terms: &[String]) -> f64 {
    if task_terms.is_empty() {
        return 0.0;
    }
    let hits = task_terms.iter().filter(|t| item_terms.contains(t)).count() as f64;
    hits / task_terms.len() as f64
}

/// A scoped, live, de-duplicated candidate.
struct Candidate {
    id: String,
    required: bool,
    estimate: i64,
    relevance: f64,
    terms: Vec<String>,
    order: usize,
}

fn str_field<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

/// Operator entry point. Only op `"context"` is served here.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    match op {
        "context" => select_context(payload),
        _ => Err("unknown_op"),
    }
}

fn select_context(payload: &Value) -> Result<Value, &'static str> {
    let obj: &Map<String, Value> = payload.as_object().ok_or("payload_must_be_object")?;

    let project = obj.get("project").and_then(Value::as_str).unwrap_or("");
    if project.is_empty() {
        return Err("project_required");
    }
    let owner = obj.get("owner").and_then(Value::as_str).unwrap_or("");
    if owner.is_empty() {
        return Err("owner_required");
    }
    let items = obj
        .get("items")
        .and_then(Value::as_array)
        .ok_or("items_must_be_array")?;

    // The side every item's generation is compared *against*. Observed only
    // when present and an integer: a request that never recorded its own
    // generation has no generation to compare against, and inventing one
    // would make whichever items happen to state that value current.
    let current_generation = obj.get("current_generation").and_then(Value::as_i64);
    // A late completion of a superseded request must not feed the new context.
    // Only a recorded current generation can call a request stale; without one
    // the comparison is not available, and every item is excluded by name
    // below rather than refused here.
    if let (Some(rg), Some(current)) = (obj.get("request_generation"), current_generation) {
        if rg.as_i64().ok_or("stale_request")? != current {
            return Err("stale_request");
        }
    }

    let budget: Option<i64> = match obj.get("budget_tokens") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let n = v.as_i64().ok_or("invalid_budget")?;
            if n < 0 {
                return Err("invalid_budget");
            }
            Some(n)
        }
    };

    let task_terms = word_set(obj.get("task").and_then(Value::as_str).unwrap_or(""));
    let mut excluded: Vec<Value> = Vec::new();

    // --- stage 1: access scope, then revocation/generation ----------------
    let mut live: Vec<(String, &Value)> = Vec::new();
    for raw in items {
        let it = raw.as_object().ok_or("item_must_be_object")?;
        let id = str_field(raw, "id");
        if id.is_empty() {
            return Err("item_id_required");
        }
        let id = id.to_string();
        let item_project = str_field(raw, "project");
        // **An absent fact is never the permissive answer.** Each of these
        // three access fields used to read an
        // unstated field as the permissive one: no `visibility` skipped the
        // permission check entirely, no `revoked` meant not revoked, no
        // `generation` meant current. E06's input is the *allow-list* of
        // permitted summaries and change history (`E.md:101` 허용한 요약·변경
        // 이력), so a summary nobody marked permitted is simply not in it, and
        // `E.md:110` (E06-X) requires every exclusion to carry its reason. No
        // spec source states a default for any of these fields — `E.md`
        // mentions none, and `02-contracts.md:18` reserves default changes to
        // the contract owner — so none is kept here.
        //
        // Each absent fact therefore excludes under **its own** name, distinct
        // from the name a *stated* refusal uses: "nobody said" is not "they
        // said no", and a caller that cannot tell them apart cannot fix the
        // first by stating the fact.
        let stated = |key: &str| !matches!(it.get(key), None | Some(Value::Null));
        // A fact is observed only when it is present **and of its own type**:
        // a word is not a boolean, and a number that is not an integer is not
        // a generation. Absent, null and wrong-typed are one situation — the
        // fact was never recorded — and they answer by naming the field.
        let visibility = it.get("visibility").and_then(Value::as_str);
        let revoked = it.get("revoked").and_then(Value::as_bool);
        let generation = it.get("generation").and_then(Value::as_i64);
        let reason = if item_project.is_empty() {
            Some("invalid_project_id")
        } else if item_project != project {
            Some("other_project")
        } else if !stated("owner") {
            Some("owner_unstated")
        } else if str_field(raw, "owner") != owner {
            Some("not_owned")
        } else if visibility.is_none() {
            Some("visibility_not_observed")
        } else if visibility != Some("permitted") {
            Some("not_permitted")
        } else if revoked.is_none() {
            Some("revocation_not_observed")
        } else if revoked == Some(true) {
            Some("revoked")
        } else if generation.is_none() {
            Some("generation_not_observed")
        } else if current_generation.is_none() {
            Some("current_generation_not_observed")
        } else if generation != current_generation {
            Some("stale_generation")
        } else {
            None
        };
        match reason {
            Some(r) => excluded.push(json!({ "id": id, "reason": r })),
            None => live.push((id, raw)),
        }
    }

    // --- stage 2: dedup over live items only (first occurrence wins) ------
    let mut kept: Vec<Candidate> = Vec::new();
    for (pos, (id, raw)) in live.iter().enumerate() {
        let estimate = raw
            .get("estimated_tokens")
            .and_then(Value::as_i64)
            .ok_or("item_estimate_required")?;
        let terms = word_set(str_field(raw, "text"));
        if let Some(prev) = kept
            .iter()
            .find(|k| jaccard(&terms, &k.terms) >= DUP_THRESHOLD)
        {
            excluded.push(json!({ "id": id, "reason": format!("duplicate_of:{}", prev.id) }));
            continue;
        }
        kept.push(Candidate {
            id: id.clone(),
            required: raw
                .get("required")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            estimate,
            relevance: relevance(&task_terms, &terms),
            terms,
            order: pos,
        });
    }

    // --- stage 3: no budget => hold, never auto-send the full text --------
    let Some(budget) = budget else {
        for c in &kept {
            excluded.push(json!({ "id": c.id, "reason": "budget_unknown" }));
        }
        let needed: i64 = kept.iter().map(|c| c.estimate).sum();
        return Ok(result(
            "budget_unknown",
            project,
            vec![],
            excluded,
            needed,
            Value::Null,
        ));
    };

    // --- stage 4: rank — required first, then relevance, then input order -
    kept.sort_by(|a, b| {
        b.required
            .cmp(&a.required)
            .then(b.relevance.total_cmp(&a.relevance))
            .then(a.order.cmp(&b.order))
    });

    // --- stage 5: capacity ------------------------------------------------
    let required_total: i64 = kept.iter().filter(|c| c.required).map(|c| c.estimate).sum();
    if required_total > budget {
        return Ok(split_plan(project, kept, excluded, budget));
    }

    let mut included: Vec<Value> = Vec::new();
    let mut total = 0i64;
    for c in &kept {
        if !c.required && total + c.estimate > budget {
            excluded.push(json!({ "id": c.id, "reason": "over_budget" }));
            continue;
        }
        total += c.estimate;
        included.push(json!({
            "id": c.id,
            "reason": if c.required { "required" } else { "relevant" },
            "relevance": c.relevance,
            "estimated_tokens": c.estimate,
            "order": included.len(),
        }));
    }

    Ok(result(
        "ok",
        project,
        included,
        excluded,
        total,
        Value::Null,
    ))
}

/// Required content alone exceeds the budget: partition it losslessly into
/// ordered parts, each within budget. Nothing required is dropped.
fn split_plan(project: &str, kept: Vec<Candidate>, mut excluded: Vec<Value>, budget: i64) -> Value {
    let mut parts: Vec<Value> = Vec::new();
    let mut cur: Vec<String> = Vec::new();
    let mut cur_tokens = 0i64;
    let mut total = 0i64;
    for c in kept.iter().filter(|c| c.required) {
        if !cur.is_empty() && cur_tokens + c.estimate > budget {
            parts.push(json!({ "part": parts.len(), "ids": cur, "estimated_tokens": cur_tokens }));
            cur = Vec::new();
            cur_tokens = 0;
        }
        cur.push(c.id.clone());
        cur_tokens += c.estimate;
        total += c.estimate;
    }
    if !cur.is_empty() {
        parts.push(json!({ "part": parts.len(), "ids": cur, "estimated_tokens": cur_tokens }));
    }
    for c in kept.iter().filter(|c| !c.required) {
        excluded.push(json!({ "id": c.id, "reason": "over_budget" }));
    }
    result(
        "split_required",
        project,
        vec![],
        excluded,
        total,
        json!(parts),
    )
}

fn result(
    status: &str,
    project: &str,
    included: Vec<Value>,
    excluded: Vec<Value>,
    total: i64,
    split: Value,
) -> Value {
    json!({
        "status": status,
        "project": project,
        "included": included,
        "excluded": excluded,
        "estimate": {
            "basis": "provided_per_item",
            "total_estimated_tokens": total,
            "is_estimate": true,
            "is_billing": false,
        },
        "split": split,
        "external_requests": 0,
    })
}
// ---------------------------------------------------------------------------
// E06 contract cases. Written against the baseline above => intended Red.
// ---------------------------------------------------------------------------
#[cfg(test)]
mod tests {
    use super::*;

    fn item(id: &str, project: &str, owner: &str, text: &str, est: i64) -> Value {
        json!({
            "id": id, "project": project, "owner": owner, "kind": "decision",
            "required": false, "text": text, "estimated_tokens": est,
            "generation": 2, "revoked": false, "visibility": "permitted"
        })
    }

    fn base(items: Vec<Value>) -> Value {
        json!({
            "project": "alpha", "owner": "u1", "task": "alpha decision repo split",
            "current_generation": 2, "budget_tokens": 1000, "items": items
        })
    }

    fn ids(v: &Value, key: &str) -> Vec<String> {
        v[key]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["id"].as_str().unwrap().to_string())
            .collect()
    }

    fn reason_of(v: &Value, key: &str, id: &str) -> String {
        v[key]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["id"] == id)
            .unwrap_or_else(|| panic!("{id} not in {key}"))["reason"]
            .as_str()
            .unwrap()
            .to_string()
    }

    // --- access scope -----------------------------------------------------
    #[test] // CC01 no cross-project leakage
    fn cc01_other_project_excluded() {
        let p = base(vec![
            item("a1", "alpha", "u1", "alpha decision split repo", 10),
            item("b1", "beta", "u1", "beta decision add cache", 10),
        ]);
        let r = dispatch("context", &p).unwrap();
        assert_eq!(ids(&r, "included"), vec!["a1"]);
        assert_eq!(reason_of(&r, "excluded", "b1"), "other_project");
    }

    #[test] // CC02 owner scope
    fn cc02_other_owner_excluded() {
        let p = base(vec![
            item("a1", "alpha", "u1", "alpha decision split repo", 10),
            item("x1", "alpha", "u2", "alpha decision split repo now", 10),
        ]);
        let r = dispatch("context", &p).unwrap();
        assert_eq!(ids(&r, "included"), vec!["a1"]);
        assert_eq!(reason_of(&r, "excluded", "x1"), "not_owned");
    }

    #[test] // CC03 only permitted projection summaries
    fn cc03_unpermitted_visibility_excluded() {
        let mut bad = item("s1", "alpha", "u1", "alpha secret summary", 10);
        bad["visibility"] = json!("restricted");
        let p = base(vec![item("a1", "alpha", "u1", "alpha decision", 10), bad]);
        let r = dispatch("context", &p).unwrap();
        assert_eq!(ids(&r, "included"), vec!["a1"]);
        assert_eq!(reason_of(&r, "excluded", "s1"), "not_permitted");
    }

    /// An item is stripped of one access fact, so the field is **absent**
    /// rather than stated.
    fn without(id: &str, field: &str) -> Value {
        let mut it = item(id, "alpha", "u1", "alpha decision text", 10);
        it.as_object_mut().expect("object").remove(field);
        it
    }

    /// **An absent fact is never the permissive answer.** The permission
    /// check once ran only when `visibility` was stated, so an item carrying
    /// none was packed while `visibility: "withheld"` was excluded. The same
    /// shape held for `revoked` (absent → not revoked) and `generation`
    /// (absent → current).
    ///
    /// E06's input is an allow-list — `E.md:101` 허용한 요약·변경 이력, the
    /// *permitted* summaries and change history — so a summary nobody marked
    /// permitted is not in it. `E.md:110` (E06-X) requires each exclusion to
    /// carry its reason. **No spec source states a default for any of these
    /// three fields**, so none is kept: each absent fact excludes under its
    /// own name, which is also not the name a *stated* refusal uses.
    #[test]
    fn cc03b_an_absent_access_fact_excludes_under_its_own_reason() {
        for (field, reason) in [
            ("visibility", "visibility_not_observed"),
            ("revoked", "revocation_not_observed"),
            ("generation", "generation_not_observed"),
            ("owner", "owner_unstated"),
        ] {
            let p = base(vec![
                item("a1", "alpha", "u1", "alpha decision", 10),
                without("x1", field),
            ]);
            let r = dispatch("context", &p).unwrap();
            assert_eq!(
                ids(&r, "included"),
                vec!["a1"],
                "absent {field} was packed as though it were permitted"
            );
            assert_eq!(reason_of(&r, "excluded", "x1"), reason, "absent {field}");
        }
    }

    /// And the stated refusals keep their own names, so the two are never
    /// confused for one another: "nobody said" is not "they said no".
    #[test]
    fn cc03b_a_stated_refusal_keeps_its_own_distinct_reason() {
        let mut withheld = item("s1", "alpha", "u1", "alpha secret", 10);
        withheld["visibility"] = json!("withheld");
        let mut revoked = item("s2", "alpha", "u1", "alpha revoked", 10);
        revoked["revoked"] = json!(true);
        let mut stale = item("s3", "alpha", "u1", "alpha stale", 10);
        stale["generation"] = json!(1);
        let mut other = item("s4", "alpha", "u2", "alpha other owner", 10);
        other["owner"] = json!("u2");

        let p = base(vec![withheld, revoked, stale, other]);
        let r = dispatch("context", &p).unwrap();
        assert_eq!(reason_of(&r, "excluded", "s1"), "not_permitted");
        assert_eq!(reason_of(&r, "excluded", "s2"), "revoked");
        assert_eq!(reason_of(&r, "excluded", "s3"), "stale_generation");
        assert_eq!(reason_of(&r, "excluded", "s4"), "not_owned");
    }

    /// A request with no owner selects nothing and says why. Already true on
    /// the base (`owner_required`, `context.rs:121-124`) — pinned here because
    /// the review named it, so a later change cannot quietly make an empty
    /// owner match an item that has none.
    #[test]
    fn cc03b_a_request_without_an_owner_selects_nothing_and_says_why() {
        let mut p = base(vec![without("x1", "owner")]);
        p.as_object_mut().expect("object").remove("owner");
        assert_eq!(dispatch("context", &p).unwrap_err(), "owner_required");

        let mut empty = base(vec![without("x1", "owner")]);
        empty["owner"] = json!("");
        assert_eq!(dispatch("context", &empty).unwrap_err(), "owner_required");
    }

    #[test] // CC04 malformed project id blocked with reason
    fn cc04_invalid_project_id() {
        let p = base(vec![item("z1", "", "u1", "no project", 10)]);
        let r = dispatch("context", &p).unwrap();
        assert!(ids(&r, "included").is_empty());
        assert_eq!(reason_of(&r, "excluded", "z1"), "invalid_project_id");
    }

    // --- revocation / generation, before dedup & ranking ------------------
    #[test] // CC05 revoked excluded with reason
    fn cc05_revoked_excluded() {
        let mut rv = item("r1", "alpha", "u1", "alpha revoked doc", 10);
        rv["revoked"] = json!(true);
        let p = base(vec![item("a1", "alpha", "u1", "alpha doc", 10), rv]);
        let r = dispatch("context", &p).unwrap();
        assert_eq!(ids(&r, "included"), vec!["a1"]);
        assert_eq!(reason_of(&r, "excluded", "r1"), "revoked");
    }

    #[test] // CC06 stale generation excluded with reason
    fn cc06_stale_generation_excluded() {
        let mut old = item("o1", "alpha", "u1", "alpha old approval", 10);
        old["generation"] = json!(1);
        let p = base(vec![item("a1", "alpha", "u1", "alpha doc", 10), old]);
        let r = dispatch("context", &p).unwrap();
        assert_eq!(ids(&r, "included"), vec!["a1"]);
        assert_eq!(reason_of(&r, "excluded", "o1"), "stale_generation");
    }

    #[test] // CC07 filtering runs before dedup: a revoked item must not
            // suppress its live near-duplicate twin
    fn cc07_filter_precedes_dedup() {
        let mut rv = item("r1", "alpha", "u1", "alpha decision split the repo", 10);
        rv["revoked"] = json!(true);
        let live = item("a1", "alpha", "u1", "alpha decision split the repo", 10);
        let r = dispatch("context", &base(vec![rv, live])).unwrap();
        assert_eq!(ids(&r, "included"), vec!["a1"]);
        assert_eq!(reason_of(&r, "excluded", "r1"), "revoked");
    }

    #[test] // CC08 stale completion of a superseded request is rejected
    fn cc08_stale_request_rejected() {
        let mut p = base(vec![item("a1", "alpha", "u1", "alpha doc", 10)]);
        p["request_generation"] = json!(1);
        assert_eq!(dispatch("context", &p), Err("stale_request"));
    }

    // --- Korean / Unicode correctness ------------------------------------
    #[test] // CC09 distinct Korean items must not collapse into one
    fn cc09_korean_items_not_deduped() {
        let p = base(vec![
            item("k1", "alpha", "u1", "알파 결정: 저장소 분리", 10),
            item("k2", "alpha", "u1", "베타 결정: 캐시 도입", 10),
            item("k3", "alpha", "u1", "감마 결정: 로그 축소", 10),
        ]);
        let r = dispatch("context", &p).unwrap();
        assert_eq!(ids(&r, "included"), vec!["k1", "k2", "k3"]);
    }

    #[test] // CC10 real Korean duplicates are still removed, with reason
    fn cc10_korean_duplicate_removed() {
        let p = base(vec![
            item("k1", "alpha", "u1", "알파 결정: 저장소 분리", 10),
            item("k2", "alpha", "u1", "알파 결정: 저장소 분리", 10),
        ]);
        let r = dispatch("context", &p).unwrap();
        assert_eq!(ids(&r, "included"), vec!["k1"]);
        assert_eq!(reason_of(&r, "excluded", "k2"), "duplicate_of:k1");
    }

    #[test] // CC11 Korean task text scores Korean content (non-degenerate)
    fn cc11_korean_relevance_ranks() {
        let mut p = base(vec![
            item("k_beta", "alpha", "u1", "캐시 도입 논의", 10),
            item("k_alpha", "alpha", "u1", "저장소 분리 결정", 10),
        ]);
        p["task"] = json!("저장소 분리");
        let r = dispatch("context", &p).unwrap();
        assert_eq!(ids(&r, "included")[0], "k_alpha");
        let s = r["included"][0]["relevance"].as_f64().unwrap();
        assert!(s > 0.0, "korean relevance must be > 0, got {s}");
    }

    // --- budget / capacity ------------------------------------------------
    #[test] // CC12 provided per-item estimates are authoritative
    fn cc12_uses_provided_estimates() {
        let p = base(vec![item("a1", "alpha", "u1", "x", 77)]);
        let r = dispatch("context", &p).unwrap();
        assert_eq!(r["included"][0]["estimated_tokens"], json!(77));
        assert_eq!(r["estimate"]["total_estimated_tokens"], json!(77));
    }

    #[test] // CC13 estimate is labelled an estimate and never billing
    fn cc13_estimate_labelled() {
        let r = dispatch("context", &base(vec![item("a1", "alpha", "u1", "x", 5)])).unwrap();
        assert_eq!(r["estimate"]["is_estimate"], json!(true));
        assert_eq!(r["estimate"]["basis"], json!("provided_per_item"));
        assert_eq!(r["estimate"]["is_billing"], json!(false));
    }

    #[test] // CC14 unknown budget: never auto-send the long original
    fn cc14_missing_budget_holds() {
        let mut p = base(vec![item("a1", "alpha", "u1", "alpha decision", 10)]);
        p.as_object_mut().unwrap().remove("budget_tokens");
        let r = dispatch("context", &p).unwrap();
        assert_eq!(r["status"], json!("budget_unknown"));
        assert!(ids(&r, "included").is_empty());
        assert_eq!(reason_of(&r, "excluded", "a1"), "budget_unknown");
    }

    #[test] // CC15 required content over budget => split_required, no omission
    fn cc15_split_required_lossless() {
        let mut a = item("a1", "alpha", "u1", "decision one", 40);
        let mut b = item("a2", "alpha", "u1", "decision two", 40);
        let mut c = item("a3", "alpha", "u1", "decision three", 40);
        for i in [&mut a, &mut b, &mut c] {
            i["required"] = json!(true);
        }
        let mut p = base(vec![a, b, c]);
        p["budget_tokens"] = json!(50);
        let r = dispatch("context", &p).unwrap();
        assert_eq!(r["status"], json!("split_required"));
        let parts = r["split"].as_array().unwrap();
        assert_eq!(parts.len(), 3);
        let mut seen: Vec<String> = vec![];
        for part in parts {
            for id in part["ids"].as_array().unwrap() {
                seen.push(id.as_str().unwrap().to_string());
            }
        }
        seen.sort();
        assert_eq!(seen, vec!["a1", "a2", "a3"]); // nothing dropped
        assert_eq!(r["external_requests"], json!(0));
    }

    #[test] // CC16 required items survive budget pressure; optional yields
    fn cc16_required_preserved_over_optional() {
        let mut req = item("req", "alpha", "u1", "mandatory decision", 30);
        req["required"] = json!(true);
        let opt = item(
            "opt",
            "alpha",
            "u1",
            "alpha decision repo split chatter",
            30,
        );
        let mut p = base(vec![opt, req]);
        p["budget_tokens"] = json!(35);
        let r = dispatch("context", &p).unwrap();
        assert_eq!(r["status"], json!("ok"));
        assert_eq!(ids(&r, "included"), vec!["req"]);
        assert_eq!(reason_of(&r, "excluded", "opt"), "over_budget");
    }

    // --- shape, order, errors, preserved baseline behaviour ---------------
    #[test] // CC17 every inclusion carries a reason and a stable order index
    fn cc17_inclusion_reasons_and_order() {
        let p = base(vec![
            item("a1", "alpha", "u1", "alpha decision repo split", 10),
            item("a2", "alpha", "u1", "unrelated weather note", 10),
        ]);
        let r = dispatch("context", &p).unwrap();
        for (n, e) in r["included"].as_array().unwrap().iter().enumerate() {
            assert_eq!(e["order"], json!(n as i64));
            assert!(e["reason"].is_string());
        }
        assert_eq!(r["included"][0]["reason"], json!("relevant"));
    }

    #[test] // CC18 no external work is performed
    fn cc18_zero_external_requests() {
        let r = dispatch("context", &base(vec![item("a1", "alpha", "u1", "x", 1)])).unwrap();
        assert_eq!(r["external_requests"], json!(0));
        assert_eq!(r["project"], json!("alpha"));
    }

    #[test] // CC19 (baseline-preserved) empty input is an empty ok result
    fn cc19_empty_items_ok() {
        let r = dispatch("context", &base(vec![])).unwrap();
        assert_eq!(r["status"], json!("ok"));
        assert!(ids(&r, "included").is_empty());
    }

    #[test] // CC20 errors are explicit, never silent success
    fn cc20_errors() {
        assert_eq!(dispatch("nope", &json!({})), Err("unknown_op"));
        assert_eq!(
            dispatch("context", &json!([])),
            Err("payload_must_be_object")
        );
        assert_eq!(
            dispatch("context", &json!({"project":"a","owner":"u1"})),
            Err("items_must_be_array")
        );
        assert_eq!(
            dispatch("context", &json!({"owner":"u1","items":[]})),
            Err("project_required")
        );
        assert_eq!(
            dispatch("context", &json!({"project":"a","items":[]})),
            Err("owner_required")
        );
        // Same assertion as before — a *live* item with no estimate is
        // refused — with the access facts now stated, on the request as well
        // as on the item. Without them the item is excluded in stage 1
        // (`visibility_not_observed`, `current_generation_not_observed`) and
        // never reaches the estimate, so the case would pass for the wrong
        // reason.
        let noest = json!({"project":"a","owner":"u1","budget_tokens":10,
            "current_generation":0,
            "items":[{"id":"i1","project":"a","owner":"u1","text":"t",
                      "visibility":"permitted","revoked":false,"generation":0}]});
        assert_eq!(dispatch("context", &noest), Err("item_estimate_required"));
        let badbudget = json!({"project":"a","owner":"u1","budget_tokens":-1,"items":[]});
        assert_eq!(dispatch("context", &badbudget), Err("invalid_budget"));
    }

    #[test] // CC21 the documented input example yields the documented output
    fn cc21_documented_example() {
        let input = json!({
            "project": "alpha", "owner": "u1", "task": "alpha decision repo split",
            "current_generation": 2, "budget_tokens": 1000,
            "items": [{ "id": "a1", "project": "alpha", "owner": "u1", "required": true,
                        "text": "alpha decision: split repo", "estimated_tokens": 40,
                        "generation": 2, "revoked": false, "visibility": "permitted" }]
        });
        let r = dispatch("context", &input).unwrap();
        println!("{}", serde_json::to_string_pretty(&r).unwrap());
        assert_eq!(
            r,
            json!({
                "status": "ok", "project": "alpha",
                "included": [{ "id": "a1", "reason": "required", "relevance": 1.0,
                               "estimated_tokens": 40, "order": 0 }],
                "excluded": [],
                "estimate": { "basis": "provided_per_item", "total_estimated_tokens": 40,
                              "is_estimate": true, "is_billing": false },
                "split": Value::Null, "external_requests": 0
            })
        );
    }

    // --- an access fact that was never observed ---------------------------
    //
    // Three fields decide whether an item is shown. A field that is **absent,
    // null, or not of its own type** was never observed, and an unobserved
    // fact is not the permissive answer and not the adverse one either: the
    // item is excluded, under a word that names the field and says nobody
    // recorded it. A field that is present and says no keeps its own word.
    // The two must never share a word — a caller that cannot tell them apart
    // cannot fix the first by recording the fact.
    //
    // The answer claims only that nothing said the item was allowed. It does
    // not claim the item is forbidden, and an absent optional field is a
    // normal input, never an error.

    /// An item whose approval nobody recorded is not shown, and the answer
    /// says it was never recorded rather than that it was refused.
    #[test]
    fn an_unobserved_access_fact_names_the_field_and_excludes() {
        for (field, reason) in [
            ("visibility", "visibility_not_observed"),
            ("revoked", "revocation_not_observed"),
            ("generation", "generation_not_observed"),
        ] {
            for absence in [None, Some(Value::Null)] {
                let mut x = item("x1", "alpha", "u1", "alpha decision", 10);
                match absence {
                    None => {
                        x.as_object_mut().expect("object").remove(field);
                    }
                    Some(null) => x[field] = null,
                }
                let p = base(vec![item("a1", "alpha", "u1", "alpha decision", 10), x]);
                let r = dispatch("context", &p).unwrap();
                assert_eq!(
                    ids(&r, "included"),
                    vec!["a1"],
                    "an unobserved {field} was read as permission"
                );
                assert_eq!(reason_of(&r, "excluded", "x1"), reason, "{field}");
            }
        }
    }

    /// A value of the wrong type is not the fact. `"false"` is a word, not a
    /// boolean, and a generation that is not an integer is not a generation —
    /// neither was observed, and neither may borrow the word a recorded
    /// refusal uses.
    #[test]
    fn a_value_of_the_wrong_type_was_not_observed_either() {
        for (field, bad, reason) in [
            ("revoked", json!("false"), "revocation_not_observed"),
            ("revoked", json!(0), "revocation_not_observed"),
            ("visibility", json!(1), "visibility_not_observed"),
            ("generation", json!("2"), "generation_not_observed"),
            ("generation", json!(2.5), "generation_not_observed"),
            ("generation", json!(u64::MAX), "generation_not_observed"),
        ] {
            let mut x = item("x1", "alpha", "u1", "alpha decision", 10);
            x[field] = bad.clone();
            let p = base(vec![item("a1", "alpha", "u1", "alpha decision", 10), x]);
            let r = dispatch("context", &p).unwrap();
            assert_eq!(
                ids(&r, "included"),
                vec!["a1"],
                "{field} = {bad} was read as permission"
            );
            assert_eq!(
                reason_of(&r, "excluded", "x1"),
                reason,
                "{field} = {bad} borrowed a recorded answer's word"
            );
        }
    }

    /// A recorded refusal and an unobserved fact are two different answers,
    /// told apart in the output. `visibility: ""` is present and is not
    /// `"permitted"`, so it is a refusal and keeps `not_permitted`.
    #[test]
    fn a_recorded_refusal_is_distinguishable_from_an_unobserved_fact() {
        let mut empty = item("s1", "alpha", "u1", "alpha empty", 10);
        empty["visibility"] = json!("");
        let mut denied = item("s2", "alpha", "u1", "alpha denied", 10);
        denied["visibility"] = json!("denied");
        let mut revoked = item("s3", "alpha", "u1", "alpha revoked", 10);
        revoked["revoked"] = json!(true);
        let mut stale = item("s4", "alpha", "u1", "alpha stale", 10);
        stale["generation"] = json!(1);
        let p = base(vec![
            empty,
            denied,
            revoked,
            stale,
            without("n1", "visibility"),
            without("n2", "revoked"),
            without("n3", "generation"),
        ]);
        let r = dispatch("context", &p).unwrap();
        assert_eq!(ids(&r, "included"), Vec::<String>::new());

        let recorded = [
            "not_permitted",
            "not_permitted",
            "revoked",
            "stale_generation",
        ];
        for (id, want) in ["s1", "s2", "s3", "s4"].iter().zip(recorded) {
            assert_eq!(reason_of(&r, "excluded", id), want, "{id}");
        }
        for (id, want) in [
            ("n1", "visibility_not_observed"),
            ("n2", "revocation_not_observed"),
            ("n3", "generation_not_observed"),
        ] {
            assert_eq!(reason_of(&r, "excluded", id), want, "{id}");
            for taken in recorded {
                assert_ne!(
                    reason_of(&r, "excluded", id),
                    taken,
                    "{id}: an unobserved fact borrowed a recorded answer's word"
                );
            }
        }
    }

    /// The reach of it: scoping to one project is not by itself permission.
    /// When the surviving project's items record no approval, nothing is
    /// shown, and the answer says why for each.
    #[test]
    fn scoping_to_one_project_is_not_permission() {
        let p = base(vec![
            item("b1", "beta", "u1", "beta decision add cache", 10),
            without("a1", "visibility"),
            without("a2", "visibility"),
        ]);
        let r = dispatch("context", &p).unwrap();
        assert_eq!(
            ids(&r, "included"),
            Vec::<String>::new(),
            "items nobody approved survived the project scope"
        );
        assert_eq!(reason_of(&r, "excluded", "b1"), "other_project");
        for id in ["a1", "a2"] {
            assert_eq!(reason_of(&r, "excluded", id), "visibility_not_observed");
        }
    }

    /// A comparison has two sides. An item's generation is checked against the
    /// request's, so a request that never recorded its own generation has
    /// nothing to check against — and the item that happens to state the
    /// placeholder is not thereby current. Unobserved on either side excludes,
    /// under a name that says which side was not recorded.
    #[test]
    fn an_unobserved_current_generation_is_not_a_generation_to_compare_against() {
        for (label, req) in [
            ("absent", None),
            ("null", Some(Value::Null)),
            ("a word", Some(json!("2"))),
            ("not an integer", Some(json!(2.5))),
        ] {
            let mut p = base(vec![
                item("a1", "alpha", "u1", "alpha decision", 10),
                item("a2", "alpha", "u1", "alpha decision two", 10),
            ]);
            // The item states the value the old default would have invented.
            p["items"][0]["generation"] = json!(0);
            let o = p.as_object_mut().expect("object");
            match req {
                None => {
                    o.remove("current_generation");
                }
                Some(v) => {
                    o.insert("current_generation".into(), v);
                }
            }
            let r = dispatch("context", &p).unwrap();
            assert_eq!(
                ids(&r, "included"),
                Vec::<String>::new(),
                "{label}: an item was packed against a generation nobody recorded"
            );
            for id in ["a1", "a2"] {
                assert_eq!(
                    reason_of(&r, "excluded", id),
                    "current_generation_not_observed",
                    "{label}: {id}"
                );
            }
        }
    }
}
