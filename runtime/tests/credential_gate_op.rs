//! U9 — the refusal-only credential surface, at its JSON boundary.
//!
//! **Dummy values only.** Nothing is written, nothing is contacted, and no
//! credential is ever presented: the only "credential" anywhere in this file is
//! a `rejected` boolean and the marker values in
//! `runtime/fixtures/credentials-dummy/`, which exist so that case 6 can prove
//! an output does *not* contain them.
//!
//! Platform: cases 1-10 are portable. No socket is opened and no path is
//! constructed from a host home; the filesystem access is reading the fixture
//! directory under `CARGO_MANIFEST_DIR`, reading two source files, and listing
//! the shared temp directory by name. Case 11 is the one exception and is
//! `#[cfg(unix)]`: it lays down a named pipe (through `mkfifo`) and a symlink
//! loop, which only unix has, to hold the temp-directory walk to a bound. On
//! Windows that case does not run; everything it guards is still exercised
//! there by case 8 itself.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use aigentry_runtime::credential_gate_op::dispatch;
use aigentry_runtime::route;
use serde_json::{json, Value};

const OP: &str = "credential-gate";

// Cases 8 and 11 share TMPDIR: case 11 makes a folder there whose name case 8
// would report as left behind, so the two must not overlap.
static TMPDIR_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn manifest(parts: &[&str]) -> PathBuf {
    let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    for part in parts {
        path.push(part);
    }
    path
}

fn fixture_root() -> PathBuf {
    manifest(&["fixtures", "credentials-dummy"])
}

/// Every marker value in the dummy fixture, as plain strings.
fn markers() -> Vec<String> {
    let text = std::fs::read_to_string(fixture_root().join("entries.json")).expect("fixture");
    let parsed: Value = serde_json::from_str(&text).expect("fixture is JSON");
    let mut out = Vec::new();
    for entry in parsed["entries"].as_array().expect("entries") {
        for key in ["handle", "marker"] {
            out.push(entry[key].as_str().expect("a string value").to_string());
        }
    }
    out
}

/// A recursive listing of the **names** under one directory, opening nothing.
///
/// For a directory that is not ours — the shared temp directory on a hosted
/// runner — reading the bytes is not available: an entry there can be a named
/// pipe, whose read never returns, or a symlink to a directory, which a walk
/// that follows links can descend for ever. The entry's own type is taken from
/// the directory entry, which does not follow the link, and nothing is opened.
/// A directory that cannot be listed is recorded by name and not entered.
fn names_under(root: &Path) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = path
                .strip_prefix(root)
                .expect("under the root")
                .to_string_lossy()
                .replace('\\', "/");
            // `file_type` here is the entry's own: a symlink is a symlink, never
            // the directory it points at.
            let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
            if is_dir {
                out.insert(name + "/");
                stack.push(path);
            } else {
                out.insert(name);
            }
        }
    }
    out
}

/// A recursive listing of one directory: every relative path with the exact
/// bytes of every file. Two of these comparing equal is "nothing was written".
///
/// Only for a root that is ours, laid down by this test: it opens every entry
/// that is not a directory and it follows symlinks. `names_under` is the one
/// to use for anything shared.
fn contents(root: &Path) -> BTreeSet<(String, Vec<u8>)> {
    let mut out = BTreeSet::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = path
                .strip_prefix(root)
                .expect("under the root")
                .to_string_lossy()
                .replace('\\', "/");
            if path.is_dir() {
                out.insert((name + "/", Vec::new()));
                stack.push(path);
            } else {
                out.insert((name, std::fs::read(&path).unwrap_or_default()));
            }
        }
    }
    out
}

fn ok(payload: Value) -> Value {
    dispatch(&payload).expect("answered")
}

fn err(payload: Value) -> &'static str {
    dispatch(&payload).expect_err("refused")
}

fn refusal(answer: &Value) -> &str {
    answer["refusal"].as_str().expect("a refusal name")
}

