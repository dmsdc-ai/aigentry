//! Per-action support for one named target: supported, unsupported, or
//! unconfirmed — three answers, never two.
//!
//! The kernel contacts nothing. Every fact arrives already observed by somebody
//! else, so "no daemon is started while asking" is structural here rather than
//! promised, and a fact nobody observed can only ever withhold a judgement.

use aigentry_runtime::capability_op::dispatch;
use serde_json::{json, Value};

const OP: &str = "capability";

fn ok(payload: Value) -> Value {
    dispatch(OP, &payload).expect("answered")
}

#[allow(dead_code)]
fn err(payload: Value) -> &'static str {
    dispatch(OP, &payload).expect_err("refused")
}

/// The row for one action, by name.
fn row<'a>(answer: &'a Value, action: &str) -> &'a Value {
    answer["per_action"]
        .as_array()
        .expect("per_action")
        .iter()
        .find(|row| row["action"] == json!(action))
        .unwrap_or_else(|| panic!("no row for {action}: {answer}"))
}

/// Case 1. The meta of an approved connection lists the action, so the action
/// is supported — and the answer carries the observation that produced it.
/// Support without a ground is not an answer this kernel can give.
#[test]
fn case1_an_action_the_meta_lists_is_supported_on_the_ground_of_that_meta() {
    let answer = ok(json!({
        "actions": ["inject"],
        "meta": { "generation": 7, "actions": ["inject", "list"] },
        "generation": 7
    }));

    let inject = row(&answer, "inject");
    assert_eq!(inject["support"], "supported", "{answer}");
    assert_eq!(inject["ground"], "meta", "{answer}");
    assert_eq!(inject["why"], Value::Null, "a decided action has no why");
}

/// Case 2. A meta that was observed and does **not** list the action says the
/// peer cannot do it. This is the only route to `Unsupported` in the kernel:
/// everything else withholds.
#[test]
fn case2_a_meta_that_omits_the_action_is_the_only_route_to_unsupported() {
    let answer = ok(json!({
        "actions": ["attach"],
        "meta": { "generation": 2, "actions": ["inject"] },
        "generation": 2
    }));

    let attach = row(&answer, "attach");
    assert_eq!(attach["support"], "unsupported", "{answer}");
    assert_eq!(attach["ground"], "meta", "a verdict names what produced it");
    assert_eq!(attach["why"], Value::Null);
}

/// Case 3. A CLI version on this side, and no meta. That is a fact about this
/// machine, so every action is unconfirmed and the reason says exactly which
/// absence it is. A version match is never support.
#[test]
fn case3_a_cli_version_with_no_meta_confirms_nothing_about_the_peer() {
    let answer = ok(json!({
        "actions": ["inject", "list"],
        "cli_version": "0.0.0-dummy"
    }));

    for action in ["inject", "list"] {
        let seen = row(&answer, action);
        assert_eq!(seen["support"], "unconfirmed", "{answer}");
        assert_eq!(seen["why"], "cli_version_only", "{answer}");
        assert_eq!(seen["ground"], "none", "nothing grounded it");
    }
}

/// Case 4. The read stopped part-way. A broken connection is not a statement
/// about the peer, so the answer is unconfirmed — never unsupported.
#[test]
fn case4_an_interrupted_response_is_unconfirmed_and_never_unsupported() {
    let answer = ok(json!({
        "actions": ["inject"],
        "meta": { "generation": 4, "actions": [] },
        "generation": 4,
        "interrupted": true
    }));

    let inject = row(&answer, "inject");
    assert_eq!(inject["support"], "unconfirmed", "{answer}");
    assert_eq!(inject["why"], "response_interrupted");
    // The meta it half-read listed nothing, which would have read as
    // unsupported had the interruption been ignored.
    assert_ne!(inject["support"], "unsupported");
}

/// Case 5. The generation moved between the two observations, so what was
/// read describes a server that is not the one being asked about. Every
/// action is unconfirmed, and the answer says the judgement must be made
/// again rather than leaving a caller to infer it.
#[test]
fn case5_a_generation_that_moved_withholds_every_action_and_asks_again() {
    let answer = ok(json!({
        "actions": ["inject", "list"],
        "meta": { "generation": 8, "actions": ["inject", "list"] },
        "generation": 9
    }));

    assert_eq!(answer["judge_again"], true, "{answer}");
    for action in ["inject", "list"] {
        let seen = row(&answer, action);
        assert_eq!(seen["support"], "unconfirmed", "{answer}");
        assert_eq!(seen["why"], "generation_changed");
    }
    // The meta listed both actions: without the generation check this would
    // have read as supported.
    assert_ne!(row(&answer, "inject")["support"], "supported");
}

