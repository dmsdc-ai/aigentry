//! A08 — five outcomes that are not one word, at the JSON boundary.

use aigentry_runtime::failure_op::dispatch;
use serde_json::json;

#[test]
fn case1_a_failed_operation_with_commit_observed_false_offers_a_retry() {
    let answer = dispatch(
        "failure",
        &json!({
            "outcome": "failed",
            "committed": "no",
            "retry": "safe",
            "surfaces": ["cli"],
            "request_id": "r-1"
        }),
    )
    .expect("a stated failure classifies");
    assert_eq!(answer["outcome"], "failed");
    assert_eq!(answer["safe_action"]["kind"], "retry");
}

/// Every string the report renders, so "the word appears nowhere" can be
/// asserted field by field rather than against one serialisation.
fn every_string(value: &serde_json::Value, out: &mut Vec<String>) {
    match value {
        serde_json::Value::String(text) => out.push(text.clone()),
        serde_json::Value::Array(items) => items.iter().for_each(|i| every_string(i, out)),
        serde_json::Value::Object(map) => {
            for (key, item) in map {
                out.push(key.clone());
                every_string(item, out);
            }
        }
        _ => {}
    }
}

#[test]
fn case2_a_cancellation_is_not_a_failure_and_the_word_failed_appears_nowhere() {
    let answer = dispatch(
        "failure",
        &json!({
            "outcome": "cancelled_by_user",
            "committed": "no",
            "retry": "safe",
            "surfaces": ["cli", "mcp", "http", "sdk"],
            "request_id": "r-2"
        }),
    )
    .expect("a cancellation classifies");
    assert_eq!(answer["outcome"], "cancelled_by_user");
    let mut strings = Vec::new();
    every_string(&answer, &mut strings);
    for text in &strings {
        assert!(
            !text.to_lowercase().contains("fail"),
            "a cancellation is rendered with the word {text:?}"
        );
    }
}

#[test]
fn case4_an_unsupported_operation_has_no_retry_and_no_commit_question() {
    let answer = dispatch(
        "failure",
        &json!({
            "outcome": "unsupported",
            "surfaces": ["cli", "http"],
            "request_id": "r-4"
        }),
    )
    .expect("an unsupported operation classifies");
    assert_eq!(answer["outcome"], "unsupported");
    assert_eq!(answer["safe_action"]["kind"], "nothing_to_do");
    assert_eq!(answer["committed"], "not_observed");
    assert_eq!(answer["retry"], "not_observed");

    // Nothing was attempted, so attempt facts are refused rather than kept.
    let refused = dispatch(
        "failure",
        &json!({
            "outcome": "unsupported",
            "committed": "no",
            "surfaces": ["cli"],
            "request_id": "r-4b"
        }),
    );
    assert_eq!(refused, Err("failure/unsupported-with-attempt-facts"));
}

#[test]
fn case5_a_partly_done_operation_names_what_completed_and_is_neither_end() {
    let answer = dispatch(
        "failure",
        &json!({
            "outcome": "partly_done",
            "committed": "yes",
            "retry": "safe",
            "completed_part": "first of two steps",
            "surfaces": ["sdk"],
            "request_id": "r-5"
        }),
    )
    .expect("a partly done operation classifies");
    assert_eq!(answer["outcome"], "partly_done");
    assert_eq!(answer["completed_part"], "first of two steps");
    assert_ne!(answer["outcome"], "failed");
    assert_ne!(answer["outcome"], "ok");

    // Unnamed, it is not a usable answer.
    let refused = dispatch(
        "failure",
        &json!({
            "outcome": "partly_done",
            "surfaces": ["sdk"],
            "request_id": "r-5b"
        }),
    );
    assert_eq!(refused, Err("failure/partly-done-without-completed"));
}

#[test]
fn case6_duplicate_notifications_of_one_request_are_one_report() {
    let payload = json!({
        "outcome": "failed",
        "committed": "no",
        "retry": "safe",
        "surfaces": ["cli"],
        "request_id": "r-6"
    });
    let first = dispatch("failure", &payload).expect("classifies");
    let second = dispatch("failure", &payload).expect("classifies again");
    assert_eq!(first, second, "one request did not produce one report");
    assert_eq!(first["request_id"], "r-6");
}

#[test]
fn case7_hostile_a_token_a_body_and_a_private_path_reach_no_field() {
    const TOKEN: &str = "sk-dummy-0000000000000000";
    const BODY: &str = "{\"prompt\":\"dummy request body\"}";
    const PRIVATE_PATH: &str = "/home/dummy/.config/private/store.db";
    let answer = dispatch(
        "failure",
        &json!({
            "outcome": "failed",
            "committed": "no",
            "retry": "unsafe",
            "surfaces": ["cli", "http"],
            "request_id": "r-7",
            "token": TOKEN,
            "body": BODY,
            "path": PRIVATE_PATH,
            "detail": format!("{TOKEN} {BODY} {PRIVATE_PATH}")
        }),
    )
    .expect("the facts still classify");
    let mut strings = Vec::new();
    every_string(&answer, &mut strings);
    for text in &strings {
        for secret in [TOKEN, BODY, PRIVATE_PATH] {
            assert!(
                !text.contains(secret),
                "{secret:?} reached the report in field value {text:?}"
            );
        }
        assert!(!text.contains("sk-"), "a token prefix reached {text:?}");
        assert!(
            !text.contains('/') || text == "r-7",
            "a path reached {text:?}"
        );
    }
}

