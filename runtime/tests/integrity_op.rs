//! U14 — the integrity verdict (G09), at its JSON boundary.
//!
//! Every case here is the spec's case of the same number. The op performs no
//! IO: each fact below is one an adapter already gathered and the caller
//! declared. Nothing in this file opens a path.

use serde_json::{json, Value};

use aigentry_runtime::integrity_op;

/// The seven steps in the `G.md:199` order, as the contract states it.
fn ordered_steps() -> Vec<&'static str> {
    vec![
        "path",
        "size_limit",
        "bytes_and_format",
        "record_digest",
        "replay",
        "checkpoint_ledger",
        "manifest_completeness",
    ]
}

/// The four schema versions, each its own field. Dummy values only.
fn versions() -> Value {
    json!({
        "store_schema": "store-v3",
        "checkpoint_schema": "ckpt-v2",
        "manifest": "manifest-v7",
        "journal_layout": "journal-v1"
    })
}

/// `steps` in the observed order: the array form, which is the only form that
/// carries an order a `BTreeMap`-backed JSON object cannot.
fn steps_in_order(states: &[(&str, &str)]) -> Value {
    Value::Array(
        states
            .iter()
            .map(|(step, state)| json!({ "step": step, "state": state }))
            .collect(),
    )
}

fn all_pass() -> Value {
    steps_in_order(
        &ordered_steps()
            .into_iter()
            .map(|step| (step, "pass"))
            .collect::<Vec<_>>(),
    )
}

fn request(target_kind: &str, steps: Value) -> Value {
    json!({
        "target_kind": target_kind,
        "observed": { "steps": steps, "digests": {}, "versions": versions() },
        "cancelled": false
    })
}

fn ask(payload: &Value) -> Value {
    integrity_op::dispatch(integrity_op::OP_NAME, payload).expect("the op answers")
}

fn words(answer: &Value, field: &str) -> Vec<String> {
    answer[field]
        .as_array()
        .unwrap_or_else(|| panic!("`{field}` is an array"))
        .iter()
        .map(|item| item.as_str().expect("a step name").to_string())
        .collect()
}

/// Case 1 — every applicable step `pass` is `verified`, and the answer still
/// names the scope it observed: it is the observation of one target, not a
/// certificate (`G.md:195`).
#[test]
fn case1_all_steps_pass_is_verified_and_still_names_its_scope() {
    let answer = ask(&request("store", all_pass()));
    assert_eq!(answer["verdict"], json!("verified"));
    assert_eq!(words(&answer, "scope_checked"), ordered_steps());
    assert_eq!(words(&answer, "not_checked"), Vec::<String>::new());
    assert_eq!(answer["failures"], json!([]));
}

/// Case 2 — one step `not_checked` is `partial` and never `verified`, even
/// when every other step passed (`G.md:199`: an unperformed check is not
/// dressed up as a success).
#[test]
fn case2_one_unchecked_step_is_partial_never_verified() {
    let mut states: Vec<(&str, &str)> = ordered_steps()
        .into_iter()
        .map(|step| (step, "pass"))
        .collect();
    states[4] = ("replay", "not_checked");
    let answer = ask(&request("store", steps_in_order(&states)));
    assert_eq!(answer["verdict"], json!("partial"));
    assert_ne!(answer["verdict"], json!("verified"));
    assert_eq!(words(&answer, "not_checked"), vec!["replay"]);
    assert!(!words(&answer, "scope_checked").contains(&"replay".to_string()));
}

/// Case 3 — a step that does not apply to the target kind does not block
/// `verified`, and it is listed apart from the unchecked ones: the two are not
/// one word.
#[test]
fn case3_not_applicable_does_not_block_verified_and_is_listed_apart() {
    let mut states: Vec<(&str, &str)> = ordered_steps()
        .into_iter()
        .map(|step| (step, "pass"))
        .collect();
    states[6] = ("manifest_completeness", "not_applicable");
    let answer = ask(&request("store", steps_in_order(&states)));
    assert_eq!(answer["verdict"], json!("verified"));
    assert_eq!(
        words(&answer, "not_applicable"),
        vec!["manifest_completeness"]
    );
    assert_eq!(words(&answer, "not_checked"), Vec::<String>::new());
}

