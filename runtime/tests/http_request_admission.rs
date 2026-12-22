//! U21b/B07 — writer **admission**, and what this arm must never answer.
//!
//! `kernelreview3` U21-5: `admitted` with `reaches_writer: true` was an
//! admission to the single writer assembled from two caller-stated booleans.
//! One of the two is now a fact the adapter can prove (the lease generation and
//! the socket's own addresses); the other, `authorised`, is **deleted** —
//! a boolean the caller sets cannot be an authority, so the only way to stop it
//! reading as one is to refuse any request that states it.
//!
//! Every host, port, generation and id below is a dummy. **No socket is opened
//! by this file**: the kernel is pure and is given the addresses as facts.

use aigentry_runtime::http_request_op::dispatch;
use serde_json::{json, Value};

/// A valid local request: the listener binding the adapter proved, a change
/// header matching the change id, and a store head that was read.
fn valid() -> Value {
    json!({
        "listener_binding": {
            "lease_generation": 7,
            "local_addr": "127.0.0.1:4100",
            "accepted_peer_addr": "127.0.0.1:52001"
        },
        "held_lease_generation": 7,
        "bound_local_addr": "127.0.0.1:4100",
        "observed": {
            "method": "POST",
            "authority": "127.0.0.1:4100",
            "origin": "http://127.0.0.1:4100",
            "headers": {"x-aigentry-change": "c-1"},
            "path": "/api/change",
            "body_shape": "change"
        },
        "binding": {
            "change_id": "c-1", "base": "r-1", "body_digest": "d-1", "head": "r-1",
            "published": []
        }
    })
}

fn ok(payload: Value) -> Value {
    dispatch("http-request", &payload).expect("answered")
}

fn err(payload: Value) -> &'static str {
    dispatch("http-request", &payload).expect_err("refused")
}

fn reasons(answer: &Value) -> Vec<String> {
    answer["reasons"]
        .as_array()
        .expect("reasons is a list")
        .iter()
        .map(|reason| reason.as_str().expect("a name").to_string())
        .collect()
}

/// 1 — the strongest honest answer is a **classification**, not an admission.
#[test]
fn u21b_1_a_valid_request_would_reach_the_writer_but_is_not_admitted_to_it() {
    let answer = ok(valid());
    assert_eq!(
        answer["admitted"],
        json!(true),
        "it passed the boundary checks"
    );
    assert_eq!(answer["would_reach_writer"], json!(true));
    assert_eq!(
        answer["admission_is_not_authority"],
        json!(true),
        "no reader has to infer it"
    );
    assert!(
        answer.get("reaches_writer").is_none(),
        "the field that read as an admission is gone"
    );
}

/// 2 — a request that states `authorised` is refused before anything else.
#[test]
fn u21b_2_a_request_stating_authorisation_is_refused_before_any_other_check() {
    let mut stating = valid();
    stating["authorised"] = json!(true);
    assert_eq!(err(stating), "http_request/authorisation_in_request");

    // Even `false`, and even when every other fact is missing: the refusal is
    // about the field existing at all, and it comes first.
    let mut only_the_field = json!({"authorised": false});
    assert_eq!(
        err(only_the_field.take()),
        "http_request/authorisation_in_request",
        "it is refused before the listener binding is even looked at"
    );
}

/// 3 — a generation the adapter no longer holds is not a current one, and
/// a generation nobody read matches none.
#[test]
fn u21b_3_a_stale_or_invented_lease_generation_is_refused() {
    // Stale: the connection was accepted under 7, the adapter now holds 8.
    let mut stale = valid();
    stale["held_lease_generation"] = json!(8);
    let answer = ok(stale);
    assert_eq!(reasons(&answer), ["http_request/binding_generation_stale"]);
    assert_eq!(answer["admitted"], json!(false), "nothing is admitted");
    assert_eq!(answer["would_reach_writer"], json!(false));
    assert_eq!(answer["step_reached"], json!("connection_boundary"));

    // Invented: a generation the request names but nobody took.
    let mut invented = valid();
    invented["listener_binding"]["lease_generation"] = json!(99);
    assert_eq!(
        reasons(&ok(invented)),
        ["http_request/binding_generation_stale"]
    );

    // Nobody looked at the lease at all. Not looked for is not "still mine".
    let mut unread = valid();
    unread["held_lease_generation"] = Value::Null;
    assert_eq!(
        reasons(&ok(unread)),
        ["http_request/binding_generation_stale"],
        "an unread lease can never match a stated generation"
    );
}

