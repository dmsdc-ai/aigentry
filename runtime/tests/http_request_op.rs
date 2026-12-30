//! U21/B07 — the HTTP request verdict at its JSON boundary. Every host, token,
//! id and body digest below is a dummy; nothing opens a socket or listens.

use aigentry_runtime::http_request_op::dispatch;
use aigentry_runtime::route;
use serde_json::{json, Value};

/// A valid local request: the listener binding the adapter proved (U21b — a
/// socket fact, not a caller's boolean), the authority is the bound loopback
/// one, the origin is same-origin, the path and method are known, and the body
/// shape is the one that path takes. There is no `authorised` field: stating
/// one is now itself a refusal, which [`http_request_admission`] holds.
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
            // `[]` is "looked, none there" — the store was listed.
            "published": []
        }
    })
}

/// `valid()` with one fact replaced.
fn with(key: &str, value: Value) -> Value {
    let mut request = valid();
    request[key] = value;
    request
}

/// `valid()` with one fact never looked for at all.
fn without(key: &str) -> Value {
    let mut request = valid();
    request.as_object_mut().expect("an object").remove(key);
    request
}

/// `valid()` whose change binding does not mention the given facts.
fn unstated(keys: &[&str]) -> Value {
    let mut request = valid();
    for key in keys {
        request["binding"]
            .as_object_mut()
            .expect("an object")
            .remove(*key);
    }
    request
}

/// `valid()` with one observed fact replaced.
fn observing(key: &str, value: Value) -> Value {
    let mut request = valid();
    request["observed"][key] = value;
    request
}

fn reasons(answer: &Value) -> Vec<String> {
    answer["reasons"]
        .as_array()
        .expect("reasons is a list")
        .iter()
        .map(|reason| reason.as_str().expect("a name").to_string())
        .collect()
}

fn ok(payload: Value) -> Value {
    dispatch("http-request", &payload).expect("answered")
}

#[test]
fn b07_a_valid_local_request_is_admitted_and_dispatched() {
    let answer = ok(valid());
    assert_eq!(answer["admitted"], json!(true));
    assert_eq!(answer["step_reached"], json!("dispatched"));
    assert_eq!(answer["would_reach_writer"], json!(true));
    assert_eq!(answer["status"], json!(200));
    assert_eq!(answer["reasons"], json!([]));
}

/// `B.md:123`, `:131` — 무권한 요청은 변경 함수에 도달하지 않는다. **U21b**
/// answers this more strongly than the original case did: there is no
/// `authorised` field to set false, because a boolean the caller sets was never
/// an authority. A request stating one is refused outright, and no request at
/// all reaches the change function through this kernel.
#[test]
fn b07_an_unauthorised_request_never_reaches_the_change_function() {
    assert_eq!(
        dispatch("http-request", &with("authorised", json!(false)))
            .expect_err("a stated authorisation is refused"),
        "http_request/authorisation_in_request"
    );
    // And the strongest answer the kernel can give is still a classification.
    let answer = ok(valid());
    assert_eq!(answer["would_reach_writer"], json!(true), "it would");
    assert_eq!(
        answer["admission_is_not_authority"],
        json!(true),
        "but this arm is not what admits it"
    );
}

/// The four refusals of B07-X, each under its own name. A foreign authority is
/// 421 and an absent one 400 — the recorded contract keeps those apart
/// (`handler.test.mjs:324`) — and both are the one host refusal.
fn b07x() -> Vec<(&'static str, Value, &'static str)> {
    vec![
        (
            "a foreign Host",
            observing("authority", json!("example.com")),
            "http_request/host_not_allowed",
        ),
        (
            "a cross-site Origin",
            observing("origin", json!("http://evil.example")),
            "http_request/origin_not_allowed",
        ),
        (
            "an invalid change header",
            observing("headers", json!({"x-aigentry-change": ""})),
            "http_request/change_header_invalid",
        ),
        (
            "a disallowed method",
            observing("method", json!("DELETE")),
            "http_request/method_not_allowed",
        ),
    ]
}

