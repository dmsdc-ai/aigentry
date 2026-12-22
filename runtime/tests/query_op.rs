//! E02 — contract cases for the query kernel and its JSON boundary.
//!
//! The rule every case here serves: an empty list is an answer about a store,
//! and this kernel may only give one when it actually looked. A snapshot
//! nobody supplied, a scope nobody stated and a generation that moved under
//! the read each get their own word, and none of them is an empty result.

use serde_json::{json, Value};

use aigentry_runtime::query_op::dispatch;

fn ask(payload: Value) -> Result<Value, &'static str> {
    dispatch("query", &payload)
}

fn ok(payload: Value) -> Value {
    ask(payload).expect("the boundary refused a well-formed request")
}

fn entry(id: &str, category: &str, scope: &str, generation: u64) -> Value {
    json!({
        "id": id,
        "category": category,
        "source": "notes",
        "scope": scope,
        "recorded_at": 100,
        "tags": ["alpha"],
        "generation": generation,
    })
}

fn snapshot(generation: u64, entries: Vec<Value>) -> Value {
    json!({ "generation": generation, "entries": entries })
}

fn ids(answer: &Value) -> Vec<String> {
    answer["entries"]
        .as_array()
        .expect("an answer with entries")
        .iter()
        .map(|e| e["id"].as_str().expect("an id").to_string())
        .collect()
}

#[test]
fn case1_one_scope_and_no_filter_answers_every_entry_of_that_scope() {
    let answer = ok(json!({
        "snapshot": snapshot(7, vec![
            entry("a", "decision", "user", 7),
            entry("b", "note", "user", 7),
            entry("c", "decision", "user", 7),
        ]),
        "filter": { "scopes": ["user"] },
    }));

    assert_eq!(answer["state"], "entries");
    assert_eq!(ids(&answer), ["a", "b", "c"]);
    assert_eq!(answer["generation"], 7);
    assert_eq!(answer["scope_applied"], json!(["user"]));
    assert_eq!(answer["completeness"], "complete");
}

#[test]
fn case2_a_category_filter_narrows_and_the_answer_names_the_scope_in_force() {
    let answer = ok(json!({
        "snapshot": snapshot(7, vec![
            entry("a", "decision", "user", 7),
            entry("b", "note", "user", 7),
            entry("c", "decision", "user", 7),
        ]),
        "filter": { "scopes": ["user"], "category": "decision" },
    }));

    assert_eq!(ids(&answer), ["a", "c"]);
    assert_eq!(answer["scope_applied"], json!(["user"]));
    assert_eq!(answer["matched"], 2);
}

#[test]
fn case3_no_scope_stated_is_unconfirmed_and_never_every_entry() {
    for filter in [json!({}), json!({ "scopes": [] }), Value::Null] {
        let answer = ok(json!({
            "snapshot": snapshot(7, vec![
                entry("a", "decision", "user", 7),
                entry("b", "decision", "app:dustcraw", 7),
            ]),
            "filter": filter,
        }));
        assert_eq!(answer["state"], "unconfirmed");
        assert_eq!(answer["reason"], "scope_not_stated");
        assert_eq!(
            answer["entries"],
            Value::Null,
            "an unconfirmed read has no list"
        );
        assert_eq!(answer["storable_as_complete"], false);
    }
}

#[test]
fn case4_a_stated_scope_with_nothing_in_it_is_an_empty_list_not_an_unconfirmed() {
    let answer = ok(json!({
        "snapshot": snapshot(7, vec![
            entry("a", "decision", "app:dustcraw", 7),
            entry("b", "note", "app:dustcraw", 7),
        ]),
        "filter": { "scopes": ["user"] },
    }));

    // Somebody looked, under a scope somebody stated, and there is nothing.
    assert_eq!(answer["state"], "entries");
    assert_eq!(answer["entries"], json!([]));
    assert_eq!(answer["matched"], 0);
    assert_eq!(answer["scope_applied"], json!(["user"]));
    assert_eq!(answer["completeness"], "complete");
}

#[test]
fn case4b_one_scope_never_answers_for_the_other() {
    let both = vec![
        entry("mine", "decision", "user", 7),
        entry("theirs", "decision", "app:dustcraw", 7),
    ];
    let user =
        ok(json!({ "snapshot": snapshot(7, both.clone()), "filter": { "scopes": ["user"] } }));
    assert_eq!(ids(&user), ["mine"]);
    let app = ok(json!({
        "snapshot": snapshot(7, both),
        "filter": { "scopes": ["app:dustcraw"] },
    }));
    assert_eq!(ids(&app), ["theirs"]);
}

