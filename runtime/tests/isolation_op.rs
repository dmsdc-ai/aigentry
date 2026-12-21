//! H07 — the JSON boundary of the isolation kernel. Every id, service and
//! child label below is a dummy; nothing is started, stopped or claimed.

use aigentry_runtime::isolation_op::dispatch;
use aigentry_runtime::route;
use serde_json::{json, Value};

/// An attempt with every fact stated and every check made.
fn clean() -> Value {
    json!({
        "test_id": "t-1",
        "platform": {"os": "darwin", "cpu": "arm64"},
        "surface": "cli",
        "separation": {
            "home": "os_sandbox", "prefix": "os_sandbox",
            "cache": "os_sandbox", "binary": "os_sandbox", "ports": "os_sandbox"
        },
        "ports": {"requested": [4100], "occupied": [], "permitted": [4000, 4200],
                  "separation": "os_sandbox"},
        "exposure": {"real_mounts": "clear", "credentials": "clear",
                     "auto_login": "clear", "publish_path": "clear"},
        "services": [],
        "claims": [],
        "children": {"owned": [], "foreign": []}
    })
}

/// Wave33 item 6: the six fields the field table found unpinned — the platform's
/// `os` and `cpu`, three of the four exposure facts (`real_mounts`,
/// `auto_login`, `publish_path`), and `claims`. One check each for absent, null
/// and a wrong type.
#[test]
fn h07_op_the_platform_exposure_and_claims_fields_are_pinned() {
    // `os` and `cpu` are both required inside a stated platform: absent, null
    // or a non-string is `invalid_platform`, never a guessed host.
    for missing in ["os", "cpu"] {
        let mut odd = clean();
        odd["platform"].as_object_mut().unwrap().remove(missing);
        assert_eq!(err(odd), "isolation/invalid-platform");
        let mut null = clean();
        null["platform"][missing] = json!(null);
        assert_eq!(err(null), "isolation/invalid-platform");
        let mut wrong = clean();
        wrong["platform"][missing] = json!(7);
        assert_eq!(err(wrong), "isolation/invalid-platform");
    }

    // Each exposure fact is three-valued: absent and null are `unknown`, which
    // is never `clear`, and a word outside the vocabulary refuses.
    for fact in ["real_mounts", "auto_login", "publish_path"] {
        let mut absent = clean();
        absent["exposure"].as_object_mut().unwrap().remove(fact);
        let answer = ok(absent);
        assert_ne!(
            answer["decision"], "adopt",
            "{fact}: an unknown exposure is not a clear one"
        );
        let mut null = clean();
        null["exposure"][fact] = json!(null);
        assert_eq!(
            ok(null)["decision"],
            answer["decision"],
            "{fact}: null is absent"
        );
        for wrong in [json!("fine"), json!(true), json!(0)] {
            let mut odd = clean();
            odd["exposure"][fact] = wrong;
            assert_eq!(err(odd), "isolation/invalid-exposure", "{fact}");
        }
    }

    // `claims` absent or null is "this attempt claims nothing", and a row that
    // is not a label refuses rather than being dropped.
    let mut absent = clean();
    absent.as_object_mut().unwrap().remove("claims");
    assert_eq!(ok(absent)["decision"], ok(clean())["decision"]);
    let mut null = clean();
    null["claims"] = json!(null);
    assert_eq!(ok(null)["decision"], ok(clean())["decision"]);
    for wrong in [json!("store-a"), json!([7]), json!({})] {
        let mut odd = clean();
        odd["claims"] = wrong;
        assert_eq!(err(odd), "isolation/invalid-claims");
    }
}

fn ok(payload: Value) -> Value {
    dispatch("isolation", &payload).expect("answered")
}

fn err(payload: Value) -> &'static str {
    dispatch("isolation", &payload).expect_err("refused")
}

fn reasons(answer: &Value) -> Vec<String> {
    answer["reasons"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["reason"].as_str().unwrap().to_string())
        .collect()
}

#[test]
fn h07_op_the_route_reaches_the_kernel_and_answers_its_own_names() {
    let answer = route("isolation", &clean()).expect("routed");
    assert_eq!(answer["section"], "H07");
    assert_eq!(answer["decision"], "adopt");
    assert_eq!(answer["adopt"], true);
    assert_eq!(answer["reasons"].as_array().unwrap().len(), 0);
    // This op decides; it records nothing. `admit` is the only writer and it
    // needs a ledger a JSON request cannot own.
    assert_eq!(answer["recorded"], false);
}

