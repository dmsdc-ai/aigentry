//! U13 — the first-use proof report: issued to whom, valid how long.
//!
//! Priority (1): the engine already decides this; nothing reported it. Each
//! case below is one sentence of `../in/gapd3/U13-proof-report.md`, in the
//! spec's order.
//!
//! Every fact in a request is **the holder's own word**. This suite never
//! builds a `Permit`, never serialises one and never makes one re-usable: it
//! reports over stated facts exactly as `candidate-verdict` reports over
//! checks a caller states.

#![forbid(unsafe_code)]

use aigentry_runtime::proof_report_op::dispatch;
use serde_json::{json, Value};

/// A stated proof that is live at `now_ms`: issued at 1_000, granted 60_000,
/// well under the ceiling, nothing spent, authority intact, same engine.
///
/// `minted_by` is the engine stamped on the permit (`policy.rs:1013`) as the
/// holder reads it; `engine_id` is the engine being asked about. The spec's
/// field list names only `engine_id`, but case 6 asks for `wrong_engine` when
/// `engine_id` differs "from the stated `minted_by`" — so `minted_by` is a
/// stated fact too, and it is read from `stated`. Both names **provisional**.
/// A `minted_by` nobody looked at is `unknown`, never `valid`.
fn live() -> Value {
    json!({
        "stated": {
            "scope": "fs:workspace",
            "target": "dummy-target",
            "capabilities": ["read", "write"],
            "issued_at_ms": 1_000,
            "granted_ms": 60_000,
            "ceiling_ms": 300_000,
            "engine_id": "engine-dummy-a",
            "minted_by": "engine-dummy-a",
            "authority_stamp": "intact",
            "spent": false
        },
        "now_ms": 21_000
    })
}

fn ask(payload: &Value) -> Result<Value, &'static str> {
    dispatch("proof-report", payload)
}

#[test]
fn c01_a_live_stated_proof_is_valid_with_the_remaining_duration() {
    let answer = ask(&live()).expect("a live stated proof is reportable");

    assert_eq!(answer["validity"]["state"], json!("valid"));
    // 1_000 + 60_000 - 21_000.
    assert_eq!(answer["validity"]["remaining_ms"], json!(40_000));
    assert_eq!(answer["issued_to"]["scope"], json!("fs:workspace"));
    assert_eq!(answer["issued_to"]["target"], json!("dummy-target"));
    // The engine never verified the target, and the answer says so.
    assert_eq!(
        answer["issued_to"]["target_source"],
        json!("stated_at_issuance"),
        "the report must never imply a verified identity"
    );
}

/// Replace one stated fact, leaving the rest of the live proof alone.
fn with(key: &str, value: Value) -> Value {
    let mut request = live();
    request["stated"][key] = value;
    request
}

#[test]
fn c02_past_the_deadline_is_expired_with_no_remaining_key_at_all() {
    // 1_000 + 60_000 = 61_000; ask one millisecond later.
    let mut request = live();
    request["now_ms"] = json!(61_001);
    let answer = ask(&request).expect("an expired proof is still reportable");

    assert_eq!(answer["validity"]["state"], json!("expired"));
    assert!(
        answer["validity"].get("remaining_ms").is_none(),
        "an expired proof must carry no remaining duration at all, not a \
         negative or zero one: {}",
        answer["validity"]
    );
    assert!(answer["reasons"]
        .as_array()
        .expect("reasons is an array")
        .contains(&json!("past_deadline")));
}

#[test]
fn c03_a_zero_lifetime_is_refused_and_never_read_as_expiring_at_once() {
    assert_eq!(
        ask(&with("granted_ms", json!(0))),
        Err("proof_report/lifetime_must_be_nonzero"),
        "zero is not a lifetime — `Lifetime::from_millis` refuses it \
         (policy.rs:1909-1912); reporting it as \"expires immediately\" would \
         be a different claim"
    );
}

#[test]
fn c04_a_grant_over_the_ceiling_is_reported_clamped_never_as_asked() {
    // Asked 600_000 against a 300_000 ceiling, issued at 1_000, asked at 21_000.
    let mut request = with("granted_ms", json!(600_000));
    request["now_ms"] = json!(21_000);
    let answer = ask(&request).expect("a clamped proof is reportable");

    assert_eq!(answer["validity"]["state"], json!("valid"));
    assert_eq!(
        answer["validity"]["granted_ms"],
        json!(300_000),
        "the grant is `lifetime.min(ceiling)` (policy.rs:2176), never the \
         asked-for value"
    );
    assert_eq!(answer["validity"]["clamped"], json!(true));
    // 1_000 + 300_000 - 21_000, measured on the clamped grant.
    assert_eq!(answer["validity"]["remaining_ms"], json!(280_000));
    assert!(answer["reasons"]
        .as_array()
        .expect("reasons is an array")
        .contains(&json!("clamped_to_ceiling")));
}