/// Case 6. Nothing was probed at all. That is its own answer, distinct from
/// having a local version and from having reached a connection: three
/// absences, three reasons, never one flattened "unknown".
#[test]
fn case6_nothing_probed_is_its_own_reason_distinct_from_the_others() {
    let nothing = ok(json!({ "actions": ["inject"] }));
    assert_eq!(row(&nothing, "inject")["why"], "not_probed", "{nothing}");

    // A local version only.
    let local = ok(json!({ "actions": ["inject"], "cli_version": "0.0.0-dummy" }));
    assert_eq!(row(&local, "inject")["why"], "cli_version_only");

    // A connection was had; its meta was looked for and not found.
    let connected = ok(json!({
        "actions": ["inject"], "daemon_id": "dummy-daemon", "meta": null
    }));
    assert_eq!(row(&connected, "inject")["why"], "meta_not_observed");

    // All three are unconfirmed, and all three are different reasons.
    let reasons = [&nothing, &local, &connected].map(|answer| row(answer, "inject")["why"].clone());
    assert_ne!(reasons[0], reasons[1]);
    assert_ne!(reasons[1], reasons[2]);
    assert_ne!(reasons[0], reasons[2]);
}

/// Case 7 (hostile). A payload that states its own conclusion. Support is
/// derived from an observed meta; a caller asserting it is refused outright,
/// at the top level and inside the meta, so neither can ride in behind the
/// other.
#[test]
fn case7_a_payload_declaring_its_own_support_is_refused() {
    let top = err(json!({ "actions": ["inject"], "supported": ["inject"] }));
    assert_eq!(top, "capability/support_declared_not_observed");

    let inside = err(json!({
        "actions": ["inject"],
        "meta": { "generation": 1, "supported": ["inject"] }
    }));
    assert_eq!(inside, "capability/support_declared_not_observed");
}

/// Case 8 (hostile). A meta listing an action name the kernel does not know.
/// It is reported as unknown, under the exact name it arrived as, and is
/// never mapped onto a known action however close the spelling.
#[test]
fn case8_an_unknown_action_name_is_reported_unknown_and_never_mapped() {
    let answer = ok(json!({
        "actions": ["inject-all", "inject"],
        "meta": { "generation": 1, "actions": ["inject-all", "inject"] },
        "generation": 1
    }));

    let unknown = row(&answer, "inject-all");
    assert_eq!(unknown["known_action"], false, "{answer}");
    assert_eq!(
        unknown["support"], "unconfirmed",
        "an unknown name decides nothing"
    );
    assert_eq!(unknown["ground"], "none");

    // The known neighbour is unaffected: no name was absorbed into another.
    let known = row(&answer, "inject");
    assert_eq!(known["known_action"], true);
    assert_eq!(known["support"], "supported");
}

/// Case 9 (hostile). Two meta observations that disagree. Two readings are
/// two readings: the later one does not silently win, and nothing is decided
/// from either.
#[test]
fn case9_two_disagreeing_meta_observations_decide_nothing() {
    let answer = ok(json!({
        "actions": ["inject"],
        "meta": { "generation": 3, "actions": ["inject"] },
        "generation": 3,
        "meta_conflict": true
    }));

    let inject = row(&answer, "inject");
    assert_eq!(inject["support"], "unconfirmed", "{answer}");
    assert_eq!(inject["ground"], "none", "neither reading grounded it");
    assert_ne!(
        inject["support"], "supported",
        "the newer reading does not win"
    );
}

/// Case 10. The kernel has no IO, no host, no port and no socket — asserted
/// over the source itself, because "contacts nothing" is a property of what
/// the file can do, not of what a case happened to exercise.
#[test]
fn case10_the_kernel_can_reach_nothing_at_all() {
    let sources = [
        include_str!("../src/capability.rs"),
        include_str!("../src/capability_op.rs"),
    ];
    // Anything that could reach the world, a clock, or the outside of this
    // process. Doc comments are skipped: the words appear there by design.
    let forbidden = [
        "std::net",
        "TcpStream",
        "UdpSocket",
        "std::fs",
        "File::",
        "std::process",
        "Command",
        "std::env",
        "reqwest",
        "tokio",
        "SystemTime",
        "Instant",
        "thread",
    ];
    for source in sources {
        for line in source.lines() {
            let code = line.trim_start();
            if code.starts_with("//") || code.starts_with("//!") {
                continue;
            }
            for word in forbidden {
                assert!(
                    !code.contains(word),
                    "the kernel must not reach {word}: {line}"
                );
            }
        }
    }
}