#[test]
fn case5_two_generations_seen_during_the_read_are_never_merged() {
    let answer = ok(json!({
        "snapshot": snapshot(7, vec![
            entry("a", "decision", "user", 7),
            entry("b", "decision", "user", 8),
        ]),
        "filter": { "scopes": ["user"] },
    }));

    assert_eq!(answer["state"], "unconfirmed");
    assert_eq!(answer["reason"], "generation_changed_during_read");
    assert_eq!(
        answer["entries"],
        Value::Null,
        "the two versions were spliced"
    );
}

#[test]
fn case5b_no_snapshot_at_all_is_not_observed_and_not_an_empty_store() {
    for payload in [
        json!({ "filter": { "scopes": ["user"] } }),
        json!({ "snapshot": Value::Null, "filter": { "scopes": ["user"] } }),
    ] {
        let answer = ok(payload);
        assert_eq!(answer["state"], "unconfirmed");
        assert_eq!(answer["reason"], "snapshot_not_observed");
        assert_eq!(answer["entries"], Value::Null);
    }
    // and a snapshot that WAS taken and holds nothing is the other answer
    let looked = ok(json!({
        "snapshot": { "generation": 7, "entries": [] },
        "filter": { "scopes": ["user"] },
    }));
    assert_eq!(looked["state"], "entries");
    assert_eq!(looked["entries"], json!([]));
}

#[test]
fn case6_a_cancelled_read_is_marked_partial_and_is_not_storable_as_complete() {
    let mut snap = snapshot(
        7,
        vec![
            entry("a", "decision", "user", 7),
            entry("b", "decision", "user", 7),
        ],
    );
    snap["cancelled"] = json!(true);
    let answer = ok(json!({ "snapshot": snap, "filter": { "scopes": ["user"] } }));

    assert_eq!(answer["state"], "entries");
    assert_eq!(
        ids(&answer),
        ["a", "b"],
        "what was gathered is still returned"
    );
    assert_eq!(answer["completeness"], "partial");
    assert_eq!(answer["storable_as_complete"], false);
}

#[test]
fn case6b_a_read_cancelled_before_anything_was_gathered_is_unconfirmed() {
    let answer = ok(json!({
        "snapshot": { "generation": 7, "entries": [], "cancelled": true },
        "filter": { "scopes": ["user"] },
    }));
    assert_eq!(answer["state"], "unconfirmed");
    assert_eq!(answer["reason"], "cancelled_mid_read");
}

#[test]
fn case7_a_since_that_is_not_a_whole_instant_is_refused_never_read_as_zero() {
    // Reading any of these as 0 would widen the window to the whole store,
    // which is the opposite of what the caller asked for.
    // `1e400` cannot be written as a Rust literal at all; it arrives the way a
    // caller would actually send it, as JSON text.
    let overflowing: Value = serde_json::from_str("1e400").expect("json parses it");
    for bad in [
        json!("100"),
        json!(1.5),
        json!(100.0),
        json!(-1),
        overflowing,
        json!(true),
    ] {
        let refusal = ask(json!({
            "snapshot": snapshot(7, vec![entry("a", "decision", "user", 7)]),
            "filter": { "scopes": ["user"], "since": bad.clone() },
        }))
        .expect_err("a since that is not a whole instant must be refused");
        assert_eq!(
            refusal, "query/invalid-since",
            "refused {bad} by the wrong name"
        );
    }
    // the honest one still works, and still excludes what is older
    let answer = ok(json!({
        "snapshot": snapshot(7, vec![
            entry("old", "decision", "user", 7),
            json!({ "id": "new", "category": "decision", "source": "notes",
                    "scope": "user", "recorded_at": 500, "tags": [], "generation": 7 }),
        ]),
        "filter": { "scopes": ["user"], "since": 200 },
    }));
    assert_eq!(ids(&answer), ["new"]);
}

#[test]
fn case8_a_word_that_is_not_a_scope_is_refused_never_read_as_every_scope() {
    for bad in [
        json!("*"),
        json!("all"),
        json!(""),
        json!("app:"),
        json!("App:Dustcraw"),
        json!("user "),
        json!("app:dust craw"),
        json!(7),
    ] {
        let refusal = ask(json!({
            "snapshot": snapshot(7, vec![entry("a", "decision", "user", 7)]),
            "filter": { "scopes": [bad.clone()] },
        }))
        .expect_err("a word that is not a scope must be refused");
        assert_eq!(
            refusal, "query/invalid-scope",
            "refused {bad} by the wrong name"
        );
    }
}