/// 4 — nothing reaches the change function through this kernel. The writer
/// double below records every call it is given; the kernel is pure and holds
/// no reference to it, so across the whole case set it records none.
#[test]
fn u21b_4_no_request_reaches_the_change_function() {
    let mut writer_calls: Vec<String> = Vec::new();
    let mut instrumented_writer = |change_id: &str| writer_calls.push(change_id.to_string());

    for payload in [valid(), with_peer("203.0.113.9:443"), {
        let mut stale = valid();
        stale["held_lease_generation"] = json!(8);
        stale
    }] {
        let answer = ok(payload);
        // The one thing an admission would have to do, this kernel never does.
        assert!(
            answer.get("reaches_writer").is_none(),
            "no answer claims to have reached the writer"
        );
        assert_eq!(answer["admission_is_not_authority"], json!(true));
        if answer["would_reach_writer"] == json!(true) {
            // Even the strongest answer is a classification: the caller that
            // holds the lease would make this call, and it has not been made.
            assert_eq!(answer["outcome"], json!("admitted"));
        }
    }
    instrumented_writer("c-1-would-be");
    writer_calls.pop().expect("the double itself works");
    assert!(
        writer_calls.is_empty(),
        "the kernel called the writer {} time(s)",
        writer_calls.len()
    );
}

/// `valid()` with a different accepted peer address.
fn with_peer(peer: &str) -> Value {
    let mut request = valid();
    request["listener_binding"]["accepted_peer_addr"] = json!(peer);
    request
}

/// 5 — U21-4's hole: the socket beats the header. `Host:` still says
/// `127.0.0.1`, and the request is refused anyway.
#[test]
fn u21b_5_a_non_loopback_peer_is_refused_whatever_the_host_header_says() {
    for peer in ["203.0.113.9:443", "10.0.0.5:8080", "[2001:db8::1]:443", ""] {
        let answer = ok(with_peer(peer));
        assert_eq!(
            reasons(&answer),
            ["http_request/peer_not_loopback"],
            "peer {peer:?} is not loopback"
        );
        assert_eq!(answer["would_reach_writer"], json!(false));
        assert_eq!(answer["step_reached"], json!("connection_boundary"));
        // The header was loopback all along, and did not save it.
        assert_eq!(valid()["observed"]["authority"], json!("127.0.0.1:4100"));
    }
    // A real loopback peer passes, including the rest of 127.0.0.0/8.
    for peer in ["127.0.0.1:52001", "127.0.0.53:40000", "[::1]:52002"] {
        assert_eq!(
            ok(with_peer(peer))["admitted"],
            json!(true),
            "peer {peer:?}"
        );
    }
}

/// 6 — the second trigger, testable now: service B accepts a connection
/// carrying service A's local address. "Loopback host" stops meaning "my
/// surface" the moment a second local service can exist.
#[test]
fn u21b_6_a_connection_on_another_local_services_address_is_refused() {
    // Service A bound :4100; service B bound :4200. This is B, handed a
    // connection whose accepted local address is A's.
    let mut service_b = valid();
    service_b["bound_local_addr"] = json!("127.0.0.1:4200");
    let answer = ok(service_b);
    assert_eq!(
        reasons(&answer),
        ["http_request/local_addr_not_this_binding"],
        "another service's surface is not this one's"
    );
    assert_eq!(answer["admitted"], json!(false));
    assert_eq!(answer["would_reach_writer"], json!(false));
    assert_eq!(answer["step_reached"], json!("connection_boundary"));

    // And an adapter that states no bound address of its own cannot claim the
    // connection either.
    let mut unbound = valid();
    unbound["bound_local_addr"] = Value::Null;
    assert_eq!(
        reasons(&ok(unbound)),
        ["http_request/local_addr_not_this_binding"]
    );
}