#[test]
fn h07_op_an_op_it_does_not_own_runs_nothing() {
    assert_eq!(dispatch("audit", &clean()), Err("isolation/unsupported-op"));
    assert_eq!(
        dispatch("isolation", &json!("isolate")),
        Err("isolation/payload-must-be-object")
    );
}

/// **The behavioural case.** An exposure category nobody checked must not read
/// as clear, and services nobody looked at must not read as "none running". A
/// boundary that defaulted the missing facts to the reassuring value — the
/// `Clear`/empty-list default — would adopt an attempt whose credentials,
/// mounts and pre-existing services were never examined.
#[test]
fn h07_op_an_unchecked_fact_is_unknown_never_clear() {
    // One category simply absent.
    let mut payload = clean();
    payload["exposure"]
        .as_object_mut()
        .unwrap()
        .remove("credentials");
    let answer = ok(payload);
    assert_eq!(answer["adopt"], false);
    assert!(reasons(&answer).contains(&"credential_exposure_unknown".to_string()));

    // The whole exposure block absent: every category unknown, and none clear.
    let mut payload = clean();
    payload.as_object_mut().unwrap().remove("exposure");
    let answer = ok(payload);
    let names = reasons(&answer);
    for expected in [
        "real_mount_exposure_unknown",
        "credential_exposure_unknown",
        "auto_login_exposure_unknown",
        "publish_path_exposure_unknown",
    ] {
        assert!(names.contains(&expected.to_string()), "{names:?}");
    }

    // Services nobody observed are not "none running".
    let mut payload = clean();
    payload.as_object_mut().unwrap().remove("services");
    let answer = ok(payload);
    assert!(reasons(&answer).contains(&"pre_existing_services_not_observed".to_string()));
    // Looked and saw none is a different, adoptable answer.
    assert_eq!(ok(clean())["adopt"], true);

    // Foreign children nobody looked for are not "none".
    let mut payload = clean();
    payload["children"] = json!({"owned": []});
    assert!(reasons(&ok(payload)).contains(&"foreign_children_not_observed".to_string()));

    // A resource with no separation stated is not separated.
    let mut payload = clean();
    payload["separation"]
        .as_object_mut()
        .unwrap()
        .remove("home");
    let answer = ok(payload);
    let home = answer["reasons"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["resource"] == "home")
        .expect("home is answered");
    assert_eq!(home["reason"], "separation_unproven");

    // And an unstated platform is answered, not guessed.
    let mut payload = clean();
    payload.as_object_mut().unwrap().remove("platform");
    assert!(reasons(&ok(payload)).contains(&"platform_unstated".to_string()));
}

/// Nothing is coerced, and every malformed fact is its own named refusal.
#[test]
fn h07_op_malformed_facts_are_named_refusals_and_nothing_is_coerced() {
    let mut payload = clean();
    payload["exposure"]["credentials"] = json!(true);
    assert_eq!(err(payload), "isolation/invalid-exposure");

    let mut payload = clean();
    payload["exposure"]["credentials"] = json!("none");
    assert_eq!(err(payload), "isolation/invalid-exposure");

    let mut payload = clean();
    payload["separation"]["home"] = json!("sandboxed");
    assert_eq!(err(payload), "isolation/invalid-separation");

    let mut payload = clean();
    payload["separation"]["world"] = json!("os_sandbox");
    assert_eq!(err(payload), "isolation/invalid-resource");

    let mut payload = clean();
    payload["surface"] = json!("tui");
    assert_eq!(err(payload), "isolation/invalid-surface");

    let mut payload = clean();
    payload.as_object_mut().unwrap().remove("surface");
    assert_eq!(err(payload), "isolation/invalid-surface");

    let mut payload = clean();
    payload["ports"]["requested"] = json!(["4100"]);
    assert_eq!(err(payload), "isolation/invalid-port");

    let mut payload = clean();
    payload["ports"]["requested"] = json!([70000]);
    assert_eq!(err(payload), "isolation/invalid-port");

    let mut payload = clean();
    payload["ports"]["permitted"] = json!([4000]);
    assert_eq!(err(payload), "isolation/invalid-permitted-range");

    let mut payload = clean();
    payload.as_object_mut().unwrap().remove("ports");
    assert_eq!(err(payload), "isolation/invalid-ports");

    let mut payload = clean();
    payload["services"] = json!("running");
    assert_eq!(err(payload), "isolation/invalid-services");

    let mut payload = clean();
    payload["services"] = json!([{"service": "aterm", "pid_before": "17"}]);
    assert_eq!(err(payload), "isolation/invalid-pid");

    let mut payload = clean();
    payload["children"] = json!({"owned": [7]});
    assert_eq!(err(payload), "isolation/invalid-children");

    let mut payload = clean();
    payload.as_object_mut().unwrap().remove("test_id");
    assert_eq!(err(payload), "isolation/invalid-test-id");
}