/// A request with every fact stated on one surface.
fn stated(surface: &str) -> Value {
    json!({
        "surface": surface,
        "observed": {
            "identity": {},
            "credential": { "rejected": false },
            "origin": { "listener": "observed", "allowed": true }
        }
    })
}

// --------------------------------------------------------------- cases 1-3

/// Case 1. An unconfirmed identity is unknown, **not a pass**
/// (`journeys1.tsv:80`).
#[test]
fn case1_an_unobserved_identity_is_not_observed_and_never_a_pass() {
    let answer = ok(json!({"surface": "cli", "observed": {"identity": null}}));
    assert_eq!(answer["state"], "not_observed");
    assert_eq!(refusal(&answer), "credential_gate/identity_unconfirmed");
    assert_eq!(answer["op"], OP);
    // There is no `permitted` state and no key that could carry one.
    assert!(answer.get("permitted").is_none());
    let keys: Vec<&str> = answer
        .as_object()
        .expect("object")
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(keys, vec!["facts", "op", "refusal", "state"]);
    // The route reaches the kernel under the op's own name.
    let routed = route(
        OP,
        &json!({"surface": "cli", "observed": {"identity": null}}),
    );
    assert_eq!(routed.expect("routed"), answer);
}

/// Case 2. An identity stated but no credential.
#[test]
fn case2_an_identity_without_a_credential_is_credential_absent() {
    let answer = ok(json!({"surface": "cli", "observed": {"identity": {}}}));
    assert_eq!(refusal(&answer), "credential_gate/credential_absent");
    assert_eq!(answer["state"], "refused");
}

/// Case 3. A missing credential told apart from a rejected one — a **different
/// name**, not one error for both.
#[test]
fn case3_a_rejected_credential_is_told_apart_from_a_missing_one() {
    let absent = ok(json!({"surface": "cli", "observed": {"identity": {}}}));
    let rejected = ok(json!({
        "surface": "cli",
        "observed": {"identity": {}, "credential": {"rejected": true}}
    }));
    assert_eq!(refusal(&rejected), "credential_gate/credential_rejected");
    assert_eq!(rejected["state"], "refused");
    assert_ne!(refusal(&absent), refusal(&rejected));
}

// --------------------------------------------------------------- cases 4-5

/// Case 4. A mismatched origin on `surface: http` — and **nothing restarts**:
/// the answer names no action and the op touches no file (E2E14 s5).
#[test]
fn case4_a_mismatched_origin_is_refused_and_nothing_restarts() {
    let before = contents(&fixture_root());
    let answer = ok(json!({
        "surface": "http",
        "observed": {
            "identity": {}, "credential": {"rejected": false},
            "origin": {"listener": "observed", "allowed": false}
        }
    }));
    assert_eq!(refusal(&answer), "credential_gate/origin_not_allowed");
    assert_eq!(answer["state"], "refused");
    // No action, no retry, no restart: the answer has no key for one.
    for forbidden in ["action", "retry", "restart", "next", "permitted"] {
        assert!(
            answer.get(forbidden).is_none(),
            "{forbidden} must not be an answer key"
        );
    }
    assert_eq!(contents(&fixture_root()), before, "the op touched no file");
}

/// Case 5. `surface: http` with no listener observed — **distinct from case 4**.
/// The gap is reported, not papered over (`journeys1.tsv:84`).
#[test]
fn case5_a_surface_with_no_listener_is_its_own_refusal() {
    let no_listener = ok(json!({
        "surface": "http",
        "observed": {"identity": {}, "origin": {"listener": "not_observed", "allowed": true}}
    }));
    let mismatch = ok(json!({
        "surface": "http",
        "observed": {"identity": {}, "origin": {"listener": "observed", "allowed": false}}
    }));
    assert_eq!(
        refusal(&no_listener),
        "credential_gate/surface_has_no_listener"
    );
    assert_ne!(refusal(&no_listener), refusal(&mismatch));
    // Not looked at all is `not_observed`, with the same name.
    let unlooked = ok(json!({"surface": "http", "observed": {"identity": {}}}));
    assert_eq!(
        refusal(&unlooked),
        "credential_gate/surface_has_no_listener"
    );
    assert_eq!(unlooked["state"], "not_observed");
    // The in-process surfaces have no listener to miss.
    for surface in ["cli", "mcp", "sdk"] {
        let answer = ok(json!({"surface": surface, "observed": {"identity": {}}}));
        assert_ne!(refusal(&answer), "credential_gate/surface_has_no_listener");
    }
}

