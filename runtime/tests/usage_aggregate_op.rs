//! U29 — I06's local half: usage folded out of records the host already holds.
//!
//! Every task id, attempt id, provider and figure below is a dummy. Nothing is
//! fetched, priced, stored or sent: each case hands the kernel records and
//! checks how they are folded. `I.md:105` forbids external send before a
//! retention policy, so there is nothing here that could send.

use aigentry_runtime::route;
use serde_json::{json, Value};

/// The op's **provisional** name, in one place.
const OP: &str = "usage-aggregate";

fn ok(payload: Value) -> Value {
    route(OP, &payload).expect("answered")
}

fn err(payload: Value) -> &'static str {
    route(OP, &payload).expect_err("refused")
}

/// One usage record as a provider reported it, with every optional field left
/// out unless a case sets it.
fn usage(attempt: &str, usage_id: &str, source: &str) -> Value {
    json!({
        "kind": "usage", "task": "T-dummy", "attempt": attempt,
        "usage_id": usage_id, "source": source, "model": "m-dummy",
        "input": 10, "output": 5, "amount": 100
    })
}

/// Case 1 (I06-N). Two attempts of one task, and the end event of the second
/// arriving twice: two attempts survive, and the duplicate leaves exactly one
/// verified completion contract behind.
#[test]
fn u29_case1_two_attempts_and_a_duplicate_end_event_leave_one_contract() {
    let answer = ok(json!({
        "scope": "task T-dummy, local records only",
        "records": [
            usage("A1", "u-1", "prov-a"),
            usage("A2", "u-2", "prov-a"),
            {"kind": "end_event", "task": "T-dummy", "attempt": "A2",
             "end_event_id": "e-1", "gate": "g-dummy", "stage": "completed"},
            {"kind": "end_event", "task": "T-dummy", "attempt": "A2",
             "end_event_id": "e-1", "gate": "g-dummy", "stage": "completed"}
        ]
    }));
    let attempts = answer["attempts"].as_array().expect("attempts");
    assert_eq!(attempts.len(), 2, "two attempts stay apart: {answer}");
    let completed: Vec<&Value> = attempts
        .iter()
        .filter(|a| a["contract"] == "completed")
        .collect();
    assert_eq!(completed.len(), 1, "one verified completion contract");
    assert_eq!(
        completed[0]["end_events"], 1,
        "the duplicate folded into one"
    );
}

/// Case 2 (`I.md:103`, I06-R). One provider usage record that arrives twice is
/// one record. The second arrival may be a retry or a re-collection after an
/// interrupted write; neither makes it a second charge.
#[test]
fn u29_case2_the_same_usage_record_twice_is_counted_once() {
    let answer = ok(json!({
        "scope": "task T-dummy",
        "records": [
            usage("A1", "u-1", "prov-a"),
            usage("A1", "u-1", "prov-a"),
            // Re-collected after an interrupted record: same id again (I06-R).
            usage("A1", "u-1", "prov-a")
        ]
    }));
    let attempts = answer["attempts"].as_array().expect("attempts");
    assert_eq!(attempts.len(), 1);
    assert_eq!(
        attempts[0]["usage_records"], 1,
        "one record, seen three times"
    );
}

/// Finds one `by_source` row by its source name.
fn source_row<'a>(answer: &'a Value, source: &str) -> &'a Value {
    answer["by_source"]
        .as_array()
        .unwrap_or_else(|| panic!("by_source missing: {answer}"))
        .iter()
        .find(|row| row["source"] == source)
        .unwrap_or_else(|| panic!("no row for {source}: {answer}"))
}

/// Case 3 (I06-B). One record of three carries no amount: the known amounts are
/// summed and the missing one is **counted**, not assumed to be nothing. The
/// answer that asserts `0` is the one this case exists to prevent.
#[test]
fn u29_case3_a_missing_amount_is_counted_unconfirmed_and_never_zero() {
    let mut no_cost = usage("A1", "u-3", "prov-a");
    no_cost["amount"] = Value::Null;
    let answer = ok(json!({
        "scope": "task T-dummy",
        "records": [usage("A1", "u-1", "prov-a"), usage("A1", "u-2", "prov-a"), no_cost]
    }));
    let row = source_row(&answer, "prov-a");
    assert_eq!(
        row["amount_known"], 200,
        "the two known amounts, and only those"
    );
    assert_eq!(
        row["amount_unconfirmed"], 1,
        "the third is unconfirmed, not 0"
    );
    assert_eq!(answer["unconfirmed"], 1);
}