/// Case 4 — a failed digest is `failed`, the step is named, and the answer
/// carries neither an empty record nor a truncated one in its place
/// (`12-recovery.md:23` REC05).
#[test]
fn case4_a_failed_digest_is_failed_and_replaces_nothing() {
    let mut states: Vec<(&str, &str)> = ordered_steps()
        .into_iter()
        .map(|step| (step, "pass"))
        .collect();
    states[3] = ("record_digest", "fail");
    let answer = ask(&request("store", steps_in_order(&states)));
    assert_eq!(answer["verdict"], json!("failed"));
    assert_eq!(words(&answer, "failures"), vec!["record_digest"]);
    let text = answer.to_string();
    for forbidden in ["truncated", "repaired", "replaced", "empty_record"] {
        assert!(!text.contains(forbidden), "the answer must not {forbidden}");
    }
}

/// Case 5 — the four versions are four fields; any one absent is
/// `/version_absent` (`G.md:195`). One merged "version" field would say four
/// different things at once.
#[test]
fn case5_four_versions_are_four_fields_and_absence_is_refused() {
    let answer = ask(&request("store", all_pass()));
    for field in integrity_op::VERSION_FIELDS {
        assert!(
            answer["versions"].get(field).is_some(),
            "`{field}` is reported on its own"
        );
    }
    assert!(answer.get("version").is_none(), "no merged version field");

    for missing in integrity_op::VERSION_FIELDS {
        let mut payload = request("store", all_pass());
        let map = payload["observed"]["versions"]
            .as_object_mut()
            .expect("versions object");
        map.remove(missing);
        assert_eq!(
            integrity_op::dispatch(integrity_op::OP_NAME, &payload),
            Err("integrity/version_absent"),
            "{missing} absent is a refusal"
        );
    }
}

/// Case 6 — steps out of the `G.md:199` order are refused: the order is part
/// of the contract, not a presentation choice.
#[test]
fn case6_steps_out_of_contract_order_are_refused() {
    let mut order = ordered_steps();
    order.swap(1, 3);
    let states: Vec<(&str, &str)> = order.into_iter().map(|step| (step, "pass")).collect();
    let payload = request("store", steps_in_order(&states));
    assert_eq!(
        integrity_op::dispatch(integrity_op::OP_NAME, &payload),
        Err("integrity/step_out_of_order")
    );
}

/// Case 7 — a cancel reports only the scope actually checked and never marks
/// verification complete: `verified` is unreachable from this input
/// (`G.md:201`).
#[test]
fn case7_a_cancel_reports_its_scope_and_can_never_be_verified() {
    let states: Vec<(&str, &str)> = vec![
        ("path", "pass"),
        ("size_limit", "pass"),
        ("bytes_and_format", "pass"),
    ];
    let mut payload = request("store", steps_in_order(&states));
    payload["cancelled"] = json!(true);
    let answer = ask(&payload);
    assert_eq!(answer["verdict"], json!("cancelled"));
    assert_eq!(
        words(&answer, "scope_checked"),
        vec!["path", "size_limit", "bytes_and_format"]
    );
    assert_eq!(
        words(&answer, "not_checked"),
        vec![
            "record_digest",
            "replay",
            "checkpoint_ledger",
            "manifest_completeness"
        ]
    );

    // Even every applicable step passing cannot make a cancel verified.
    let mut everything = request("store", all_pass());
    everything["cancelled"] = json!(true);
    assert_eq!(ask(&everything)["verdict"], json!("cancelled"));
}

/// Case 8 — manifest completeness on a `checkpoint` target is
/// `not_applicable`, not a failure.
#[test]
fn case8_manifest_completeness_does_not_apply_to_a_checkpoint() {
    let mut states: Vec<(&str, &str)> = ordered_steps()
        .into_iter()
        .map(|step| (step, "pass"))
        .collect();
    states[6] = ("manifest_completeness", "not_applicable");
    let answer = ask(&request("checkpoint", steps_in_order(&states)));
    assert_eq!(
        words(&answer, "not_applicable"),
        vec!["manifest_completeness"]
    );
    assert_eq!(words(&answer, "failures"), Vec::<String>::new());
    assert_eq!(answer["verdict"], json!("verified"));
}

