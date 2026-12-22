//! A04 — the JSON boundary of the root-resolution kernel, in the dispatch
//! convention. Every path below is a dummy label inside a made-up tree; this
//! file touches no filesystem, reads no environment and resolves nothing
//! relative to a working directory.

use aigentry_runtime::roots_op::dispatch;
use aigentry_runtime::route;
use serde_json::{json, Value};

// The labels are made up, but their *shape* is not: an absolute path on Windows
// carries a drive prefix, so a `/dummy/...` literal would be judged relative there and
// every case below would stop at `root_not_absolute` instead of reaching the rule it
// states. Only the spelling changes per platform; the unix text is unchanged.
#[cfg(not(windows))]
mod shape {
    pub const ROOT: &str = "/dummy/root";
    pub const BIN: &str = "/dummy/root/bin/aigentry";
    pub const OTHER: &str = "/dummy/other";
    pub const DOTS: &str = "/dummy/../dummy/root";
    pub const PRIVATE: &str = "/Users/somebody/private-root";
}
#[cfg(windows)]
mod shape {
    pub const ROOT: &str = r"C:\dummy\root";
    pub const BIN: &str = r"C:\dummy\root\bin\aigentry";
    pub const OTHER: &str = r"C:\dummy\other";
    pub const DOTS: &str = r"C:\dummy\..\dummy\root";
    pub const PRIVATE: &str = r"C:\Users\somebody\private-root";
}
use shape::{BIN, DOTS, OTHER, PRIVATE, ROOT};

fn dir_row(path: &str) -> Value {
    json!({"path": path, "is_dir": true, "is_file": false, "dev": 11, "ino": 22})
}

fn file_row(path: &str) -> Value {
    json!({"path": path, "is_dir": false, "is_file": true, "dev": 11, "ino": 23})
}

/// A fully stated, resolvable request.
fn sound() -> Value {
    json!({
        "root": {"path": ROOT, "provenance": "flag"},
        "binary": {"path": BIN, "provenance": "flag"},
        "port": {"value": 41_234, "provenance": "flag"},
        "observations": [dir_row(ROOT), file_row(BIN)]
    })
}

/// Wave33 item 6: the two fields the field table found unpinned — an
/// observation's `ino` and its `canonical`. Absent, null and a wrong type for
/// each.
#[test]
fn a04_op_the_inode_and_the_canonical_path_are_pinned() {
    // `ino` is half of a strong identity. Absent or null is "not identified",
    // which must not read as identified, and a non-count refuses.
    let mut absent = sound();
    absent["observations"][0]
        .as_object_mut()
        .unwrap()
        .remove("ino");
    let answer = ok(absent);
    assert_eq!(
        answer["root_identity_strong"], false,
        "half an identity is not an identity"
    );
    let mut null = sound();
    null["observations"][0]["ino"] = json!(null);
    assert_eq!(ok(null)["root_identity_strong"], false);
    assert_eq!(ok(sound())["root_identity_strong"], true);
    for wrong in [json!("22"), json!(-1), json!(2.5), json!(true), json!([])] {
        let mut odd = sound();
        odd["observations"][0]["ino"] = wrong;
        assert_eq!(err(odd), "root-resolve/invalid-identity");
    }

    // `canonical` absent or null means the path resolves to itself — stated, not
    // a licence to follow a link — and a non-path refuses.
    assert_eq!(ok(sound())["section"], "A04");
    let mut null = sound();
    null["observations"][0]["canonical"] = json!(null);
    assert_eq!(ok(null)["section"], "A04");
    let mut elsewhere = sound();
    elsewhere["observations"][0]["canonical"] = json!(OTHER);
    let answer = ok(elsewhere);
    assert_eq!(
        answer["root_path_tag"],
        ok(sound())["root_path_tag"],
        "the request is the same request"
    );
    assert_ne!(
        answer,
        ok(sound()),
        "but a root that resolves elsewhere does not answer the same"
    );
    for wrong in [json!(7), json!(true), json!([]), json!({}), json!("")] {
        let mut odd = sound();
        odd["observations"][0]["canonical"] = wrong;
        assert_eq!(err(odd), "root-resolve/invalid-canonical");
    }
}

fn ok(payload: Value) -> Value {
    dispatch("root-resolve", &payload).expect("answered")
}

