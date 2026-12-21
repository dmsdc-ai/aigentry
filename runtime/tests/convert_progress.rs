//! U2 — the conversion progress record, REC02 step 3, case by case.
//!
//! The eleven cases of `U2-convert-progress.md`, in the spec's order. Every
//! restart case is a **real second process**: this test binary re-executes
//! itself, and the "kill" cases end that child with `abort()` — an actual
//! abnormal termination after the record was written, never a sleep, a timeout
//! guess or a simulated crash.
//!
//! Private scratch only: every path is created by this file under the build's
//! own target directory. Nothing pre-existing is read, written, chmod'd or
//! removed, and no journal root is ever created by the code under test.

#![cfg(unix)]

use std::fs;
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::{json, Value};

const TASK: &str = "1384";
const ATTEMPT: &str = "attempt-a";
const OP: &str = "convert-progress";

/// The first and the fourth of the six plan steps. Borrowed from the plan's
/// own vocabulary, never retyped as a parallel one.
const FIRST: &str = "stop-writers";
const FOURTH: &str = "build-separate-candidate";

/// Env vars naming the role a re-executed test binary must play, and where.
const ROLE: &str = "AIGENTRY_CONVERT_CHILD_ROLE";
const ROLE_ROOT: &str = "AIGENTRY_CONVERT_CHILD_ROOT";
/// The third field of the binding, so a child can be given a changed input.
const ROLE_SOURCE: &str = "AIGENTRY_CONVERT_CHILD_SOURCE";

/// This test binary's own private scratch, named for the pid so two binaries
/// at once cannot collide. Never a shared temp dir, never a home.
fn scratch_root() -> PathBuf {
    static ROOT: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    ROOT.get_or_init(|| {
        let base = std::env::current_exe()
            .expect("test binary path")
            .ancestors()
            .nth(3)
            .expect("a build target directory above the test binary")
            .join("convert-progress-fixtures");
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&base)
            .expect("scratch base");
        for attempt in 0u32..64 {
            let dir = base.join(format!("run-{}-{attempt}", std::process::id()));
            match fs::DirBuilder::new().mode(0o700).create(&dir) {
                Ok(()) => return fs::canonicalize(&dir).expect("canonical scratch"),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => panic!("scratch root: {e}"),
            }
        }
        panic!("every candidate scratch root name is in use");
    })
    .clone()
}

/// A fresh private directory of my own making, suitable as a journal root.
fn root(name: &str) -> PathBuf {
    let dir = scratch_root().join(name);
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&dir)
        .expect("fixture root");
    fs::canonicalize(&dir).expect("canonical root")
}

fn request(root: &Path, action: &str, step: Option<&str>, source: &str) -> Value {
    let mut payload = json!({
        "journal_root": root.to_str().expect("utf-8 fixture path"),
        "run": {"task": TASK, "attempt": ATTEMPT},
        "binding": {
            "reference_point": "rec-000042",
            "preserved_digest": "preserved-aaaa",
            "source_digest": source,
        },
        "action": action,
    });
    if let Some(step) = step {
        payload["step"] = json!(step);
    }
    payload
}

/// One call through the engine's own op table, exactly as the product would
/// reach it. Nothing here starts a process or opens a socket.
fn call(root: &Path, action: &str, step: Option<&str>) -> Result<Value, &'static str> {
    aigentry_runtime::route(OP, &request(root, action, step, "source-1111"))
}

fn ok(root: &Path, action: &str, step: Option<&str>) -> Value {
    call(root, action, step).expect("the record answers")
}

fn state(answer: &Value, step: &str) -> String {
    answer["steps"][step]
        .as_str()
        .unwrap_or_else(|| panic!("a word for {step} in {answer}"))
        .to_string()
}

fn list(answer: &Value, key: &str) -> Vec<String> {
    answer[key]
        .as_array()
        .unwrap_or_else(|| panic!("{key} is an array in {answer}"))
        .iter()
        .map(|v| v.as_str().expect("a step name").to_string())
        .collect()
}

// ── a real second process ────────────────────────────────────────────────

