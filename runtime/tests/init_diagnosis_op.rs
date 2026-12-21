//! F06 — the JSON boundary of the init-path kernel, as the dispatch convention
//! requires it. Every label below is a dummy; nothing here touches a path.

use aigentry_runtime::init_diagnosis_op::dispatch;
use aigentry_runtime::route;
use serde_json::{json, Value};

fn ancestor() -> Value {
    json!({"label": "home", "component": 0, "kind": "directory", "owner": "own",
           "other_writable": false})
}

/// A fully stated, sound path.
fn sound() -> Value {
    json!({
        "ancestors": [ancestor()],
        "root_components": ["home"],
        "private_root": {
            "label": "home/.aigentry", "kind": "directory", "owner": "own",
            "other_writable": false, "mode_0700": true,
            // The walk that saw this root saw a one-component path, which is
            // what `root_components` above states.
            "root_components_observed": 1
        },
        "same_target_as_checked": true
    })
}

fn ok(payload: Value) -> Value {
    dispatch("init-diagnosis", &payload).expect("answered")
}

fn err(payload: Value) -> &'static str {
    dispatch("init-diagnosis", &payload).expect_err("refused")
}

#[test]
fn f06_op_the_route_reaches_the_kernel_and_answers_its_own_names() {
    let answer = route("init-diagnosis", &sound()).expect("routed");
    assert_eq!(answer["section"], "F06");
    assert_eq!(answer["diagnosis"], "ready");
    assert_eq!(answer["ready"], true);
}

#[test]
fn f06_op_an_op_it_does_not_own_runs_nothing() {
    assert_eq!(
        dispatch("audit", &sound()),
        Err("init-diagnosis/unsupported-op")
    );
    assert_eq!(
        dispatch("init-diagnosis", &json!("not an object")),
        Err("init-diagnosis/payload-must-be-object")
    );
}

/// **The behavioural case.** A fact nobody stated must arrive as not-observed.
/// A boundary that defaulted a missing boolean to `false` — the ordinary
/// deserialisation default — would report "nobody else may write" and "the
/// mode is not 0700" as observations, and the first of those reads as fine.
#[test]
fn f06_op_a_missing_fact_is_not_observed_never_a_convenient_default() {
    // The ancestor's `other_writable` is simply not there.
    let mut payload = sound();
    payload["ancestors"] =
        json!([json!({"label": "home", "component": 0, "kind": "directory", "owner": "own"})]);
    let answer = ok(payload);
    assert_eq!(answer["diagnosis"], "undetermined");
    assert_eq!(answer["step"], "ancestor");
    assert_eq!(answer["index"], 0);
    assert_eq!(answer["missing_fact"], "other_writable");
    assert_eq!(answer["ready"], false);

    // Same for each other fact, one at a time.
    for (pointer, missing, step) in [
        ("/root_components", "root_components", "ancestor_chain"),
        ("/same_target_as_checked", "same_target", "same_target"),
    ] {
        let mut payload = sound();
        let parts: Vec<&str> = pointer.trim_start_matches('/').split('/').collect();
        payload
            .as_object_mut()
            .unwrap()
            .remove(parts[0])
            .expect("the fact was there");
        let answer = ok(payload);
        assert_eq!(answer["diagnosis"], "undetermined", "{pointer}");
        assert_eq!(answer["missing_fact"], missing, "{pointer}");
        assert_eq!(answer["step"], step, "{pointer}");
    }

    // And an absent private root is not a sound one: nobody looked at it, so
    // its kind is unobserved and the diagnosis stops there.
    let mut payload = sound();
    payload.as_object_mut().unwrap().remove("private_root");
    let answer = ok(payload);
    assert_eq!(answer["diagnosis"], "undetermined");
    // With no private root stated, the first thing nobody stated is how deep
    // the observed root is, and the chain cannot be checked against it.
    assert_eq!(answer["step"], "ancestor_chain");
    assert_eq!(answer["missing_fact"], "root_components_observed");

    // And with that one fact stated and nothing else, the root's own kind is
    // still unobserved and the diagnosis stops there, exactly as before.
    let mut payload = sound();
    payload["private_root"] = json!({"label": "home/.aigentry", "root_components_observed": 1});
    let answer = ok(payload);
    assert_eq!(answer["diagnosis"], "undetermined");
    assert_eq!(answer["step"], "private_root");
    assert_eq!(answer["missing_fact"], "kind");
}