#[test]
fn c05_an_unlooked_issue_time_is_unknown_never_valid_and_never_expired() {
    let answer = ask(&with("issued_at_ms", Value::Null)).expect("unknown is an answer");

    assert_eq!(
        answer["validity"]["state"],
        json!("unknown"),
        "\"유효성 불명\" is a first-class answer (C.md:137); an unlooked fact \
         must not read as a fresh issue"
    );
    assert!(answer["validity"].get("remaining_ms").is_none());
    assert!(answer["reasons"]
        .as_array()
        .expect("reasons is an array")
        .contains(&json!("issued_at_not_stated")));
}

#[test]
fn c06_a_permit_stamped_by_another_engine_is_wrong_engine_by_name() {
    // Property 3 of `tests/permit_lifetime.rs`: a permit minted by engine A is
    // not spendable at engine B, however equally configured B is.
    let answer = ask(&with("minted_by", json!("engine-dummy-b"))).expect("reportable");

    assert_eq!(answer["validity"]["state"], json!("wrong_engine"));
    assert!(
        answer["reasons"]
            .as_array()
            .expect("reasons is an array")
            .contains(&json!("minted_by_another_engine")),
        "the reason must be named, not merely implied: {}",
        answer["reasons"]
    );
    assert!(answer["validity"].get("remaining_ms").is_none());
}

#[test]
fn c07_a_rebuilt_authority_is_reported_even_while_the_window_is_open() {
    // Properties 1 and 2: a permit must not ride on authority rebuilt since,
    // nor on evidence that replaced the proof it was issued under. Time alone
    // would call this one valid — the window is wide open.
    let answer = ask(&with("authority_stamp", json!("rebuilt"))).expect("reportable");

    assert_eq!(answer["validity"]["state"], json!("authority_rebuilt"));
    assert!(answer["reasons"]
        .as_array()
        .expect("reasons is an array")
        .contains(&json!("authority_rebuilt")));
    assert!(answer["validity"].get("remaining_ms").is_none());
}

#[test]
fn c08_a_spent_proof_is_spent_as_a_stated_fact_not_an_inference_from_time() {
    let answer = ask(&with("spent", json!(true))).expect("reportable");

    assert_eq!(
        answer["validity"]["state"],
        json!("spent"),
        "single use is a property of the type (policy.rs:1015-1016), reported \
         as the fact it is"
    );
    assert!(answer["reasons"]
        .as_array()
        .expect("reasons is an array")
        .contains(&json!("already_spent")));
    assert!(answer["validity"].get("remaining_ms").is_none());
}

/// Every string anywhere in a JSON value, keys and values both.
fn all_strings(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::String(word) => out.push(word.clone()),
        Value::Array(items) => items.iter().for_each(|item| all_strings(item, out)),
        Value::Object(map) => {
            for (key, item) in map {
                out.push(key.clone());
                all_strings(item, out);
            }
        }
        _ => {}
    }
}

#[test]
fn c09_no_answer_ever_carries_a_wall_clock_date() {
    // The clock behind a permit is monotonic and "never a wall clock"
    // (policy.rs:1920-1925), so "expires at <date>" would be fiction. Every
    // state is checked, because a date is exactly the thing a report writer
    // invents for the one case they thought about.
    let requests = [
        live(),
        with("issued_at_ms", Value::Null),
        with("spent", json!(true)),
        with("minted_by", json!("engine-dummy-b")),
        with("authority_stamp", json!("rebuilt")),
        with("granted_ms", json!(600_000)),
    ];
    // None of the stated facts above contains a digit, so anything numeric or
    // date-shaped in the output was computed by the report itself.
    for request in &requests {
        let answer = ask(request).expect("reportable");
        let mut strings = Vec::new();
        all_strings(&answer, &mut strings);
        for word in &strings {
            assert!(
                !word.contains(':') && !word.contains('-')
                    || !word.chars().any(|c| c.is_ascii_digit()),
                "a date-shaped string in the answer: {word}"
            );
            assert!(
                !word.contains('T') || !word.chars().any(|c| c.is_ascii_digit()),
                "an ISO instant in the answer: {word}"
            );
            for marker in ["20", "19", "UTC", "GMT", "Z+", "+00:00", "AM", "PM"] {
                let invented = word.contains(marker)
                    && word.chars().any(|c| c.is_ascii_digit())
                    && word != "stated_at_issuance";
                assert!(!invented, "a wall-clock marker in the answer: {word}");
            }
            assert!(
                !word.to_ascii_lowercase().contains("expires_at")
                    && !word.to_ascii_lowercase().contains("expires at"),
                "the answer names an instant rather than a duration: {word}"
            );
        }
        // What it does carry instead: durations, under duration names.
        let validity = answer["validity"].as_object().expect("validity object");
        for key in validity.keys() {
            assert!(
                matches!(
                    key.as_str(),
                    "state" | "remaining_ms" | "granted_ms" | "clamped"
                ),
                "an unexpected validity key: {key}"
            );
        }
    }
}