#[test]
fn b07_x_the_four_refusals_are_four_distinct_names() {
    let mut seen = Vec::new();
    for (label, request, expected) in b07x() {
        let answer = ok(request);
        assert_eq!(reasons(&answer), [expected], "{label}");
        assert_eq!(answer["would_reach_writer"], json!(false), "{label}");
        assert_eq!(answer["admitted"], json!(false), "{label}");
        seen.push(expected);
    }
    let mut distinct = seen.clone();
    distinct.sort_unstable();
    distinct.dedup();
    assert_eq!(distinct.len(), 4, "four cases must not share one refusal");
}

/// `B.md:129` — 슬롯 수가 같다: none of the four reports a slot of its own and
/// none is admitted, so nothing was written for any of them.
#[test]
fn b07_x_no_refusal_reports_a_slot_change() {
    for (label, request, _) in b07x() {
        let answer = ok(request);
        assert!(answer.get("duplicate_of").is_none(), "{label}");
        assert_eq!(answer["conflict_retained"], json!(false), "{label}");
        assert_eq!(answer["outcome"], json!("refused"), "{label}");
    }
}

/// The slot a dummy change already occupies.
fn published_c1() -> Value {
    json!([{"change_id": "c-1", "body_digest": "d-1", "base": "r-1", "slot": 7}])
}

/// B07-N — an identical re-send leaves one record, the same slot and a
/// duplicate receipt: it is admitted, and it is not a second change.
#[test]
fn b07_n_an_identical_resend_is_the_same_slot_and_not_a_second_change() {
    let mut request = valid();
    request["binding"]["published"] = published_c1();
    let answer = ok(request);
    assert_eq!(answer["outcome"], json!("duplicate"));
    assert_eq!(answer["admitted"], json!(true));
    assert_eq!(answer["duplicate_of"], json!(7));
    assert_eq!(
        answer["would_reach_writer"],
        json!(false),
        "a re-send publishes nothing a second time"
    );
    assert_eq!(answer["status"], json!(200));
}

/// B07-B — the same id with different content and a different id on a stale
/// base are **two different answers**, not one conflict.
#[test]
fn b07_b_a_changed_body_and_a_stale_base_are_two_different_answers() {
    let mut replay = valid();
    replay["binding"]["published"] = published_c1();
    replay["binding"]["body_digest"] = json!("d-2");
    let replay = ok(replay);
    assert_eq!(replay["outcome"], json!("replay_conflict"));
    assert_eq!(replay["status"], json!(409));
    assert_eq!(replay["admitted"], json!(false));
    assert_eq!(replay["would_reach_writer"], json!(false));
    assert!(replay.get("duplicate_of").is_none());

    let mut stale = valid();
    stale["binding"]["published"] = published_c1();
    stale["binding"]["change_id"] = json!("c-2");
    stale["observed"]["headers"] = json!({"x-aigentry-change": "c-2"});
    stale["binding"]["body_digest"] = json!("d-2");
    stale["binding"]["base"] = json!("r-0");
    stale["binding"]["head"] = json!("r-1");
    let stale = ok(stale);
    assert_eq!(stale["outcome"], json!("conflict_preserved"));
    assert_eq!(stale["status"], json!(200));
    assert_eq!(stale["admitted"], json!(true));
    assert_eq!(stale["conflict_retained"], json!(true));

    assert_ne!(replay, stale, "B07-B demands two different results");
}

/// `B.md:121` — the order itself. A request that fails both the connection
/// boundary and a later check reports the **earlier** step.
#[test]
fn b07_the_earlier_step_is_the_one_reported() {
    let mut request = observing("authority", json!("example.com"));
    request["observed"]["path"] = json!("/api/nothing");
    let answer = ok(request);
    assert_eq!(answer["step_reached"], json!("connection_boundary"));
    assert_eq!(reasons(&answer), ["http_request/host_not_allowed"]);
    assert_eq!(answer["would_reach_writer"], json!(false));
}

/// E2E14 s5's honest state: with no listener observed, the gap is named — it is
/// neither an admission nor a refusal of the request's own facts.
#[test]
fn b07_no_listener_observed_is_a_named_gap_not_a_verdict_on_the_request() {
    let answer = ok(without("listener_binding"));
    assert_eq!(answer["outcome"], json!("gap"));
    assert_eq!(answer["admitted"], json!(false));
    assert_eq!(answer["would_reach_writer"], json!(false));
    assert_eq!(answer["status"], json!(null), "no listener produced one");
    assert_eq!(reasons(&answer), ["http_request/no_listener_observed"]);
    assert_eq!(answer["step_reached"], json!("connection_boundary"));
}