/// Case 9 — the answer carries no approval: a result is never a stand-in for
/// write authorisation after a restart (`G.md:201`).
#[test]
fn case9_the_answer_carries_no_approval_and_no_may_write() {
    let answer = ask(&request("store", all_pass()));
    let fields: Vec<&str> = answer
        .as_object()
        .expect("an object answer")
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(fields, {
        let mut pinned = integrity_op::ANSWER_FIELDS.to_vec();
        pinned.sort_unstable();
        pinned
    });
    // No field, at any depth, grants anything. ("complete" is not scanned as a
    // word: `manifest_completeness` is the name of a *check*, not a claim that
    // verification is complete.)
    for forbidden in ["approv", "may_write", "authoris", "authoriz", "permit"] {
        assert!(
            !answer.to_string().contains(forbidden),
            "`{forbidden}` has no place in a verdict"
        );
    }
}

/// Case 10 — the same facts twice are the same answer: the op stores nothing
/// and remembers nothing between calls.
#[test]
fn case10_the_same_facts_twice_are_the_same_answer() {
    let payload = request("backup", all_pass());
    assert_eq!(ask(&payload), ask(&payload));
    let mut partial = request("journal", all_pass());
    partial["observed"]["steps"][5]["state"] = json!("not_checked");
    assert_eq!(ask(&partial), ask(&partial));
    assert_ne!(ask(&payload), ask(&partial));
}

/// The named refusals of the interface, each its own word.
#[test]
fn the_refusals_are_named_and_distinct() {
    let mut unknown = request("store", all_pass());
    unknown["target_kind"] = json!("almanac");
    assert_eq!(
        integrity_op::dispatch(integrity_op::OP_NAME, &unknown),
        Err("integrity/unknown_target_kind")
    );
    assert_eq!(
        integrity_op::dispatch(integrity_op::OP_NAME, &json!([])),
        Err("integrity/payload_must_be_object")
    );
    assert_eq!(
        integrity_op::dispatch("backup-state", &request("store", all_pass())),
        Err("integrity/unsupported_op")
    );
}

/// The op is reached through the engine's own route function, without the
/// generic CLI route: the adapter's `ALLOWED_OPS` gains this name only after
/// the engine reviewer accepts the module.
#[test]
fn the_engine_route_reaches_the_op_directly() {
    let answer = aigentry_runtime::route(integrity_op::OP_NAME, &request("store", all_pass()))
        .expect("the route reaches the op");
    assert_eq!(answer["verdict"], json!("verified"));
    assert_eq!(answer["section"], json!("G09"));
}

/// U14-1 (review) — every step `not_applicable` is **not** `verified`: a
/// verdict with no step performed is the absent-reads-as-success shape that
/// `G.md:199` forbids. `verified` needs at least one step that passed.
#[test]
fn review_u14_1_all_steps_not_applicable_is_never_verified() {
    // U14b: no kind may call all seven inapplicable, so the shape this case
    // guards is now reached the only legal way — an `entry` narrowed to its
    // first four steps, none of which was performed.
    let mut states: Vec<(&str, &str)> = ordered_steps()
        .into_iter()
        .map(|step| (step, "not_applicable"))
        .collect();
    for state in states.iter_mut().take(4) {
        state.1 = "not_checked";
    }
    let answer = ask(&request("entry", steps_in_order(&states)));
    assert_ne!(answer["verdict"], json!("verified"));
    assert_eq!(answer["verdict"], json!("partial"));
    assert_eq!(words(&answer, "scope_checked"), Vec::<String>::new());
    assert_eq!(words(&answer, "not_applicable").len(), 3);
    assert_eq!(words(&answer, "not_checked").len(), 4);
}

/// U14-1, the other half: spec case 3 still holds. One `not_applicable` step
/// among passes does not block `verified`.
#[test]
fn review_u14_1_one_pass_is_enough_for_verified() {
    let mut states: Vec<(&str, &str)> = ordered_steps()
        .into_iter()
        .map(|step| (step, "not_applicable"))
        .collect();
    for state in states.iter_mut().take(4) {
        state.1 = "pass";
    }
    let answer = ask(&request("entry", steps_in_order(&states)));
    assert_eq!(answer["verdict"], json!("verified"));
    assert_eq!(
        words(&answer, "scope_checked"),
        vec!["path", "size_limit", "bytes_and_format", "record_digest"]
    );
}