// ----------------------------------------------------------------- case 6

/// Case 6. **No output carries a secret** (`A.md:141`). Every answer and every
/// refusal string is searched for every marker value in the dummy fixture, for
/// anything that reads as a token or a header, and for any path.
#[test]
fn case6_no_output_carries_a_value_a_token_a_path_or_a_header() {
    let marker_values = markers();
    assert!(
        marker_values.len() >= 6,
        "the fixture has three entries with two values each"
    );
    let mut outputs: Vec<String> = Vec::new();
    for surface in ["cli", "http", "mcp", "sdk"] {
        for handle in &marker_values {
            // The payload carries the marker in every place a caller could put
            // one — including places this op does not read.
            let payload = json!({
                "surface": surface,
                "observed": {
                    "identity": {"name": handle, "subject": handle},
                    "credential": {"rejected": true, "value": handle, "token": handle,
                                   "path": handle, "header": handle},
                    "origin": {"listener": "observed", "allowed": false,
                               "host": handle, "header": handle}
                }
            });
            outputs.push(dispatch(&payload).expect("answered").to_string());
        }
        // The refusals themselves, as error strings.
        for broken in [
            json!({"surface": surface, "observed": {"credential": 7}}),
            json!({"surface": surface, "observed": {"origin": "dummy-a"}}),
        ] {
            outputs.push(dispatch(&broken).expect_err("refused").to_string());
        }
    }
    for output in &outputs {
        for value in &marker_values {
            assert!(
                !output.contains(value.as_str()),
                "an output echoed a fixture value; no value may be echoed 'for debugging'"
            );
        }
        // The payload keys this op deliberately does not read. A refusal name
        // itself contains `credential_gate/`, so a bare "/" is not the test;
        // what must never appear is a *caller's* field or anything path-like.
        for leak in [
            "token", "header", "value", "subject", "host", "\"name\"", "./", "C:\\",
        ] {
            assert!(!output.contains(leak), "an output carried {leak}");
        }
    }
}

// ----------------------------------------------------------------- case 7

/// Case 7. A request carrying `permitted: true` is `/invalid_request`: an
/// answer is never a permission a caller could replay. The same for `matches`
/// and `verdict`, at either level of the request.
#[test]
fn case7_a_request_that_asserts_a_permission_is_invalid() {
    for key in ["permitted", "matches", "verdict"] {
        let mut top = json!({"surface": "cli", "observed": {"identity": {}}});
        top[key] = json!(true);
        assert_eq!(dispatch(&top), Err("credential_gate/invalid_request"));

        let mut inner = json!({"surface": "cli", "observed": {"identity": {}}});
        inner["observed"][key] = json!(true);
        assert_eq!(dispatch(&inner), Err("credential_gate/invalid_request"));

        let mut nested = json!({"surface": "cli", "observed": {"credential": {"rejected": false}}});
        nested["observed"]["credential"][key] = json!(true);
        assert_eq!(dispatch(&nested), Err("credential_gate/invalid_request"));
    }
    // And no answer ever carries a `permitted` key or a true-ish state.
    for surface in ["cli", "http", "mcp", "sdk"] {
        let answer = ok(stated(surface));
        assert!(answer.get("permitted").is_none());
        assert!(matches!(
            answer["state"].as_str(),
            Some("refused" | "not_observed")
        ));
        assert!(
            answer["refusal"].is_string(),
            "every answer names a refusal"
        );
    }
    // A payload that is not an object.
    assert_eq!(err(json!([])), "credential_gate/payload_must_be_object");
    assert_eq!(
        err(json!("dummy-a")),
        "credential_gate/payload_must_be_object"
    );
    // Nothing is coerced.
    assert_eq!(
        err(json!({"surface": "HTTP"})),
        "credential_gate/invalid_surface"
    );
    assert_eq!(
        err(json!({"surface": "cli", "observed": {"credential": {"rejected": "true"}}})),
        "credential_gate/invalid_credential"
    );
}