/// Case 4 (`I.md:101`, 미제공은 미확인). The dummy records carry no `cached` and
/// no `reasoning`. Those fields come back **absent** — not `0`, and not imputed
/// from `input` or from the other source's figures.
#[test]
fn u29_case4_an_absent_field_stays_absent_and_is_never_imputed() {
    let answer = ok(json!({
        "scope": "task T-dummy",
        "records": [usage("A1", "u-1", "prov-a"), usage("A1", "u-2", "prov-a")]
    }));
    let row = source_row(&answer, "prov-a");
    assert_eq!(row["input"], 20, "supplied, so summed");
    assert_eq!(row["cached"], Value::Null, "never supplied, so never 0");
    assert_eq!(row["reasoning"], Value::Null, "never supplied, so never 0");
    assert_ne!(
        row["cached"],
        json!(0),
        "a zero here would be a claim nobody made"
    );
}

/// Case 5 (`I.md:105`). Two sources that count the same tokens differently are
/// not added up. Both are named in `not_summable` with the reason, and the
/// answer carries **no single total at all** — there is no field to misread.
#[test]
fn u29_case5_sources_with_different_billing_inclusion_are_not_summed() {
    let mut a = usage("A1", "u-1", "prov-a");
    a["inclusion"] = json!("cached_within_input");
    let mut b = usage("A1", "u-2", "prov-b");
    b["inclusion"] = json!("cached_billed_separately");
    let answer = ok(json!({"scope": "task T-dummy", "records": [a, b]}));

    let flagged = answer["not_summable"].as_array().expect("not_summable");
    assert_eq!(
        flagged.len(),
        2,
        "both sources are named, not just one: {answer}"
    );
    let names: Vec<&Value> = flagged.iter().map(|row| &row["source"]).collect();
    assert!(names.contains(&&json!("prov-a")) && names.contains(&&json!("prov-b")));
    assert_eq!(flagged[0]["reason"], "billing_inclusion_differs");
    let object = answer.as_object().expect("an object");
    for key in object.keys() {
        assert!(!key.contains("total"), "no total may exist: {key}");
    }
}

/// Case 6 (`I.md:105`). A record carrying a prompt, a body, a secret or the
/// original environment is **refused**, not quietly stripped: stripping it
/// would mean this process had already held it. Each of the four refuses on its
/// own, so none can ride in behind another.
#[test]
fn u29_case6_a_record_carrying_a_prompt_body_secret_or_environment_is_refused() {
    for field in ["prompt", "body", "secret", "environment"] {
        let mut record = usage("A1", "u-1", "prov-a");
        record[field] = json!("dummy-content-never-stored");
        let answer = err(json!({"scope": "task T-dummy", "records": [record]}));
        assert_eq!(
            answer, "usage_aggregate/prompt_body_present",
            "{field} must be refused by name"
        );
        assert!(
            !answer.contains("dummy-content"),
            "{field} is not echoed back"
        );
    }
}