/// Re-execute this very test binary as a child playing `role` against `root`.
/// The parent blocks on the child's exit: no sleep and no timeout guess.
/// `expect_death` is for the roles that end in `abort()` — the kill cases.
fn child(role: &str, root: &Path, source: &str, expect_death: bool) {
    let exe = std::env::current_exe().expect("test binary path");
    let output = Command::new(exe)
        .args([
            "--exact",
            "child_entry",
            "--nocapture",
            "--test-threads",
            "1",
        ])
        .env(ROLE, role)
        .env(ROLE_ROOT, root)
        .env(ROLE_SOURCE, source)
        .output()
        .expect("re-execute this test binary");
    if expect_death {
        assert!(
            !output.status.success(),
            "child {role} was supposed to die mid-step, not exit cleanly"
        );
    } else {
        assert!(
            output.status.success(),
            "child {role} failed: {:?}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

/// The child half of the restart cases. Without `ROLE` there is nothing to
/// play, so this is a pass rather than a skip.
#[test]
fn child_entry() {
    let Ok(role) = std::env::var(ROLE) else {
        return;
    };
    let root = PathBuf::from(std::env::var(ROLE_ROOT).expect("child needs a root"));
    let source = std::env::var(ROLE_SOURCE).expect("child needs a source digest");
    let send = |action: &str, step: Option<&str>| {
        aigentry_runtime::route(OP, &request(&root, action, step, &source))
            .expect("the child's call answers")
    };
    match role.as_str() {
        // Began, and then gone — the record is all that is left of it.
        "begin" => {
            send("begin", None);
        }
        // Claimed, and killed **before** confirming: the crash-after-start
        // case the gate exists for.
        "claim-then-die" => {
            send("begin", None);
            send("claim", Some(FIRST));
            std::process::abort();
        }
        // Claimed, confirmed, and only then killed.
        "confirm-then-die" => {
            send("begin", None);
            send("claim", Some(FIRST));
            send("confirm", Some(FIRST));
            std::process::abort();
        }
        other => panic!("unknown role {other}"),
    }
}

// ── case 1 ───────────────────────────────────────────────────────────────

/// An absent record must not read as done.
#[test]
fn a_fresh_root_reads_every_step_absent_and_nothing_reusable() {
    let root = root("fresh");
    let answer = ok(&root, "read", None);
    for step in aigentry_runtime::convert_progress::STEPS {
        assert_eq!(
            state(&answer, step.code()),
            "absent",
            "an unrecorded step is absent, never done"
        );
    }
    assert!(list(&answer, "reusable").is_empty());
    assert_eq!(answer["run_state"], json!("absent"));
    assert_eq!(
        fs::read_dir(&root).expect("read_dir").count(),
        0,
        "asking a question must write nothing"
    );
}

// ── case 2 ───────────────────────────────────────────────────────────────

/// Durability: a `begin` in one process is the same binding in the next.
#[test]
fn a_begin_survives_into_a_second_process_as_the_same_binding() {
    let root = root("restart-begin");
    child("begin", &root, "source-1111", false);
    let answer = ok(&root, "read", None);
    assert_eq!(
        answer["run_state"],
        json!("begun"),
        "the second process reads the first one's begin"
    );
    assert_eq!(
        answer["discarded"],
        json!(false),
        "the same binding is not a changed input"
    );
}

// ── case 3 ───────────────────────────────────────────────────────────────

/// A claim nobody confirmed is pending, and is not reusable. This is the
/// distinction the whole row exists for.
#[test]
fn a_claim_killed_before_confirm_reads_pending_and_is_not_reusable() {
    let root = root("restart-claim");
    child("claim-then-die", &root, "source-1111", true);
    let answer = ok(&root, "read", None);
    assert_eq!(state(&answer, FIRST), "pending");
    assert_ne!(state(&answer, FIRST), "completed");
    assert!(
        !list(&answer, "reusable").contains(&FIRST.to_string()),
        "an unconfirmed claim is never reused"
    );
    assert!(list(&answer, "confirmed").is_empty());
}

// ── case 4 ───────────────────────────────────────────────────────────────

/// Confirmed survives a kill and is reusable; a second claim adds nothing.
/// **Duplicate slots 0.**
#[test]
fn a_confirmed_step_survives_a_kill_and_a_second_claim_adds_nothing() {
    let root = root("restart-confirm");
    child("confirm-then-die", &root, "source-1111", true);
    let before = ok(&root, "read", None);
    assert_eq!(state(&before, FIRST), "completed");
    assert_eq!(list(&before, "reusable"), vec![FIRST.to_string()]);

    assert_eq!(
        call(&root, "claim", Some(FIRST)),
        Err("convert_progress/already_confirmed"),
        "one confirmed step is not two"
    );
    assert_eq!(
        ok(&root, "read", None),
        before,
        "the refused claim changed no record: duplicate slots 0"
    );
}

// ── cases 5 and 6 ────────────────────────────────────────────────────────

/// A changed input is discarded and **preserved**: it reuses nothing, and the
/// original binding's confirmed steps are still there to be read (REC02;
/// `G.md:155`).
#[test]
fn a_changed_source_digest_is_discarded_and_the_prior_row_is_preserved() {
    let root = root("changed-input");
    ok(&root, "begin", None);
    ok(&root, "claim", Some(FIRST));
    ok(&root, "confirm", Some(FIRST));

    // Case 5: the same run, the same reference point and preserved copy — a
    // different source.
    let changed = request(&root, "begin", None, "source-2222");
    let answer = aigentry_runtime::route(OP, &changed).expect("a changed input still answers");
    assert_eq!(answer["discarded"], json!(true));
    assert!(
        list(&answer, "reusable").is_empty(),
        "a changed input reuses no step"
    );
    assert_eq!(state(&answer, FIRST), "absent");

    // Case 6: the original binding, asked again afterwards.
    let original = ok(&root, "read", None);
    assert_eq!(
        state(&original, FIRST),
        "completed",
        "the prior row is preserved and readable"
    );
    assert_eq!(original["discarded"], json!(false));
    assert_eq!(list(&original, "reusable"), vec![FIRST.to_string()]);
}

// ── case 7 ───────────────────────────────────────────────────────────────

/// Adjudicated undeterminable: never completed, never reopened, never reused.
#[test]
fn an_unresolved_step_is_never_completed_reopened_or_reusable() {
    let root = root("unresolved");
    ok(&root, "begin", None);
    ok(&root, "claim", Some(FOURTH));
    let answer = ok(&root, "unresolved", Some(FOURTH));
    assert_eq!(state(&answer, FOURTH), "unresolved");
    assert!(!list(&answer, "reusable").contains(&FOURTH.to_string()));
    assert!(list(&answer, "confirmed").is_empty());

    assert_eq!(
        call(&root, "confirm", Some(FOURTH)),
        Err("convert_progress/already_confirmed"),
        "this op is no trusted reconciliation: it never completes an \
         adjudicated step"
    );
    assert_eq!(
        call(&root, "claim", Some(FOURTH)),
        Err("convert_progress/already_confirmed"),
        "and never reopens one"
    );
    assert_eq!(state(&ok(&root, "read", None), FOURTH), "unresolved");
}

// ── case 8 ───────────────────────────────────────────────────────────────

/// No step value ever means the candidate is exposed — not even the last one.
#[test]
fn every_read_answers_that_no_candidate_is_exposed() {
    let root = root("exposure");
    assert_eq!(ok(&root, "read", None)["candidate_exposed"], json!(false));
    ok(&root, "begin", None);
    let last = aigentry_runtime::convert_progress::STEPS[5].code();
    ok(&root, "claim", Some(last));
    let answer = ok(&root, "confirm", Some(last));
    assert_eq!(state(&answer, last), "completed");
    assert_eq!(
        answer["candidate_exposed"],
        json!(false),
        "a completed last step is not an exposed candidate: the switch device \
         is not built"
    );
}

// ── cases 9, 10 and 11 ───────────────────────────────────────────────────

/// An absent root is a refusal, and nothing of it is created.
#[test]
fn an_absent_journal_root_is_refused_and_no_directory_is_made() {
    let parent = root("absent-parent");
    let missing = parent.join("not-here").join("deeper");
    assert_eq!(
        call(&missing, "read", None),
        Err("convert_progress/journal_unavailable")
    );
    assert!(!parent.join("not-here").exists(), "no root, no parent");
    assert_eq!(fs::read_dir(&parent).expect("read_dir").count(), 0);
}

#[test]
fn a_relative_journal_root_is_refused_on_its_own_terms() {
    assert_eq!(
        call(Path::new("relative/journal"), "read", None),
        Err("convert_progress/root_not_absolute")
    );
}

#[test]
fn an_unknown_step_and_a_confirm_without_a_claim_are_named_refusals() {
    let root = root("refusals");
    ok(&root, "begin", None);
    assert_eq!(
        call(&root, "claim", Some("delete-the-old-store")),
        Err("convert_progress/unknown_step"),
        "a step from no plan of this one's"
    );
    assert_eq!(
        call(&root, "confirm", Some(FIRST)),
        Err("convert_progress/step_not_begun"),
        "nothing claimed it"
    );
}

#[test]
fn a_payload_that_is_not_an_object_is_refused_before_any_disk_access() {
    assert_eq!(
        aigentry_runtime::route(OP, &json!("a string is not a request")),
        Err("convert_progress/payload_must_be_object")
    );
}