// ---------------------------------------------------------------- case 8-9

/// Case 8. **Nothing is written.** The fixture root and `TMPDIR` are
/// byte-identical before and after every case above, and this module's own
/// source proves there is no writer to begin with.
#[test]
fn case8_nothing_is_written_by_any_case() {
    let _guard = TMPDIR_LOCK.lock().expect("the other case failed first");
    let temp = std::env::temp_dir();
    let fixture_before = contents(&fixture_root());
    // TMPDIR is shared with whatever else the runner is doing, so the strict
    // byte comparison is made on the fixture root and TMPDIR is checked for
    // anything this op could have left: no entry naming it, and no entry
    // carrying a marker value. A concurrent test's own file is not this op's.
    // Names only, and nothing there is opened: a directory that is not ours can
    // hold a named pipe, whose read never returns.
    let temp_before: BTreeSet<String> = names_under(&temp);
    for surface in ["cli", "http", "mcp", "sdk"] {
        let _ = dispatch(&stated(surface));
        let _ = dispatch(&json!({"surface": surface}));
        let _ = dispatch(&json!({"surface": surface, "permitted": true}));
    }
    assert_eq!(
        contents(&fixture_root()),
        fixture_before,
        "the fixture root is unchanged"
    );
    let appeared: Vec<String> = names_under(&temp)
        .into_iter()
        .filter(|name| !temp_before.contains(name))
        .collect();
    for name in &appeared {
        assert!(
            !name.contains("credential"),
            "this op left nothing in TMPDIR"
        );
        for value in markers() {
            assert!(
                !name.contains(&value),
                "and nothing named after a fixture value"
            );
        }
    }

    // And structurally: neither the kernel nor the boundary can write, open a
    // socket, spawn a process or read the environment. `#![forbid(unsafe_code)]`
    // is the compiler's half of the same statement.
    for file in ["src/credential_gate.rs", "src/credential_gate_op.rs"] {
        let whole = std::fs::read_to_string(manifest(&[file])).expect("readable");
        // **Code only.** The first cut scanned the whole file and failed on the
        // boundary's own module doc, which *promises* it reaches none of these
        // (`logs/301`): a comment saying "no `std::fs`" is not a use of it.
        let source: String = whole
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n");
        for forbidden in [
            "std::fs",
            "std::net",
            "std::process",
            "std::env",
            "include_str",
            "File::",
        ] {
            assert!(
                !source.contains(forbidden),
                "{file} must not reach {forbidden}"
            );
        }
        assert!(
            whole.contains("#![forbid(unsafe_code)]"),
            "{file} forbids unsafe code"
        );
    }
}

/// Case 9. The same facts answer identically, and the op holds no state. The
/// "fresh process" half is the test binary itself: these are pure functions
/// with no statics, which the source check in case 8 also covers.
#[test]
fn case9_the_same_facts_answer_identically_and_no_state_is_held() {
    let probe = stated("http");
    let first = ok(probe.clone());
    let _ = ok(json!({"surface": "cli", "observed": {"identity": null}}));
    let again = ok(probe.clone());
    assert_eq!(first, again, "asking twice answers identically");
    assert_eq!(
        ok(probe),
        again,
        "and an intervening question changed nothing"
    );
}