/// `B.md:121` — 연결이 끊겨도 이미 게시된 변경을 취소 처리하지 않는다.
#[test]
fn b07_a_disconnect_after_dispatch_retracts_nothing() {
    let answer = ok(with("disconnected_after_dispatch", json!(true)));
    assert_eq!(answer["admitted"], json!(true));
    assert_eq!(answer["retracts_change"], json!(false));
    assert_eq!(answer["step_reached"], json!("dispatched"));
    assert_eq!(
        answer,
        ok(valid()),
        "a disconnect changes nothing about the verdict"
    );
}

/// **U21-1** (`UnitReview1.md`, review row `U21-1`). A stated `base` whose
/// `head` was never read is **not** a base verified fresh: nobody looked. An
/// unread head is its own named answer and can never admit a write as fresh.
#[test]
fn u21_1_an_unread_head_is_never_a_fresh_base() {
    let mut request = valid();
    request["binding"]["head"] = Value::Null;
    let answer = ok(request);

    // It must be distinguishable from the fresh case, which is the whole point.
    assert_ne!(
        answer,
        ok(valid()),
        "an unread head answered exactly as a base verified against a read head"
    );
    assert_eq!(
        answer["conflict_retained"],
        json!(true),
        "a base nobody checked is not clean"
    );
    assert_eq!(answer["outcome"], json!("conflict_preserved"));
    assert_eq!(
        reasons(&answer),
        ["http_request/head_not_observed"],
        "the gap is named, not hidden"
    );
    assert_eq!(
        answer["would_reach_writer"],
        json!(false),
        "an unchecked base never reaches the writer as a fresh write"
    );
}

/// **The same shape elsewhere in the unit**, found by auditing every absent
/// fact: an unlisted set of published changes read as "the store is empty", so
/// a re-send nobody looked for was admitted as a first write. `[]` is "looked,
/// none there"; absent is **not observed**.
#[test]
fn u21_1b_an_unobserved_published_set_is_not_an_empty_store() {
    let mut request = valid();
    request["binding"]["published"] = Value::Null;
    let answer = ok(request);
    assert_ne!(
        answer,
        ok(valid()),
        "an unlisted store answered exactly as a store looked at and found empty"
    );
    assert_eq!(reasons(&answer), ["http_request/published_not_observed"]);
    assert_eq!(answer["conflict_retained"], json!(true));
    assert_eq!(answer["would_reach_writer"], json!(false));
}

/// The same shape at the other end: a change that states **no base at all**
/// against a store with published changes is also not a fresh write.
#[test]
fn u21_1_an_absent_base_against_published_changes_is_not_fresh_either() {
    let mut request = valid();
    request["binding"]["change_id"] = json!("c-2");
    request["observed"]["headers"] = json!({"x-aigentry-change": "c-2"});
    request["binding"]["published"] = published_c1();
    request["binding"]["base"] = Value::Null;
    let answer = ok(request);
    assert_eq!(answer["conflict_retained"], json!(true));
    assert_eq!(reasons(&answer), ["http_request/base_not_stated"]);
    assert_eq!(answer["would_reach_writer"], json!(false));
}

/// The same request as another change, against a store that holds `c-1`.
fn as_c2_after_c1(mut request: Value) -> Value {
    request["binding"]["published"] = published_c1();
    request["binding"]["change_id"] = json!("c-2");
    request["observed"]["headers"] = json!({"x-aigentry-change": "c-2"});
    request
}

/// The one answer for a change without a base: kept, named, not written.
fn assert_base_gap(case: &str, answer: &Value) {
    assert_eq!(answer["outcome"], json!("conflict_preserved"), "{case}");
    assert_eq!(answer["admitted"], json!(true), "{case}");
    assert_eq!(answer["status"], json!(200), "{case}");
    assert_eq!(answer["step_reached"], json!("dispatched"), "{case}");
    assert_eq!(answer["conflict_retained"], json!(true), "{case}");
    assert_eq!(answer["would_reach_writer"], json!(false), "{case}");
    assert!(answer.get("duplicate_of").is_none(), "{case}");
    assert_eq!(
        reasons(answer),
        ["http_request/base_not_stated"],
        "{case}: the gap is named, not hidden"
    );
}