#[test]
fn case8_hostile_a_caller_supplied_numeric_code_is_refused() {
    for field in [
        "code",
        "exit_code",
        "status",
        "http_status",
        "errno",
        "codes",
    ] {
        let mut payload = json!({
            "outcome": "failed",
            "committed": "no",
            "retry": "safe",
            "surfaces": ["cli"],
            "request_id": "r-8"
        });
        payload[field] = json!(42);
        assert_eq!(
            dispatch("failure", &payload),
            Err("failure/caller-supplied-code"),
            "a code offered in {field:?} was not refused"
        );
    }
}

#[test]
fn case9_hostile_an_unknown_surface_is_refused_not_given_the_clis_codes() {
    for word in ["grpc", "CLI", "", "cli "] {
        let answer = dispatch(
            "failure",
            &json!({
                "outcome": "failed",
                "committed": "no",
                "retry": "safe",
                "surfaces": [word],
                "request_id": "r-9"
            }),
        );
        assert_eq!(
            answer,
            Err("failure/unknown-surface"),
            "surface {word:?} was accepted"
        );
    }
}

#[test]
fn case10_the_four_surfaces_are_looked_up_independently_and_may_differ() {
    let answer = dispatch(
        "failure",
        &json!({
            "outcome": "failed",
            "committed": "no",
            "retry": "unsafe",
            "surfaces": ["cli", "mcp", "http", "sdk"],
            "request_id": "r-10"
        }),
    )
    .expect("one outcome, four surfaces");
    let codes = answer["codes"].as_array().expect("codes is a list");
    assert_eq!(codes.len(), 4);

    // Each surface answers in its own shape. Four kinds, not one string: an
    // exception name, a tool error, a status and an exit value stay apart.
    let kinds: Vec<&str> = codes.iter().map(|c| c["kind"].as_str().unwrap()).collect();
    assert_eq!(
        kinds,
        vec!["cli_exit", "mcp_error", "http_status", "sdk_exception"],
        "the surfaces were not rendered in their own shapes"
    );
    assert_eq!(codes[0]["exit"], 1);
    assert_eq!(codes[1]["error"], "tool_error");
    assert_eq!(codes[2]["status"], 500);
    assert_eq!(codes[3]["exception"], "OperationFailed");

    // Independently: an outcome one surface has no code for leaves that
    // surface saying so, and does not take another's.
    let cancelled = dispatch(
        "failure",
        &json!({
            "outcome": "cancelled_by_user",
            "surfaces": ["cli", "mcp"],
            "request_id": "r-10b"
        }),
    )
    .expect("a cancellation classifies");
    let rows = cancelled["codes"].as_array().unwrap();
    assert_eq!(rows[0]["kind"], "none_for_this_surface");
    assert_eq!(rows[1]["error"], "tool_cancelled");
}

#[test]
fn case3_an_unobserved_commit_admits_only_a_read_only_action() {
    // The whole input space, not one example: whatever the outcome and
    // whatever retry safety was stated, a commit nobody observed must never
    // produce an action that changes something. A single example would pass
    // even if the rule were deleted, because most arms happen to be read-only
    // anyway — so this walks all of them.
    let outcomes = [
        "failed",
        "cancelled_by_user",
        "result_unknown",
        "partly_done",
    ];
    let retries = ["safe", "unsafe", "not_observed"];
    let mut checked = 0;
    for outcome in outcomes {
        for retry in retries {
            let answer = dispatch(
                "failure",
                &json!({
                    "outcome": outcome,
                    "committed": "not_observed",
                    "retry": retry,
                    "completed_part": "first of two steps",
                    "surfaces": ["cli"],
                    "request_id": "r-3"
                }),
            )
            .expect("an unobserved commit classifies");
            assert_eq!(
                answer["safe_action"]["read_only"], true,
                "{outcome} with retry {retry} produced a changing action on an \
                 unobserved commit: {}",
                answer["safe_action"]["kind"]
            );
            assert_ne!(answer["safe_action"]["kind"], "retry");
            assert_ne!(answer["safe_action"]["kind"], "resume");
            checked += 1;
        }
    }
    assert_eq!(checked, 12, "the input space walked was not the whole one");

    // And an observed commit is still allowed a changing action, so the rule
    // above is a constraint and not a blanket refusal to offer anything.
    let observed = dispatch(
        "failure",
        &json!({
            "outcome": "failed",
            "committed": "no",
            "retry": "safe",
            "surfaces": ["cli"],
            "request_id": "r-3b"
        }),
    )
    .expect("an observed commit classifies");
    assert_eq!(observed["safe_action"]["read_only"], false);
}