/// Case 7 (I06-X). The caller reports that writing the observation record
/// failed. It is listed as an **observation failure** — the task's own state is
/// reported exactly as the gate stated it, and nothing here reruns anything.
/// There is no field in this answer through which work could be repeated.
#[test]
fn u29_case7_a_write_failure_is_an_observation_failure_and_changes_nothing() {
    let answer = ok(json!({
        "scope": "task T-dummy",
        "records": [
            usage("A1", "u-1", "prov-a"),
            {"kind": "end_event", "task": "T-dummy", "attempt": "A1",
             "end_event_id": "e-1", "gate": "g-dummy", "stage": "pending"},
            {"kind": "observation_failure", "task": "T-dummy", "attempt": "A1",
             "reason": "record_write_failed"}
        ]
    }));
    let failures = answer["observation_failures"]
        .as_array()
        .expect("observation_failures");
    assert_eq!(failures.len(), 1, "{answer}");
    assert_eq!(failures[0]["attempt"], "A1");
    assert_eq!(failures[0]["reason"], "record_write_failed");

    let attempts = answer["attempts"].as_array().expect("attempts");
    assert_eq!(
        attempts[0]["contract"], "pending",
        "the gate's word, unchanged"
    );
    assert_eq!(
        attempts[0]["usage_records"], 1,
        "the usage still counts once"
    );
    for key in answer.as_object().expect("object").keys() {
        assert!(!key.contains("retry") && !key.contains("rerun"), "{key}");
    }
}

/// Case 8 (`I.md:103`). Collecting nothing says nothing about the work. A task
/// whose usage records are all missing still reports the gate's own word, and
/// `unresolved` is never upgraded — not by an absence of records, and not by a
/// recording failure sitting beside it.
#[test]
fn u29_case8_a_collection_failure_never_becomes_evidence_of_completion() {
    let answer = ok(json!({
        "scope": "task T-dummy, no usage record collected",
        "records": [
            {"kind": "end_event", "task": "T-dummy", "attempt": "A1",
             "end_event_id": "e-1", "gate": "g-dummy", "stage": "unresolved"},
            {"kind": "observation_failure", "task": "T-dummy", "attempt": "A1",
             "reason": "collection_failed"}
        ]
    }));
    let attempts = answer["attempts"].as_array().expect("attempts");
    assert_eq!(attempts.len(), 1);
    assert_eq!(
        attempts[0]["contract"], "unresolved",
        "the gate's word stands"
    );
    assert_ne!(attempts[0]["contract"], "completed", "never upgraded");
    assert_eq!(attempts[0]["usage_records"], 0, "nothing was collected");
    // And the empty fold asserts no amount at all, rather than a zero bill.
    assert_eq!(answer["by_source"], json!([]));
    assert_eq!(
        answer["unconfirmed"], 0,
        "no record is not an unconfirmed record"
    );
}

/// Case 9 (I06-R). A row the interrupted recording left incomplete is **named
/// in `excluded` with its reason** and kept out of the figures. Dropping it
/// silently is what this case forbids: the answer must show that something was
/// left out, or a short aggregate reads as a whole one.
#[test]
fn u29_case9_an_incomplete_row_is_excluded_and_marked_not_dropped() {
    let mut torn = usage("A1", "u-2", "prov-a");
    torn["incomplete"] = json!(true);
    let answer = ok(json!({
        "scope": "task T-dummy",
        "records": [usage("A1", "u-1", "prov-a"), torn]
    }));
    let excluded = answer["excluded"].as_array().expect("excluded");
    assert_eq!(
        excluded.len(),
        1,
        "the torn row is shown, not dropped: {answer}"
    );
    assert_eq!(excluded[0]["attempt"], "A1");
    assert_eq!(excluded[0]["reason"], "row_incomplete");
    let row = source_row(&answer, "prov-a");
    assert_eq!(row["amount_known"], 100, "only the whole row is counted");
    assert_eq!(
        row["amount_unconfirmed"], 0,
        "an excluded row is not unconfirmed"
    );
    let attempts = answer["attempts"].as_array().expect("attempts");
    assert_eq!(attempts[0]["usage_records"], 1);
}

/// Case 10 (I06-CH). A screen progress token is not a billing record. It is
/// reported on its own and never reaches the billed figures — the two numbers
/// look alike, which is exactly why the spec keeps them apart.
#[test]
fn u29_case10_screen_progress_tokens_stay_out_of_the_billing_figures() {
    let answer = ok(json!({
        "scope": "task T-dummy",
        "records": [
            usage("A1", "u-1", "prov-a"),
            {"kind": "screen_progress", "task": "T-dummy", "attempt": "A1",
             "source": "prov-a", "tokens": 999}
        ]
    }));
    let row = source_row(&answer, "prov-a");
    assert_eq!(row["input"], 10, "the progress tokens are not input");
    assert_eq!(row["output"], 5, "nor output");
    assert_eq!(row["amount_known"], 100, "nor an amount");
    assert_eq!(row["amount_unconfirmed"], 0, "nor an unconfirmed amount");
    let progress = answer["screen_progress"]
        .as_array()
        .expect("screen_progress");
    assert_eq!(progress.len(), 1, "reported, separately: {answer}");
    assert_eq!(progress[0]["source"], "prov-a");
    assert_eq!(progress[0]["tokens"], 999);
    assert_eq!(answer["unconfirmed"], 0);
}