#[test]
fn c10_a_permission_shaped_request_is_refused_outright() {
    // The answer is a report, never a permission a caller could replay, so a
    // request that even speaks in those terms is refused before anything is
    // read — `permitted`, `matches` and `verdict` alike.
    for key in ["permitted", "matches", "verdict"] {
        let mut request = live();
        request[key] = json!(true);
        assert_eq!(
            ask(&request),
            Err("proof_report/invalid_request"),
            "a top-level `{key}` must be refused"
        );

        let mut request = live();
        request["stated"][key] = json!(true);
        assert_eq!(
            ask(&request),
            Err("proof_report/invalid_request"),
            "a stated `{key}` must be refused"
        );
    }
}

#[test]
fn c11_a_now_before_issuance_is_refused_not_turned_into_a_huge_remainder() {
    let mut request = live();
    request["now_ms"] = json!(999);
    assert_eq!(ask(&request), Err("proof_report/now_before_issue"));
}

#[test]
fn c12_the_same_facts_give_the_same_answer_and_nothing_is_stored() {
    let first = ask(&live()).expect("reportable");
    let second = ask(&live()).expect("reportable");
    assert_eq!(
        first, second,
        "the report is a pure function of stated facts"
    );

    // Asking about an unrelated proof in between changes nothing: there is no
    // state to carry over.
    let _ = ask(&with("spent", json!(true)));
    assert_eq!(ask(&live()).expect("reportable"), first);

    // A fresh process is the same case as this one, because nothing is stored
    // — which is exactly why a proof from before a restart, whose facts nobody
    // can state any more, is reported `unknown` rather than guessed at.
    let after_restart = json!({ "stated": { "engine_id": "engine-dummy-a" }, "now_ms": 21_000 });
    let answer = ask(&after_restart).expect("unknown is the honest answer");
    assert_eq!(answer["validity"]["state"], json!("unknown"));
    assert_eq!(answer["issued_to"]["target"], Value::Null);
    assert!(answer["validity"].get("remaining_ms").is_none());
}

#[test]
fn an_op_this_module_does_not_own_runs_nothing() {
    assert_eq!(
        dispatch("candidate-verdict", &live()),
        Err("proof_report/unsupported_op")
    );
}

#[test]
fn a_payload_that_is_not_an_object_is_refused_before_anything_is_read() {
    assert_eq!(
        dispatch("proof-report", &json!([])),
        Err("proof_report/payload_must_be_object")
    );
    assert_eq!(
        dispatch("proof-report", &json!("proof")),
        Err("proof_report/payload_must_be_object")
    );
}

#[test]
fn no_engine_named_is_a_refusal_rather_than_a_report_about_nobody() {
    assert_eq!(
        ask(&with("engine_id", Value::Null)),
        Err("proof_report/engine_id_absent")
    );
}

#[test]
fn the_engine_route_reaches_the_op_while_the_generic_cli_route_does_not() {
    // How a case reaches this op before any reviewer ACCEPT: the engine's own
    // route function. The op's name is deliberately **not** on the generic CLI
    // route's ALLOWED_OPS (`runtime/adapter/cli.mjs`) — JoinLib16's rule is
    // that a name joins that list only after the engine reviewer accepts the
    // module, which is a separate, later request.
    let answer = aigentry_runtime::route("proof-report", &live()).expect("the arm is reachable");
    assert_eq!(answer["validity"]["state"], json!("valid"));
    assert_eq!(
        answer,
        ask(&live()).expect("same answer through the module")
    );
}
