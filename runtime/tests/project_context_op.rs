//! U18 — the `project-context` boundary: merge/replace resolution, the id
//! bound, and the two separate times (E03, E04).
//!
//! The kernel is pure: no store, no file, and **no clock** — the instant of a
//! save is the caller's `at`, never a wall clock read here. Reached through
//! [`aigentry_runtime::route`] directly, because the op's name joins the
//! generic route (ALLOWED_OPS) only after the engine reviewer accepts it.
//!
//! The merge/replace rule is the **proposed** one (`E.md:45` holds it pending
//! the SSOT decision and the #1382 resumption): omitted values are kept, an
//! explicitly submitted array replaces wholly, and a replace uses exactly the
//! submitted field set.

use aigentry_runtime::route;
use serde_json::{json, Value};

/// The three fixed instants of `E.md:67`.
const T1: &str = "2020-01-02T03:04:05Z";
const T2: &str = "2026-12-20T12:01:03.195Z";
const T3: &str = "2026-12-21T00:00:00Z";

fn answer(payload: Value) -> Value {
    route("project-context", &payload).expect("the op owns this payload")
}

fn refusals(payload: Value) -> Vec<String> {
    answer(payload)["refusals"]
        .as_array()
        .expect("refusals is an array")
        .iter()
        .map(|value| value.as_str().expect("a refusal is a name").to_owned())
        .collect()
}

fn names(answer: &Value, key: &str) -> Vec<String> {
    answer[key]
        .as_array()
        .unwrap_or_else(|| panic!("{key} is an array"))
        .iter()
        .map(|value| value.as_str().expect("a field name").to_owned())
        .collect()
}

/// A stored context: the version a caller observed before editing.
fn stored() -> Value {
    json!({
        "architecture": "two processes",
        "conventions": ["surgical edits"],
        "decisions": ["keep the kernel pure"],
        "last_session": T1,
    })
}

/// One well-formed request around a submission.
fn request(mode: &str, submitted: Value) -> Value {
    json!({
        "mode": mode,
        "project_id": "alpha",
        "at": T3,
        "base_revision": 4,
        "submitted": submitted,
        "observed": { "current_revision": 4, "current": stored() },
    })
}

#[test]
fn p01_merge_changing_one_field_keeps_every_omitted_field() {
    let out = answer(request(
        "merge",
        json!({ "architecture": "three processes" }),
    ));
    assert_eq!(out["state"], "saved");
    assert_eq!(out["resolved"]["architecture"], "three processes");
    // Both omitted fields survive, byte for byte.
    assert_eq!(out["resolved"]["conventions"], json!(["surgical edits"]));
    assert_eq!(
        out["resolved"]["decisions"],
        json!(["keep the kernel pure"])
    );
    assert_eq!(names(&out, "changed_fields"), vec!["architecture"]);
    assert!(names(&out, "kept_fields").contains(&"conventions".to_owned()));
    assert!(names(&out, "kept_fields").contains(&"decisions".to_owned()));
    assert_eq!(names(&out, "cleared_fields").len(), 0);
}

#[test]
fn p02_replace_uses_exactly_the_submitted_field_set() {
    let out = answer(request(
        "replace",
        json!({ "architecture": "three processes" }),
    ));
    assert_eq!(out["state"], "saved");
    assert_eq!(out["resolved"]["architecture"], "three processes");
    // The two unsubmitted fields are ABSENT, not kept and not null.
    assert!(
        out["resolved"].get("conventions").is_none(),
        "conventions is absent"
    );
    assert!(
        out["resolved"].get("decisions").is_none(),
        "decisions is absent"
    );
    assert_eq!(names(&out, "kept_fields").len(), 0, "replace keeps nothing");
}

#[test]
fn p03_an_empty_array_clears_only_itself_and_differs_from_an_omitted_one() {
    let out = answer(request("merge", json!({ "conventions": [] })));
    assert_eq!(out["state"], "saved");
    assert_eq!(
        out["resolved"]["conventions"],
        json!([]),
        "that array is emptied"
    );
    assert_eq!(
        out["resolved"]["decisions"],
        json!(["keep the kernel pure"]),
        "an omitted array is kept, and [] is not undefined",
    );
    assert_eq!(names(&out, "cleared_fields"), vec!["conventions"]);
    assert!(names(&out, "kept_fields").contains(&"decisions".to_owned()));
    // The distinction itself: the same request without the key keeps it.
    let omitted = answer(request("merge", json!({})));
    assert_eq!(
        omitted["resolved"]["conventions"],
        json!(["surgical edits"])
    );
    assert_eq!(names(&omitted, "cleared_fields").len(), 0);
}