/// U14-2 (review) — the object form cannot be checked for order, so the
/// answer must *say* that rather than leave `/step_out_of_order` evadable at
/// the caller's choice.
#[test]
fn review_u14_2_the_object_form_admits_its_order_was_not_observed() {
    let object_form = json!({
        "path": "pass", "size_limit": "pass", "bytes_and_format": "pass",
        "record_digest": "pass", "replay": "pass", "checkpoint_ledger": "pass",
        "manifest_completeness": "pass"
    });
    let from_object = ask(&request("store", object_form));
    assert_eq!(from_object["order_not_observed"], json!(true));
    assert_eq!(from_object["verdict"], json!("verified"));

    // The array form carries an order, and it was checked.
    let from_array = ask(&request("store", all_pass()));
    assert_eq!(from_array["order_not_observed"], json!(false));
}

/// Controller decision 2 — the verdict states the steps the **caller** marked
/// `not_applicable`, as the caller's own unchecked claim, so that a `verified`
/// resting on a single pass is visible rather than silent. The per-target-kind
/// applicability table that would let the kernel check the claim is a spec
/// question for the gap architect; until it exists, the claim is reported.
#[test]
fn decision2_the_answer_names_the_caller_declared_not_applicable_steps() {
    let mut states: Vec<(&str, &str)> = ordered_steps()
        .into_iter()
        .map(|step| (step, "not_applicable"))
        .collect();
    for state in states.iter_mut().take(4) {
        state.1 = "pass";
    }
    let answer = ask(&request("entry", steps_in_order(&states)));
    assert_eq!(answer["verdict"], json!("verified"));
    // Four passes, three steps the caller said do not apply: both readable.
    assert_eq!(words(&answer, "scope_checked").len(), 4);
    assert_eq!(words(&answer, integrity_op::DECLARED_FIELD).len(), 3);
    assert_eq!(
        words(&answer, integrity_op::DECLARED_FIELD),
        words(&answer, "not_applicable"),
        "it is the caller's claim about the same steps, stated as a claim"
    );
}

/// U14-3 (kernel review) — `cancelled` is an **observed** field. Absent is
/// `not_observed`, it is named in `not_checked`, and a verdict resting on it is
/// not `verified`: an unread cancel flag must not read as "not cancelled".
#[test]
fn review_u14_3_an_unobserved_cancel_flag_is_not_verified() {
    let mut payload = request("store", all_pass());
    payload.as_object_mut().expect("object").remove("cancelled");
    let answer = ask(&payload);
    assert_ne!(answer["verdict"], json!("verified"));
    assert_eq!(answer["verdict"], json!("partial"));
    assert!(
        words(&answer, "not_checked").contains(&integrity_op::CANCELLED_NOT_OBSERVED.to_string()),
        "the unobserved cancel is named in not_checked"
    );
    // Stated and false is a different answer from unobserved.
    let stated = ask(&request("store", all_pass()));
    assert_eq!(stated["verdict"], json!("verified"));
    assert_eq!(words(&stated, "not_checked"), Vec::<String>::new());
}

/// U14-4 (kernel review) — a `verified` whose `not_applicable` list is
/// non-empty carries a named qualifier, so nobody has to compare three lists
/// to tell `verified (7 passed)` from `verified (1 passed, 6 not applicable)`.
#[test]
fn review_u14_4_a_narrowed_verified_is_qualified_in_the_verdict() {
    let mut states: Vec<(&str, &str)> = ordered_steps()
        .into_iter()
        .map(|step| (step, "not_applicable"))
        .collect();
    for state in states.iter_mut().take(4) {
        state.1 = "pass";
    }
    let narrowed = ask(&request("entry", steps_in_order(&states)));
    assert_eq!(narrowed["verdict"], json!("verified"));
    assert_eq!(
        narrowed[integrity_op::QUALIFIER_FIELD],
        json!(integrity_op::SCOPE_NARROWED)
    );

    // The whole scope checked: the same word, and **no** qualifier.
    let whole = ask(&request("store", all_pass()));
    assert_eq!(whole["verdict"], json!("verified"));
    assert_eq!(whole[integrity_op::QUALIFIER_FIELD], Value::Null);
    assert_ne!(
        narrowed[integrity_op::QUALIFIER_FIELD],
        whole[integrity_op::QUALIFIER_FIELD],
        "the two verdicts must not render identically"
    );
}