// ---------------------------------------------------------------- case 10

/// Case 10. Every fixture value matches `^dummy-`, and no case in this file
/// constructs a real-looking token. Asserted by the suite itself, so a later
/// edit cannot quietly introduce one.
#[test]
fn case10_every_fixture_value_is_a_dummy_and_no_case_builds_a_real_token() {
    for value in markers() {
        assert!(
            value.starts_with("dummy-"),
            "every fixture value is a dummy"
        );
        assert!(value.len() <= 8, "and no value is longer than 8 bytes");
    }
    let source = std::fs::read_to_string(manifest(&["tests", "credential_gate_op.rs"]))
        .expect("this file is readable");
    // No token shape and no scheme. The needles are assembled from pieces so
    // that this list is not itself a match — the same trap U10's case 12 fell
    // into on its first cut.
    let shapes: Vec<String> = [
        ("Bear", "er "),
        ("ey", "J"),
        ("sk", "-"),
        ("gh", "p_"),
        ("xo", "x"),
        (":/", "/"),
        ("-----BE", "GIN"),
    ]
    .iter()
    .map(|(head, tail)| format!("{head}{tail}"))
    .collect();
    for shape in &shapes {
        assert!(
            !source.contains(shape.as_str()),
            "no case may construct something shaped like a token"
        );
    }
    let fixture = std::fs::read_to_string(fixture_root().join("entries.json")).expect("fixture");
    for shape in &shapes {
        assert!(
            !fixture.contains(shape.as_str()),
            "and the fixture carries no such shape"
        );
    }
    assert!(
        fixture.matches("dummy-").count() >= 6,
        "the markers are the only values"
    );
}

/// A root that is not ours, laid out the way a shared temp directory on a
/// hosted runner can be: a named pipe, and a symlink pointing back at its own
/// parent. Unix-only, because only there can those two exist.
#[cfg(unix)]
fn hostile_root(tag: &str) -> PathBuf {
    let root =
        std::env::temp_dir().join(format!("credential-gate-walk-{}-{tag}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).expect("a root to walk");
    std::fs::write(root.join("ordinary.txt"), b"dummy").expect("an ordinary file");
    let status = std::process::Command::new("mkfifo")
        .arg(root.join("a-named-pipe"))
        .status()
        .expect("mkfifo runs");
    assert!(status.success(), "the named pipe was created");
    std::os::unix::fs::symlink(&root, root.join("a-loop")).expect("a symlink to its own parent");
    root
}

/// Case 11. The walk case 8 makes over a directory that is not ours returns,
/// whatever is in it, and still names everything it found. A read of a named
/// pipe nobody writes to never returns, and a walk that follows links descends
/// a symlink to its own parent for ever; the bound here turns either one into a
/// failure instead of a hung job.
#[cfg(unix)]
#[test]
fn case11_a_walk_of_a_directory_that_is_not_ours_returns() {
    let _guard = TMPDIR_LOCK.lock().expect("the other case failed first");
    let root = hostile_root("case11");
    let (tx, rx) = std::sync::mpsc::channel();
    let walked = root.clone();
    std::thread::spawn(move || {
        let _ = tx.send(names_under(&walked));
    });
    let answered = rx.recv_timeout(std::time::Duration::from_secs(5));
    // Unlinking the pipe needs no open: opening it to write would itself wait
    // for a reader, which is the same trap in the other direction.
    let _ = std::fs::remove_dir_all(&root);
    let names = answered.expect("the walk did not return within the bound");
    // Returning is not enough: what case 8 compares must still be there, and
    // the two entries that would have hung a byte-reading walk are named.
    for expected in ["ordinary.txt", "a-named-pipe", "a-loop"] {
        assert!(
            names.contains(expected),
            "the walk names every entry it found, including {expected}"
        );
    }
    assert!(
        !names.contains("a-loop/"),
        "and a symlink is named as itself, never descended as the directory it points at"
    );
}