#[test]
fn case9_limit_zero_is_zero_entries_and_is_not_no_limit() {
    let snap = snapshot(
        7,
        vec![
            entry("a", "decision", "user", 7),
            entry("b", "decision", "user", 7),
        ],
    );
    let none =
        ok(json!({ "snapshot": snap.clone(), "filter": { "scopes": ["user"] }, "limit": 0 }));
    assert_eq!(none["entries"], json!([]), "limit 0 must not mean no limit");
    assert_eq!(none["matched"], 0);
    // and a cut answer says it is cut, rather than passing for the whole set
    assert_eq!(none["completeness"], "partial");
    assert_eq!(none["storable_as_complete"], false);

    let one = ok(json!({ "snapshot": snap.clone(), "filter": { "scopes": ["user"] }, "limit": 1 }));
    assert_eq!(ids(&one), ["a"]);
    assert_eq!(one["completeness"], "partial");

    let all = ok(json!({ "snapshot": snap, "filter": { "scopes": ["user"] }, "limit": 2 }));
    assert_eq!(ids(&all), ["a", "b"]);
    assert_eq!(all["completeness"], "complete");
}

#[test]
fn case10_the_kernel_performs_no_update_key_generation_sync_or_install() {
    // Asserted structurally, because "it does none of those things" is only
    // credible if it cannot: the kernel has no IO at all, so there is nothing
    // for it to update, generate, synchronise or install with.
    let source = include_str!("../src/query.rs");
    for forbidden in [
        "std::fs",
        "std::net",
        "std::process",
        "std::env",
        "std::io",
        "File::",
        "Command::",
        "spawn",
        "read_to_string",
        "write",
    ] {
        for line in source.lines() {
            let code = line.trim_start();
            if code.starts_with("//") || code.starts_with("*") || code.starts_with("/*") {
                continue; // the documentation may name them
            }
            assert!(
                !code.contains(forbidden),
                "the kernel reaches for {forbidden}: {code}"
            );
        }
    }
    // and the only crate it pulls in is the standard library's collections
    let uses: Vec<&str> = source
        .lines()
        .map(str::trim_start)
        .filter(|l| l.starts_with("use "))
        .collect();
    assert_eq!(
        uses,
        ["use std::collections::BTreeSet;"],
        "the kernel grew a dependency"
    );
}

#[test]
fn case11_an_op_this_boundary_does_not_own_runs_nothing() {
    assert_eq!(
        dispatch("events-query", &json!({})),
        Err("query/unsupported-op")
    );
    assert_eq!(dispatch("", &json!({})), Err("query/unsupported-op"));
    assert_eq!(ask(json!([])), Err("query/payload-must-be-object"));
}

#[test]
fn case12_every_field_beyond_the_stated_shape_is_declared_where_a_caller_reads_it() {
    // A caller writing against the stated shape is broken by a silent superset,
    // not by the extra fields themselves. So every field and type this boundary
    // adds has to be named in the boundary's own declaration block, and the
    // block has to be in the file a caller reads to use it.
    let source = include_str!("../src/query_op.rs");
    // The block is the documentation that follows the marker, and only that:
    // reading on into the code would let the code itself satisfy the check.
    let after = source
        .split("BEYOND THE STATED SHAPE")
        .nth(1)
        .expect("the boundary declares nothing beyond the stated shape");
    let block: String = after
        .lines()
        .skip(1) // the remainder of the heading line itself
        .take_while(|line| line.trim_start().starts_with("//!"))
        .collect::<Vec<_>>()
        .join("\n");
    for added in [
        "section",
        "state",
        "matched",
        "completeness",
        "storable_as_complete",
        "Snapshot.cancelled",
        "Completeness",
    ] {
        assert!(block.contains(added), "{added} is shipped but not declared");
    }

    // and the declaration is complete: every key the renderer emits is either
    // one the spec states or one the block names.
    let stated = ["entries", "scope_applied", "generation", "reason"];
    for line in source.lines() {
        let Some(rest) = line.trim_start().strip_prefix('"') else {
            continue;
        };
        let Some(key) = rest.split('"').next() else {
            continue;
        };
        if !line.contains("\":") || key.is_empty() {
            continue;
        }
        assert!(
            stated.contains(&key) || block.contains(key),
            "the wire carries {key} and nothing declares it"
        );
    }
}