fn err(payload: Value) -> &'static str {
    dispatch("root-resolve", &payload).expect_err("refused")
}

#[test]
fn a04_op_the_route_reaches_the_kernel_and_answers_its_own_names() {
    let answer = route("root-resolve", &sound()).expect("routed");
    assert_eq!(answer["section"], "A04");
    assert_eq!(answer["resolved"], true);
    assert_eq!(answer["root_provenance"], "flag");
    assert_eq!(answer["binary_provenance"], "flag");
    assert_eq!(answer["port"], 41_234);
    assert_eq!(answer["root_identity_strong"], true);
}

#[test]
fn a04_op_an_op_it_does_not_own_runs_nothing() {
    assert_eq!(
        dispatch("audit", &sound()),
        Err("root-resolve/unsupported-op")
    );
    assert_eq!(
        dispatch("root-resolve", &json!([])),
        Err("root-resolve/payload-must-be-object")
    );
}

/// **The behavioural case A04 exists for.** The CH baseline filled an
/// unconfigured root from `HOME`. A boundary with any such default would
/// answer with a plan here; this one answers the kernel's
/// `root_unconfigured`, and it answers it identically whatever the process
/// environment says — the environment is set to something plausible first, so
/// the case fails if the answer ever consults it.
#[test]
fn a04_op_nothing_is_taken_from_env_home_or_cwd() {
    let mut payload = sound();
    payload.as_object_mut().unwrap().remove("root");

    let before = ok(payload.clone());
    assert_eq!(before["resolved"], false);
    assert_eq!(before["error"], "root_unconfigured");

    // Same question, with an environment that would answer it if anything
    // here looked. `set_var` is process-local and is removed again below.
    let home_before = std::env::var_os("HOME");
    std::env::set_var("HOME", ROOT);
    std::env::set_var("AIGENTRY_ROOT", ROOT);
    std::env::set_var("AIGENTRY_PREFIX", ROOT);
    std::env::set_var("PORT", "41234");
    let during = ok(payload.clone());
    std::env::remove_var("AIGENTRY_ROOT");
    std::env::remove_var("AIGENTRY_PREFIX");
    std::env::remove_var("PORT");
    match home_before {
        Some(home) => std::env::set_var("HOME", home),
        None => std::env::remove_var("HOME"),
    }
    assert_eq!(during, before, "the answer moved with the environment");

    // A relative root cannot be resolved without a cwd, and is refused rather
    // than joined to one.
    let mut relative = sound();
    relative["root"] = json!({"path": "root", "provenance": "flag"});
    let answer = ok(relative);
    assert_eq!(answer["resolved"], false);
    assert_eq!(answer["error"], "root_not_absolute");

    // And `.`/`..` are not walked, here or anywhere.
    let mut dots = sound();
    dots["root"] = json!({"path": DOTS, "provenance": "flag"});
    assert_eq!(ok(dots)["error"], "root_not_canonical");
}

/// **The second behavioural case.** A path nobody stated an observation of is
/// not "there": a boundary that defaulted an unobserved path to a readable
/// directory — or that handed the kernel the *real* filesystem — would resolve
/// this. Nothing is resolved, and the same holds for the binary.
#[test]
fn a04_op_an_unobserved_path_is_never_a_usable_one() {
    let mut payload = sound();
    payload["observations"] = json!([file_row(BIN)]);
    let answer = ok(payload);
    assert_eq!(answer["resolved"], false);
    assert_eq!(answer["error"], "root_unusable");
    assert_eq!(answer["reason"], "not readable");

    let mut payload = sound();
    payload["observations"] = json!([dir_row(ROOT)]);
    let answer = ok(payload);
    assert_eq!(answer["error"], "binary_unusable");
    assert_eq!(answer["reason"], "not readable");

    // No observations at all: nobody looked, nothing resolves.
    let mut payload = sound();
    payload.as_object_mut().unwrap().remove("observations");
    assert_eq!(ok(payload)["error"], "root_unusable");
}