/// Case 11 (`I.md:101`, 집계 범위). The scope is stated back verbatim, so a
/// partial aggregate can never be read as the whole; and an absent or blank
/// scope is refused rather than defaulted, because any default would be a
/// claim about coverage that the caller never made.
#[test]
fn u29_case11_the_scope_is_always_stated_back_and_never_defaulted() {
    let scope = "attempts A1 and A2 of T-dummy, local records only";
    let answer = ok(json!({"scope": scope, "records": [usage("A1", "u-1", "prov-a")]}));
    assert_eq!(answer["scope"], scope, "verbatim, not summarised");

    assert_eq!(
        err(json!({"records": [usage("A1", "u-1", "prov-a")]})),
        "usage_aggregate/scope_absent"
    );
    assert_eq!(
        err(json!({"scope": "   ", "records": []})),
        "usage_aggregate/scope_absent",
        "a blank scope states no range"
    );
}

/// The unit's own two source files, read as text. A probe that only asks the
/// built code what it does cannot see a capability it never exercised on the
/// case it was given, so the source itself is the thing asserted.
fn unit_sources() -> String {
    let base = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let kernel = std::fs::read_to_string(base.join("usage_aggregate.rs")).expect("kernel");
    let op = std::fs::read_to_string(base.join("usage_aggregate_op.rs")).expect("op");
    // Comment lines are prose about the rules, not capabilities: this module's
    // own doc says the word "randomness" precisely because it has none.
    format!("{kernel}\n{op}")
        .lines()
        .filter(|line| !line.trim_start().starts_with("//"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Case 12 (`I.md:105`). Purity, asserted structurally: nothing in this unit
/// can read a file, read a clock, open a socket, draw randomness, run a process
/// or send anything anywhere. The last of those is the one the spec is
/// strictest about — the retention location and period are undecided, so there
/// must be nothing here that *could* transmit.
#[test]
fn u29_case12_the_unit_cannot_read_a_clock_a_socket_a_file_or_send_anything() {
    let source = unit_sources();
    for capability in [
        "std::fs",
        "File::",
        "read_to_string",
        "write_all",
        "SystemTime",
        "Instant::",
        "now()",
        "TcpStream",
        "std::net",
        "UdpSocket",
        "connect(",
        "rand",
        "random",
        "std::process",
        "Command::",
        "std::env",
        "var(",
        "reqwest",
        "http",
        "send(",
    ] {
        assert!(
            !source.contains(capability),
            "{capability} must not appear in U29's sources"
        );
    }
    // And the behaviour that purity buys: the same request, twice, byte for byte.
    let payload = json!({
        "scope": "task T-dummy",
        "records": [usage("A1", "u-1", "prov-a"), usage("A2", "u-2", "prov-b")]
    });
    let first = serde_json::to_vec(&ok(payload.clone())).expect("serialized");
    let second = serde_json::to_vec(&ok(payload)).expect("serialized");
    assert_eq!(first, second, "no state, no clock, no order dependence");
}

/// Case 13 (reviewer U29-1). Two records of **one** source stating different
/// inclusions. The per-source row is this unit's only total, so a disagreement
/// inside the source is exactly the disagreement `not_summable` already refuses
/// across sources — and the answer must give the same answer: the source is
/// named, with its own reason, and **no total is reported under either
/// statement**.
#[test]
fn u29_case13_one_source_whose_records_disagree_on_inclusion_has_no_total() {
    let mut a = usage("A1", "u-1", "prov-a");
    a["inclusion"] = json!("cached_within_input");
    let mut b = usage("A1", "u-2", "prov-a");
    b["inclusion"] = json!("cached_billed_separately");
    let answer = ok(json!({"scope": "task T-dummy", "records": [a, b]}));

    let flagged = answer["not_summable"].as_array().expect("not_summable");
    let named: Vec<&Value> = flagged.iter().map(|row| &row["source"]).collect();
    assert!(
        named.contains(&&json!("prov-a")),
        "the source is named: {answer}"
    );
    assert_eq!(flagged[0]["reason"], "inclusion_differs_within_source");

    // Nothing is summed under either statement, and the inclusion itself is
    // not reported as the first record's.
    let row = source_row(&answer, "prov-a");
    for field in ["input", "cached", "output", "reasoning", "amount_known"] {
        assert_eq!(
            row[field],
            Value::Null,
            "{field} is withheld, not summed: {row}"
        );
    }
    assert_eq!(
        row["inclusion"],
        Value::Null,
        "neither statement is adopted: {row}"
    );
}

/// Case 14 (reviewer U29-1, second half). An absent inclusion is **not** the
/// same as the first record's: it is `not_stated`, a third word beside
/// `stated` and `conflicting`. A source every record of which says nothing is
/// summable — there is nothing to disagree with — but a source **mixing**
/// stated and unstated is not, because the unstated records may or may not be
/// on the stated convention and nobody knows which.
#[test]
fn u29_case14_absent_inclusion_is_not_stated_and_mixing_it_is_not_summable() {
    // (a) nothing stated anywhere: summable, and said to be unstated.
    let quiet = ok(json!({"scope": "task T-dummy", "records": [
        usage("A1", "u-1", "prov-q"), usage("A1", "u-2", "prov-q")
    ]}));
    let row = source_row(&quiet, "prov-q");
    assert_eq!(row["inclusion_state"], "not_stated", "{row}");
    assert_eq!(row["inclusion"], Value::Null);
    assert_eq!(row["input"], json!(20), "nothing to disagree with: {row}");
    assert!(quiet["not_summable"].as_array().expect("array").is_empty());

    // (b) one record states it, the other does not: not summable, no total.
    let mut stated = usage("A1", "u-1", "prov-m");
    stated["inclusion"] = json!("cached_within_input");
    let mixed = ok(json!({"scope": "task T-dummy", "records": [
        stated, usage("A1", "u-2", "prov-m")
    ]}));
    let row = source_row(&mixed, "prov-m");
    assert_eq!(row["inclusion_state"], "partly_stated", "{row}");
    assert_eq!(row["input"], Value::Null, "withheld, not summed: {row}");
    let flagged = mixed["not_summable"].as_array().expect("not_summable");
    assert_eq!(flagged[0]["source"], "prov-m", "{mixed}");
    assert_eq!(flagged[0]["reason"], "inclusion_partly_stated");
}

/// Case 15 (reviewer U29-1, the audit). `model` is the only other per-source
/// attribute the fold took from the first record. It is now compared too — but
/// its disagreement withholds the **label** and not the figures, because a
/// token count is a count of tokens whichever model produced them, so a
/// difference cannot change a total. The case holds both halves of that claim:
/// the label goes absent and is named `differs`, and the totals stand.
#[test]
fn u29_case15_records_of_one_source_naming_different_models_withhold_the_label_only() {
    let a = usage("A1", "u-1", "prov-a");
    let mut b = usage("A1", "u-2", "prov-a");
    b["model"] = json!("m-other");
    let answer = ok(json!({"scope": "task T-dummy", "records": [a, b]}));

    let row = source_row(&answer, "prov-a");
    assert_eq!(row["model"], Value::Null, "no model is picked: {row}");
    assert_eq!(row["model_state"], "differs", "{row}");
    // The figures are untouched: this is not a billing disagreement.
    assert_eq!(row["input"], json!(20), "{row}");
    assert_eq!(row["amount_known"], json!(200), "{row}");
    assert!(
        answer["not_summable"].as_array().expect("array").is_empty(),
        "a model difference does not make a source unsummable: {answer}"
    );
}