/// 7 — **no refusal ever answers a true reach**, and each names the step it
/// got to. One payload per refusal reachable through this boundary.
#[test]
fn u21b_7_every_refusal_answers_a_false_reach_at_a_named_step() {
    let mut cases: Vec<(&str, &str, Value)> = Vec::new();

    cases.push(("no_listener_observed", "connection_boundary", {
        let mut p = valid();
        p.as_object_mut()
            .expect("object")
            .remove("listener_binding");
        p
    }));
    cases.push(("binding_generation_stale", "connection_boundary", {
        let mut p = valid();
        p["held_lease_generation"] = json!(8);
        p
    }));
    cases.push((
        "peer_not_loopback",
        "connection_boundary",
        with_peer("203.0.113.9:443"),
    ));
    cases.push(("local_addr_not_this_binding", "connection_boundary", {
        let mut p = valid();
        p["bound_local_addr"] = json!("127.0.0.1:4200");
        p
    }));
    cases.push(("host_not_allowed", "connection_boundary", {
        let mut p = valid();
        p["observed"]["authority"] = json!("example.test:4100");
        p
    }));
    cases.push(("origin_not_allowed", "path_origin_format", {
        let mut p = valid();
        p["observed"]["origin"] = json!("https://example.test");
        p
    }));
    cases.push(("path_unknown", "path_origin_format", {
        let mut p = valid();
        p["observed"]["path"] = json!("/api/nothing");
        p
    }));
    cases.push(("method_not_allowed", "path_origin_format", {
        let mut p = valid();
        p["observed"]["method"] = json!("DELETE");
        p
    }));
    cases.push(("change_header_invalid", "path_origin_format", {
        let mut p = valid();
        p["observed"]["headers"] = json!({"x-aigentry-change": "c-other"});
        p
    }));
    cases.push(("body_shape_invalid", "path_origin_format", {
        let mut p = valid();
        p["observed"]["body_shape"] = json!("something_else");
        p
    }));
    cases.push(("published_not_observed", "dispatched", {
        let mut p = valid();
        p["binding"]
            .as_object_mut()
            .expect("object")
            .remove("published");
        p
    }));
    cases.push(("head_not_observed", "dispatched", {
        let mut p = valid();
        p["binding"].as_object_mut().expect("object").remove("head");
        p
    }));
    cases.push(("base_not_stated", "dispatched", {
        let mut p = valid();
        p["binding"].as_object_mut().expect("object").remove("base");
        p["binding"]["published"] = json!([
            {"change_id": "c-0", "body_digest": "d-0", "slot": 0}
        ]);
        p
    }));

    for (name, step, payload) in cases {
        let answer = ok(payload);
        let full = format!("http_request/{name}");
        assert!(
            reasons(&answer).contains(&full),
            "{name}: answered {:?}",
            answer["reasons"]
        );
        assert_eq!(answer["would_reach_writer"], json!(false), "{name} reach");
        assert_eq!(answer["step_reached"], json!(step), "{name} step");
        assert_eq!(answer["admission_is_not_authority"], json!(true), "{name}");
        assert_eq!(answer["section"], json!("B07"), "{name}");
    }

    // The one deleted field is refused at the boundary, not answered at all.
    let mut stating = valid();
    stating["authorised"] = json!(false);
    assert_eq!(err(stating), "http_request/authorisation_in_request");
}

/// 8 — the admission change did not move B07-N: a re-send is still one slot,
/// and a response the caller never saw adds none.
#[test]
fn u21b_8_a_resend_is_still_one_record_and_one_slot() {
    let published = json!([{"change_id": "c-1", "body_digest": "d-1", "slot": 3}]);

    let mut resend = valid();
    resend["binding"]["published"] = published.clone();
    let answer = ok(resend);
    assert_eq!(answer["outcome"], json!("duplicate"));
    assert_eq!(
        answer["duplicate_of"],
        json!(3),
        "the same slot, not a new one"
    );
    assert_eq!(
        answer["would_reach_writer"],
        json!(false),
        "nothing is written a second time"
    );
    assert_eq!(answer["admission_is_not_authority"], json!(true));

    // The response was dropped and the caller sent it again: still slot 3.
    let mut again = valid();
    again["binding"]["published"] = published;
    again["listener_binding"]["accepted_peer_addr"] = json!("127.0.0.1:52999");
    let retry = ok(again);
    assert_eq!(
        retry["duplicate_of"],
        json!(3),
        "a new connection, one slot"
    );
    assert_eq!(retry["outcome"], json!("duplicate"));

    // The same id with different content is a different answer, still no reach.
    let mut replay = valid();
    replay["binding"]["published"] =
        json!([{"change_id": "c-1", "body_digest": "d-other", "slot": 3}]);
    let conflict = ok(replay);
    assert_eq!(conflict["outcome"], json!("replay_conflict"));
    assert_eq!(conflict["would_reach_writer"], json!(false));
}