#[test]
fn p04_a_project_id_of_512_is_accepted_and_513_is_refused() {
    let mut ok = request("merge", json!({}));
    ok["project_id"] = json!("a".repeat(512));
    assert_eq!(answer(ok)["state"], "saved", "512 is inside the bound");

    let mut over = request("merge", json!({}));
    over["project_id"] = json!("a".repeat(513));
    assert_eq!(
        refusals(over),
        vec!["project_context/project_id_too_long"],
        "513 is outside it, and the bound is on characters",
    );
}

#[test]
fn p05_an_explicit_null_is_refused_and_is_never_a_clear() {
    let out = answer(request("merge", json!({ "conventions": Value::Null })));
    assert_eq!(out["state"], "refused");
    assert_eq!(
        names(&out, "refusals"),
        vec!["project_context/null_not_agreed"],
    );
    // Not a clear: nothing was resolved at all, so the prior value cannot have
    // been emptied by it.
    assert_eq!(names(&out, "cleared_fields").len(), 0);
    assert!(out["resolved"].is_null(), "a refused save resolves nothing");
}

#[test]
fn p06_two_edits_from_different_bases_conflict_and_preserve_both() {
    let mut late = request("merge", json!({ "architecture": "three processes" }));
    late["base_revision"] = json!(3); // the editor saw revision 3; the store is at 4
    let out = answer(late);
    assert_eq!(out["state"], "conflict");
    // Both versions survive: the stored decision is NOT silently deleted.
    assert_eq!(
        out["conflict"]["current"]["decisions"],
        json!(["keep the kernel pure"]),
    );
    assert_eq!(
        out["conflict"]["submitted"]["architecture"],
        "three processes",
    );
    assert_eq!(out["conflict"]["current_revision"], 4);
    assert_eq!(out["conflict"]["base_revision"], 3);
    assert!(out["resolved"].is_null(), "a conflict applies nothing");
}

#[test]
fn p07_a_matching_revision_applies_and_a_differing_one_conflicts_instead() {
    // E03-R: after an interrupted save the caller re-reads the current
    // revision; re-presenting the same base applies once, a stale base does not.
    let out = answer(request(
        "merge",
        json!({ "architecture": "three processes" }),
    ));
    assert_eq!(out["state"], "saved");
    assert_eq!(
        out["current_revision"], 4,
        "the current revision is reported"
    );
    assert_eq!(out["next_revision"], 5);

    let mut stale = request("merge", json!({ "architecture": "four processes" }));
    stale["base_revision"] = json!(2);
    let again = answer(stale);
    assert_eq!(again["state"], "conflict", "a stale base never re-applies");
    assert!(again["resolved"].is_null());
}

#[test]
fn p08_session_time_and_update_time_are_two_separate_facts() {
    // First save: the session happened at T1 and is stored at T2.
    let first = json!({
        "mode": "merge", "project_id": "alpha", "at": T2, "base_revision": 0,
        "submitted": { "last_session": T1, "architecture": "two processes" },
        "observed": { "current_revision": 0, "current": Value::Null },
    });
    let out = answer(first);
    assert_eq!(out["state"], "saved");
    assert_eq!(out["times"]["session"], T1);
    assert_eq!(out["times"]["updated"], T2);

    // A later edit at T3 moves the update time and leaves the session time.
    let out = answer(request(
        "merge",
        json!({ "architecture": "three processes" }),
    ));
    assert_eq!(
        out["times"]["session"], T1,
        "the session time is not re-dated"
    );
    assert_eq!(
        out["times"]["updated"], T3,
        "the update time is this save's at"
    );
}

#[test]
fn p09_a_missing_session_time_stays_missing_and_is_never_filled_with_now() {
    let out = answer(json!({
        "mode": "merge", "project_id": "alpha", "at": T3, "base_revision": 0,
        "submitted": { "architecture": "two processes" },
        "observed": { "current_revision": 0, "current": Value::Null },
    }));
    assert_eq!(out["state"], "saved");
    assert!(
        out["times"]["session"].is_null(),
        "no session time is invented"
    );
    assert_ne!(out["times"]["session"], T3, "and certainly not now");
    assert_eq!(out["times"]["updated"], T3);
}

#[test]
fn p10_one_instant_in_two_spellings_is_equal_and_missing_is_its_own_case() {
    // T3 as Z and as +09:00 are the same instant spelled two ways.
    let mut shifted = request(
        "merge",
        json!({ "last_session": "2026-12-21T09:00:00+09:00" }),
    );
    shifted["observed"]["current"] = json!({ "last_session": T3 });
    let out = answer(shifted);
    assert_eq!(out["state"], "saved");
    assert_eq!(
        out["times"]["session_changed"], false,
        "the same instant in another timezone spelling is not a change",
    );
    // The submitted spelling is kept as submitted; nothing is rewritten.
    assert_eq!(out["times"]["session"], "2026-12-21T09:00:00+09:00");

    // An unequal instant is a change, and a missing one is neither.
    let mut later = request("merge", json!({ "last_session": T2 }));
    later["observed"]["current"] = json!({ "last_session": T3 });
    assert_eq!(answer(later)["times"]["session_changed"], true);

    let mut absent = request("merge", json!({}));
    absent["observed"]["current"] = json!({ "architecture": "two processes" });
    let out = answer(absent);
    assert!(out["times"]["session"].is_null());
    assert!(
        out["times"]["session_changed"].is_null(),
        "missing is a third answer, not false",
    );
}