/// **An empty store is no exception.** Nothing published means there is no
/// re-send to look for; it does not mean that a base was compared.
#[test]
fn u21_1_an_absent_base_on_an_empty_store_is_not_fresh_either() {
    let mut nulled = valid();
    nulled["binding"]["base"] = Value::Null;
    assert_base_gap("a null base", &ok(nulled));
    assert_base_gap("a missing base", &ok(unstated(&["base"])));
}

/// Leaving out more never gives a cleaner answer: without a head as well, the
/// change is the same named gap, on an empty store and after another change.
#[test]
fn u21_1_neither_a_base_nor_a_head_is_not_fresh_either() {
    let request = unstated(&["base", "head"]);
    assert_base_gap("an empty store", &ok(request.clone()));
    assert_base_gap("after another change", &ok(as_c2_after_c1(request)));
}

/// The positive side: a base that was stated **and** compared with a head that
/// was read is the clean admission, on an empty store and after another change.
#[test]
fn u21_1_a_stated_and_compared_base_is_the_clean_admission() {
    for request in [valid(), as_c2_after_c1(valid())] {
        let answer = ok(request);
        assert_eq!(answer["outcome"], json!("admitted"));
        assert_eq!(answer["conflict_retained"], json!(false));
        assert_eq!(answer["would_reach_writer"], json!(true));
        assert_eq!(answer["reasons"], json!([]));
    }
}

/// B07-N and B07-B come before the base. A client that repeats a change without
/// a base or a head still gets the one slot, and other content under the same
/// id is still the replay conflict.
#[test]
fn b07_a_known_id_is_recognised_before_a_base_is_asked_for() {
    let mut resend = unstated(&["base", "head"]);
    resend["binding"]["published"] = published_c1();
    let mut replay = resend.clone();
    replay["binding"]["body_digest"] = json!("d-2");

    let resend = ok(resend);
    assert_eq!(resend["outcome"], json!("duplicate"));
    assert_eq!(resend["duplicate_of"], json!(7));
    assert_eq!(resend["would_reach_writer"], json!(false));
    assert_eq!(resend["reasons"], json!([]));

    let replay = ok(replay);
    assert_eq!(replay["outcome"], json!("replay_conflict"));
    assert_eq!(replay["status"], json!(409));
    assert_eq!(replay["admitted"], json!(false));
    assert_eq!(replay["would_reach_writer"], json!(false));
    assert_eq!(replay["reasons"], json!([]));
}

/// A malformed request is not a change that lacks a comparison. It is refused
/// as malformed, and no gap is named for it.
#[test]
fn b07_a_malformed_request_is_refused_before_any_gap_is_named() {
    let bare = unstated(&["base", "head", "published"]);
    let mut bad_shape = bare.clone();
    bad_shape["observed"]["body_shape"] = json!("note");
    let mut bad_header = bare;
    bad_header["observed"]["headers"] = json!({});
    for (request, reason) in [
        (bad_shape, "http_request/body_shape_invalid"),
        (bad_header, "http_request/change_header_invalid"),
    ] {
        let answer = ok(request);
        assert_eq!(reasons(&answer), [reason]);
        assert_eq!(answer["status"], json!(400), "{reason}");
        assert_eq!(answer["outcome"], json!("refused"), "{reason}");
        assert_eq!(answer["conflict_retained"], json!(false), "{reason}");
        assert_eq!(answer["would_reach_writer"], json!(false), "{reason}");
    }

    // A base of the wrong type is malformed too, not an unstated one.
    let mut numbered = valid();
    numbered["binding"]["base"] = json!(0);
    assert_eq!(
        dispatch("http-request", &numbered).expect_err("a base that is not text"),
        "http_request/invalid-binding"
    );
}

/// Only a change owes a base. A read on an empty store keeps its plain answer
/// instead of becoming a conflict over nothing.
#[test]
fn u21_1_a_read_owes_no_base() {
    for path in ["/api/state", "/api/terminal"] {
        let mut request = unstated(&["change_id", "base", "body_digest", "head"]);
        request["observed"]["method"] = json!("GET");
        request["observed"]["path"] = json!(path);
        request["observed"]["headers"] = json!({});
        request["observed"]["body_shape"] = json!("");
        let answer = ok(request);
        assert_eq!(answer["outcome"], json!("admitted"), "{path}");
        assert_eq!(answer["status"], json!(200), "{path}");
        assert_eq!(answer["conflict_retained"], json!(false), "{path}");
        assert_eq!(answer["reasons"], json!([]), "{path}");
    }
}