/// Nothing is coerced: a boolean is a boolean, and a word is one of the stated
/// words. Each malformed fact is its own named refusal.
#[test]
fn f06_op_malformed_facts_are_named_refusals_and_nothing_is_coerced() {
    for (bad, expected) in [
        (json!("true"), "init-diagnosis/invalid-same-target"),
        (json!(1), "init-diagnosis/invalid-same-target"),
        (json!([]), "init-diagnosis/invalid-same-target"),
    ] {
        let mut payload = sound();
        payload["same_target_as_checked"] = bad.clone();
        assert_eq!(err(payload), expected, "{bad}");
    }

    // The component an entry names is an index, and nothing is rounded,
    // parsed out of a string, or defaulted to the first component.
    for bad in [json!("0"), json!(0.5), json!(-1), json!(null), json!(true)] {
        let mut payload = sound();
        payload["ancestors"][0]["component"] = bad.clone();
        assert_eq!(err(payload), "init-diagnosis/invalid-component", "{bad}");
    }
    let mut payload = sound();
    payload["ancestors"][0]
        .as_object_mut()
        .unwrap()
        .remove("component");
    assert_eq!(err(payload), "init-diagnosis/invalid-component");

    // The components themselves: a list of non-blank labels, nothing else.
    let mut payload = sound();
    payload["root_components"] = json!("home");
    assert_eq!(err(payload), "init-diagnosis/invalid-root-components");
    let mut payload = sound();
    payload["root_components"] = json!([""]);
    assert_eq!(err(payload), "init-diagnosis/invalid-root-component");
    let mut payload = sound();
    payload["root_components"] = json!([1]);
    assert_eq!(err(payload), "init-diagnosis/invalid-root-component");

    let mut payload = sound();
    payload["ancestors"][0]["kind"] = json!("dir");
    assert_eq!(err(payload), "init-diagnosis/invalid-kind");

    let mut payload = sound();
    payload["ancestors"][0]["owner"] = json!(true);
    assert_eq!(err(payload), "init-diagnosis/invalid-owner");

    let mut payload = sound();
    payload["ancestors"][0]["other_writable"] = json!("no");
    assert_eq!(err(payload), "init-diagnosis/invalid-other-writable");

    let mut payload = sound();
    payload["private_root"]["mode_0700"] = json!(700);
    assert_eq!(err(payload), "init-diagnosis/invalid-mode");

    let mut payload = sound();
    payload["ancestors"] = json!("home");
    assert_eq!(err(payload), "init-diagnosis/invalid-ancestors");

    let mut payload = sound();
    payload["ancestors"] = json!(["home"]);
    assert_eq!(err(payload), "init-diagnosis/invalid-ancestor-row");

    // A blank label is not a nameless directory.
    let mut payload = sound();
    payload["ancestors"][0]["label"] = json!("   ");
    assert_eq!(err(payload), "init-diagnosis/invalid-label");
}

/// No caller string is echoed: the answer names a step by position.
#[test]
fn f06_op_no_caller_label_is_echoed_back() {
    let mut payload = sound();
    payload["ancestors"][0]["label"] = json!("/Users/somebody/private");
    payload["ancestors"][0]["kind"] = json!("missing");
    let answer = ok(payload);
    assert_eq!(answer["diagnosis"], "blocked");
    assert_eq!(answer["step"], "ancestor");
    assert_eq!(answer["index"], 0);
    assert_eq!(answer["problem"], "missing");
    assert_eq!(answer["remedy"], "create_this_ancestor");
    assert!(
        !answer.to_string().contains("somebody"),
        "a caller's path reached the answer: {answer}"
    );
}

/// An empty chain cannot answer ready through this boundary either, and the
/// uncovered component is named by position.
#[test]
fn f06_op_an_empty_chain_is_blocked_at_the_chain_step() {
    let mut payload = sound();
    payload["ancestors"] = json!([]);
    let answer = ok(payload);
    assert_eq!(answer["diagnosis"], "blocked");
    assert_eq!(answer["step"], "component");
    assert_eq!(answer["index"], 0);
    assert_eq!(answer["problem"], "chain_incomplete");
    assert_eq!(answer["remedy"], "check_the_whole_chain");
    assert_eq!(answer["ready"], false);

    // Absent entirely: the same answer, not a sound chain.
    let mut payload = sound();
    payload.as_object_mut().unwrap().remove("ancestors");
    assert_eq!(ok(payload)["problem"], "chain_incomplete");
}