#[test]
fn p11_an_unparseable_stored_time_is_kept_verbatim_and_marked_pending() {
    let mut legacy = request("merge", json!({ "architecture": "three processes" }));
    legacy["observed"]["current"] = json!({ "last_session": "last tuesday" });
    let out = answer(legacy);
    assert_eq!(out["state"], "saved");
    assert_eq!(
        out["times"]["session"], "last tuesday",
        "the original text is preserved, never replaced by now",
    );
    assert_ne!(out["times"]["session"], T3);
    assert_eq!(out["times"]["pending_conversion"], true);
    assert!(
        out["times"]["session_changed"].is_null(),
        "an unconverted time cannot be compared",
    );

    // A SUBMITTED unparseable time is a different thing: it is refused rather
    // than stored, because accepting it would replace a convertible time.
    let out = answer(request("merge", json!({ "last_session": "next friday" })));
    assert_eq!(out["state"], "refused");
    assert_eq!(
        names(&out, "refusals"),
        vec!["project_context/time_unparseable_not_replaced"],
    );
}

#[test]
fn p12_the_op_has_no_clock_so_a_read_cannot_move_a_time() {
    // Without `at` nothing can be dated, and the kernel does NOT read a clock:
    // the save is refused rather than silently stamped with now.
    let mut undated = request("merge", json!({ "architecture": "three processes" }));
    undated.as_object_mut().unwrap().remove("at");
    let out = answer(undated);
    assert_eq!(out["state"], "refused");
    assert_eq!(names(&out, "refusals"), vec!["project_context/at_absent"]);

    // Two identical requests answer identically: the op holds no state and
    // reads no clock, so nothing it returns can drift between calls.
    let once = answer(request(
        "merge",
        json!({ "architecture": "three processes" }),
    ));
    let twice = answer(request(
        "merge",
        json!({ "architecture": "three processes" }),
    ));
    assert_eq!(once, twice);
}

#[test]
fn p13_the_mode_and_the_payload_shape_are_named_refusals() {
    let mut no_mode = request("merge", json!({}));
    no_mode.as_object_mut().unwrap().remove("mode");
    assert_eq!(refusals(no_mode), vec!["project_context/mode_absent"]);

    let mut bad_mode = request("merge", json!({}));
    bad_mode["mode"] = json!("upsert");
    assert_eq!(refusals(bad_mode), vec!["project_context/mode_absent"]);

    assert_eq!(
        route("project-context", &json!(["merge"])).unwrap_err(),
        "project_context/payload_must_be_object",
    );
    assert_eq!(
        aigentry_runtime::project_context_op::dispatch("context", &json!({})).unwrap_err(),
        "project_context/unsupported_op",
    );
}

#[test]
fn p14_no_context_value_appears_in_a_refusal() {
    let mut secret = request("merge", json!({ "conventions": Value::Null }));
    secret["observed"]["current"] = json!({ "architecture": "PRIVATE-NEEDLE" });
    secret["project_id"] = json!("a".repeat(513));
    let out = answer(secret);
    let text = serde_json::to_string(&out).expect("the answer serialises");
    assert_eq!(out["state"], "refused");
    assert!(
        !text.contains("PRIVATE-NEEDLE"),
        "no stored value in a refusal"
    );
    assert!(
        !text.contains(&"a".repeat(100)),
        "not even the over-long id itself",
    );
}

#[test]
fn p15_a_read_of_a_project_with_no_stored_context_is_found_false() {
    // E03: `get` answers the stored context or `found=false`. The read shape
    // is a request that submits nothing and bases itself on nothing.
    let out = answer(json!({
        "mode": "merge", "project_id": "unknown-project", "at": T3,
        "submitted": {},
        "observed": { "current_revision": 0, "current": Value::Null },
    }));
    assert_eq!(out["state"], "found_false");
    assert!(out["resolved"].is_null(), "nothing is resolved by a read");
    // And it is NOT confused with an empty stored context, which saves.
    let present = answer(json!({
        "mode": "merge", "project_id": "alpha", "at": T3,
        "submitted": {},
        "observed": { "current_revision": 0, "current": {} },
    }));
    assert_eq!(present["state"], "saved");
    // A read invents no session time either.
    assert!(out["times"]["session"].is_null());
}