/// The rest of the refusal set U21 owns, with the status the recorded
/// contract gives each: an absent Host is 400 and not a default
/// (`handler.test.mjs:327`), an unknown path 404 and a wrong body shape 400
/// (`HTTP.md:95`, `:132`).
#[test]
fn b07_the_remaining_refusals_carry_their_recorded_statuses() {
    let absent_host = ok(observing("authority", json!("")));
    assert_eq!(reasons(&absent_host), ["http_request/host_not_allowed"]);
    assert_eq!(absent_host["status"], json!(400));

    let foreign_host = ok(observing("authority", json!("example.com")));
    assert_eq!(
        foreign_host["status"],
        json!(421),
        "a stated foreign authority"
    );

    let unknown_path = ok(observing("path", json!("/api/nope")));
    assert_eq!(reasons(&unknown_path), ["http_request/path_unknown"]);
    assert_eq!(unknown_path["status"], json!(404));

    let bad_shape = ok(observing("body_shape", json!("note")));
    assert_eq!(reasons(&bad_shape), ["http_request/body_shape_invalid"]);
    assert_eq!(bad_shape["status"], json!(400));

    for refusal in [absent_host, foreign_host, unknown_path, bad_shape] {
        assert_eq!(refusal["would_reach_writer"], json!(false));
        assert_eq!(refusal["admitted"], json!(false));
    }
}

/// **U21-2 and U21-3** — the two reviewer NOTEs, pinned so they are declared
/// behaviour rather than an accident. Both are open points in `U21b.md`: the
/// spec pins no port, and no `Origin` header is fail-closed.
#[test]
fn u21_2_and_u21_3_the_declared_open_points() {
    // U21-2: the port is dropped before the comparison, so **every** port on a
    // loopback host is the bound surface. Open point: the binding carries no
    // port, so the kernel cannot tell one listener from another.
    for authority in ["127.0.0.1:1", "127.0.0.1:65535", "localhost:4100"] {
        let mut request = observing("authority", json!(authority));
        request["observed"]["origin"] = json!(format!("http://{authority}"));
        assert_eq!(
            ok(request)["admitted"],
            json!(true),
            "{authority} is the bound surface today"
        );
    }

    // U21-3: an absent Origin is refused, on a GET that carries no change too.
    let mut request = observing("origin", json!(""));
    request["observed"]["method"] = json!("GET");
    request["observed"]["path"] = json!("/api/state");
    let answer = ok(request);
    assert_eq!(reasons(&answer), ["http_request/origin_not_allowed"]);
    assert_eq!(answer["status"], json!(403));
    assert_eq!(answer["would_reach_writer"], json!(false));
}

/// The op is reachable through the engine's own route — not through the
/// adapter's generic allow-list, which a reviewer ACCEPT gates.
#[test]
fn b07_the_engine_route_reaches_the_op() {
    assert_eq!(
        route("http-request", &valid()).expect("the route answers"),
        ok(valid())
    );
    assert_eq!(
        dispatch("record-decide", &valid()).expect_err("an op it does not own"),
        "http_request/unsupported-op"
    );
    assert_eq!(
        route("http-request", &json!([])).expect_err("a non-object payload"),
        "http_request/payload_must_be_object"
    );
}

/// `A.md:141` — no header value, token, id or body text appears in a refusal.
#[test]
fn b07_no_refusal_carries_a_header_value_a_token_or_a_body() {
    let secrets = ["evil.example", "example.com", "s3cr3t", "DELETE", "b0dy"];
    let mut requests: Vec<Value> = b07x().into_iter().map(|(_, r, _)| r).collect();
    requests.push(without("listener_binding"));
    requests.push(with("bound_local_addr", json!("127.0.0.1:4200")));
    for mut request in requests {
        request["observed"]["headers"]["authorization"] = json!("Bearer s3cr3t");
        request["observed"]["body_shape"] = json!("b0dy");
        let rendered = ok(request).to_string();
        for secret in secrets {
            assert!(
                !rendered.contains(secret),
                "a refusal leaked {secret}: {rendered}"
            );
        }
    }
}