/// A port outside the permitted range is answered with the port itself, and
/// the kernel's reselection names the range and what to exclude.
///
/// **A limit, stated rather than forced:** a host-side *occupant* can only
/// matter where the ports are not in an OS-level space — and that state is
/// itself refused for the ports resource (`environment_redirection_only`),
/// which short-circuits before the port reasons are collected. So
/// `port_occupied` is not reachable through this boundary with a consistent
/// payload; both halves are pinned below.
#[test]
fn h07_op_a_port_problem_is_answered_with_the_port() {
    let mut payload = clean();
    payload["ports"]["requested"] = json!([9999]);
    let answer = ok(payload);
    assert_eq!(answer["decision"], "hold");
    assert_eq!(answer["adopt"], false);
    let outside = answer["reasons"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["reason"] == "port_outside_permitted_range")
        .expect("the port is named");
    assert_eq!(outside["port"], 9999);
    assert_eq!(answer["reselect_ports"]["permitted"], json!([4000, 4200]));

    // An occupant inside an OS-level port space is not a clash at all.
    let mut payload = clean();
    payload["ports"]["occupied"] = json!([4100]);
    assert_eq!(ok(payload)["decision"], "adopt");

    // And the only state in which it would be a clash is refused first.
    let mut payload = clean();
    payload["ports"]["occupied"] = json!([4100]);
    payload["ports"]["separation"] = json!("environment_redirect");
    payload["separation"]["ports"] = json!("environment_redirect");
    let answer = ok(payload);
    assert_eq!(answer["decision"], "refused");
    assert_eq!(
        answer["reasons"][0]["reason"],
        "environment_redirection_only"
    );
    assert_eq!(answer["reasons"][0]["resource"], "ports");
}

/// No caller label is echoed: not the test id, not a service name, not a child.
#[test]
fn h07_op_no_caller_label_is_echoed() {
    let mut payload = clean();
    payload["test_id"] = json!("t-private-1");
    payload["services"] = json!([{"service": "svc-private-2", "pid_before": 11,
                                  "pid_after": 12, "state_before": "up",
                                  "state_after": "down"}]);
    payload["children"] = json!({"owned": ["child-private-3"],
                                 "foreign": ["child-private-4"]});
    let answer = ok(payload);
    assert_eq!(answer["adopt"], false);
    let rendered = answer.to_string();
    for secret in [
        "t-private-1",
        "svc-private-2",
        "child-private-3",
        "child-private-4",
    ] {
        assert!(!rendered.contains(secret), "{secret} reached {rendered}");
    }
}

/// A GUI surface needs OS-level separation, and an environment redirect is
/// named as the redirect it is rather than as separation.
#[test]
fn h07_op_a_redirect_is_not_separation() {
    let mut payload = clean();
    payload["separation"]["home"] = json!("environment_redirect");
    let answer = ok(payload);
    let home = answer["reasons"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["resource"] == "home")
        .expect("home is answered");
    assert_eq!(home["reason"], "environment_redirection_only");
    assert_eq!(answer["adopt"], false);

    let mut payload = clean();
    payload["surface"] = json!("gui");
    for key in ["home", "prefix", "cache", "binary", "ports"] {
        payload["separation"][key] = json!("environment_redirect");
    }
    payload["ports"]["separation"] = json!("environment_redirect");
    assert!(reasons(&ok(payload)).contains(&"gui_requires_os_separation".to_string()));
}