/// **The behavioural case for the new fact.** A boundary that let the path go
/// unstated and walked whatever ancestors it was given would answer `ready`
/// for a chain nobody can check — which is exactly the f6b defect, re-made at
/// the wire. An unstated path holds; a stated one is checked against.
#[test]
fn f06_op_an_unstated_path_holds_and_a_stated_one_is_checked() {
    let mut payload = sound();
    payload.as_object_mut().unwrap().remove("root_components");
    let answer = ok(payload);
    assert_eq!(answer["diagnosis"], "undetermined");
    assert_eq!(answer["step"], "ancestor_chain");
    assert_eq!(answer["missing_fact"], "root_components");
    assert_eq!(answer["ready"], false);

    // Wave21's case through the boundary: one sound entry, two components.
    let mut payload = sound();
    payload["root_components"] = json!(["home", "home/work"]);
    payload["private_root"]["root_components_observed"] = json!(2);
    let answer = ok(payload);
    assert_eq!(answer["diagnosis"], "blocked");
    assert_eq!(answer["step"], "component");
    assert_eq!(answer["index"], 1);
    assert_eq!(answer["problem"], "chain_incomplete");

    // And every other way the chain can fail, each under its own name.
    let mut payload = sound();
    payload["root_components"] = json!(["home", "home/work"]);
    payload["private_root"]["root_components_observed"] = json!(2);
    payload["ancestors"] = json!([ancestor(), ancestor()]);
    assert_eq!(ok(payload)["problem"], "chain_duplicated");

    let mut payload = sound();
    payload["ancestors"][0]["component"] = json!(9);
    let answer = ok(payload);
    assert_eq!(answer["problem"], "chain_entry_unknown");
    assert_eq!(answer["step"], "ancestor");

    let mut payload = sound();
    payload["root_components"] = json!(["home", "home/work"]);
    payload["private_root"]["root_components_observed"] = json!(2);
    let mut second = ancestor();
    second["component"] = json!(1);
    payload["ancestors"] = json!([second, ancestor()]);
    assert_eq!(ok(payload)["problem"], "chain_out_of_order");
}

// --- Wave34 f6d: the component list is tied to the private root fact. ---

/// A path of `depth` components, of which the chain covers `covered`, with the
/// private root observed at `observed` components.
fn stated(depth: usize, covered: usize, observed: Option<usize>) -> Value {
    let components: Vec<Value> = (0..depth).map(|i| json!(format!("c{i}"))).collect();
    let ancestors: Vec<Value> = (0..covered)
        .map(|i| {
            json!({"label": format!("c{i}"), "component": i, "kind": "directory",
                   "owner": "own", "other_writable": false})
        })
        .collect();
    let mut root = json!({
        "label": "mine/.aigentry", "kind": "directory", "owner": "own",
        "other_writable": false, "mode_0700": true
    });
    if let Some(n) = observed {
        root["root_components_observed"] = json!(n);
    }
    json!({
        "ancestors": ancestors,
        "root_components": components,
        "private_root": root,
        "same_target_as_checked": true
    })
}

/// Understating the path must not reach ready: the one-component list and the
/// single ancestor agree with each other, and disagree with the private root
/// the walk actually observed.
#[test]
fn f06_op_an_understated_path_cannot_be_ready() {
    // Old code: ready, for a chain that is not this root's.
    let answer = ok(stated(1, 1, Some(3)));
    assert_eq!(answer["diagnosis"], "blocked", "{answer}");
    assert_eq!(answer["step"], "ancestor_chain", "{answer}");
    assert_eq!(answer["problem"], "root_components_disagree", "{answer}");
    assert_eq!(answer["remedy"], "check_the_whole_chain", "{answer}");
    assert_eq!(answer["ready"], false, "{answer}");

    // Overstating it is the same disagreement, not a different one.
    let answer = ok(stated(3, 3, Some(1)));
    assert_eq!(answer["problem"], "root_components_disagree", "{answer}");

    // Near miss: the list, the entries and the observation agree. Still ready.
    let answer = ok(stated(3, 3, Some(3)));
    assert_eq!(answer["diagnosis"], "ready", "{answer}");
    assert_eq!(answer["ready"], true, "{answer}");
}

/// How many components the private root was observed with is a fact the
/// adapter states, never one the kernel assumes from the list it was handed.
#[test]
fn f06_op_the_observed_component_count_is_required() {
    let answer = ok(stated(1, 1, None));
    assert_eq!(answer["diagnosis"], "undetermined", "{answer}");
    assert_eq!(answer["step"], "ancestor_chain", "{answer}");
    assert_eq!(
        answer["missing_fact"], "root_components_observed",
        "{answer}"
    );
    assert_eq!(answer["ready"], false, "{answer}");
}