/// Nothing is coerced, and every malformed fact is its own named refusal.
#[test]
fn a04_op_malformed_facts_are_named_refusals_and_nothing_is_coerced() {
    let mut payload = sound();
    payload["root"] = json!(ROOT);
    assert_eq!(err(payload), "root-resolve/invalid-root");

    let mut payload = sound();
    payload["root"]["path"] = json!("   ");
    assert_eq!(err(payload), "root-resolve/invalid-root-path");

    // A value with no stated origin, and one whose origin is not a stated word.
    let mut payload = sound();
    payload["root"]
        .as_object_mut()
        .unwrap()
        .remove("provenance");
    assert_eq!(err(payload), "root-resolve/invalid-provenance");
    let mut payload = sound();
    payload["binary"]["provenance"] = json!("default");
    assert_eq!(err(payload), "root-resolve/invalid-provenance");

    // The port is a number, not a string of one, and not a rounded float.
    for bad in [json!("41234"), json!(41_234.5), json!(true), json!(null)] {
        let mut payload = sound();
        payload["port"]["value"] = bad.clone();
        assert_eq!(err(payload), "root-resolve/invalid-port", "{bad}");
    }
    let mut payload = sound();
    payload["port"] = json!(41_234);
    assert_eq!(err(payload), "root-resolve/invalid-port");

    // Observations: a row without its type is malformed, not "neither".
    let mut payload = sound();
    payload["observations"][0]
        .as_object_mut()
        .unwrap()
        .remove("is_dir");
    assert_eq!(err(payload), "root-resolve/invalid-observation");
    let mut payload = sound();
    payload["observations"][0]["is_file"] = json!("no");
    assert_eq!(err(payload), "root-resolve/invalid-observation");
    let mut payload = sound();
    payload["observations"][0]["dev"] = json!("11");
    assert_eq!(err(payload), "root-resolve/invalid-identity");
    let mut payload = sound();
    payload["observations"] = json!({});
    assert_eq!(err(payload), "root-resolve/invalid-observations");
    let mut payload = sound();
    payload["observations"] = json!([ROOT]);
    assert_eq!(err(payload), "root-resolve/invalid-observation-row");
    let mut payload = sound();
    payload["observations"] = json!([dir_row(ROOT), dir_row(ROOT)]);
    assert_eq!(err(payload), "root-resolve/duplicate-observation");

    let mut payload = sound();
    payload["cancelled"] = json!("yes");
    assert_eq!(err(payload), "root-resolve/invalid-cancelled");
}

/// No caller string crosses back — not even the redacted last component the
/// kernel's own error carries.
#[test]
fn a04_op_no_caller_path_is_echoed_back() {
    let mut payload = sound();
    payload["root"] = json!({"path": PRIVATE, "provenance": "flag"});
    payload["observations"] = json!([file_row(BIN)]);
    let answer = ok(payload);
    assert_eq!(answer["error"], "root_unusable");
    let rendered = answer.to_string();
    for leak in ["somebody", "private-root", "Users"] {
        assert!(
            !rendered.contains(leak),
            "{leak} reached the answer: {answer}"
        );
    }
}

/// The port and the cancel flag, each answered by the kernel's own name. A
/// boundary that supplied a default port would hide the first of these.
#[test]
fn a04_op_the_port_is_never_defaulted_and_a_cancel_is_answered() {
    let mut payload = sound();
    payload.as_object_mut().unwrap().remove("port");
    let answer = ok(payload);
    assert_eq!(answer["resolved"], false);
    assert_eq!(answer["error"], "port_invalid");

    for bad in [0, 65_536, -1] {
        let mut payload = sound();
        payload["port"]["value"] = json!(bad);
        assert_eq!(ok(payload)["error"], "port_invalid", "{bad}");
    }

    let mut payload = sound();
    payload["cancelled"] = json!(true);
    assert_eq!(ok(payload)["error"], "cancelled");

    // A root that was observed, but as a file: usable is a value, not a guess.
    let mut payload = sound();
    payload["observations"] = json!([file_row(ROOT), file_row(BIN)]);
    let answer = ok(payload);
    assert_eq!(answer["error"], "root_unusable");
    assert_eq!(answer["reason"], "is not a directory");

    // A platform with no dev/ino still resolves, and says the identity is weak
    // rather than claiming a replacement would be noticed.
    let mut payload = sound();
    payload["observations"] = json!([
        {"path": ROOT, "is_dir": true, "is_file": false},
        {"path": BIN, "is_dir": false, "is_file": true}
    ]);
    let answer = ok(payload);
    assert_eq!(answer["resolved"], true);
    assert_eq!(answer["root_identity_strong"], false);
}
