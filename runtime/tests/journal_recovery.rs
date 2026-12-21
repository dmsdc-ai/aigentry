//! C09/G05-06 acceptance: the at-most-once gate in front of an external action.
//!
//! The journal is asked one question — *has this attempt's external action
//! already been started, and did it finish?* — and it has to answer it across a
//! crash, across a restart, and with two actors asking at once. Everything here
//! is a real directory and real processes; nothing probes a host, contacts a
//! provider, reads a setting or performs any action. All identifiers are dummy.
//!
//! Private scratch only: every path is created by this file under the build's
//! own target directory, and nothing pre-existing is written, chmod'd or
//! removed anywhere.

#![cfg(unix)]

use std::fs;
use std::os::unix::fs::{symlink, DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;

use aigentry_runtime::attempt_store::{
    Binding, Dispatch, Identity, Journal, JournalError, Receipt, Stage,
};

const TASK: &str = "1384";
const ATTEMPT: &str = "attempt-a";

/// Env var naming the role a re-executed test binary must play.
const ROLE: &str = "AIGENTRY_JOURNAL_CHILD_ROLE";
/// Env var naming the journal root a child must act on.
const ROLE_ROOT: &str = "AIGENTRY_JOURNAL_CHILD_ROOT";

/// This test binary's own private scratch, created once, named for the pid so
/// two binaries at once cannot collide. Never a shared temp dir, never a home.
fn scratch_root() -> PathBuf {
    static ROOT: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    ROOT.get_or_init(|| {
        let base = std::env::current_exe()
            .expect("test binary path")
            .ancestors()
            .nth(3)
            .expect("a build target directory above the test binary")
            .join("journal-fixtures");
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

/// How many entries a directory holds right now.
fn entries(dir: &Path) -> usize {
    fs::read_dir(dir).expect("read_dir").count()
}

// ── the normal path ──────────────────────────────────────────────────────

#[test]
fn an_unknown_attempt_is_absent_and_opening_creates_nothing() {
    let root = root("normal");
    let journal = Journal::open(&root).expect("an existing private directory opens");
    assert_eq!(
        journal.status(TASK, ATTEMPT, "provider").expect("status"),
        Stage::Absent
    );
    assert_eq!(entries(&root), 0, "asking a question must write nothing");
}

#[test]
fn reserve_then_complete_walks_absent_pending_completed() {
    let root = root("lifecycle");
    let journal = Journal::open(&root).expect("open");

    assert_eq!(
        journal.status(TASK, ATTEMPT, "provider").unwrap(),
        Stage::Absent
    );
    journal.reserve(TASK, ATTEMPT, "provider").expect("reserve");
    assert_eq!(
        journal.status(TASK, ATTEMPT, "provider").unwrap(),
        Stage::Pending,
        "reserved and not yet confirmed is Pending, never Absent"
    );
    journal
        .complete(TASK, ATTEMPT, "provider")
        .expect("complete");
    assert_eq!(
        journal.status(TASK, ATTEMPT, "provider").unwrap(),
        Stage::Completed
    );
}

#[test]
fn the_key_is_task_attempt_and_kind_and_nothing_else() {
    let root = root("key");
    let journal = Journal::open(&root).expect("open");
    journal.reserve(TASK, ATTEMPT, "provider").expect("reserve");

    // The two kinds are different gates for the same attempt.
    assert_eq!(
        journal.status(TASK, ATTEMPT, "create").unwrap(),
        Stage::Absent
    );
    journal
        .reserve(TASK, ATTEMPT, "create")
        .expect("the other kind is free");
    // A different attempt of the same task is a different gate.
    assert_eq!(
        journal.status(TASK, "attempt-b", "provider").unwrap(),
        Stage::Absent
    );
    // And a different task likewise.
    assert_eq!(
        journal.status("9999", ATTEMPT, "provider").unwrap(),
        Stage::Absent
    );
}

#[test]
fn a_replayed_reserve_does_no_extra_work() {
    let root = root("replay");
    let journal = Journal::open(&root).expect("open");
    journal
        .reserve(TASK, ATTEMPT, "provider")
        .expect("first reserve");
    let after_first = entries(&root);

    let replayed = journal.reserve(TASK, ATTEMPT, "provider");

    assert!(
        replayed.is_err(),
        "a second reserve of one gate must not report a fresh start: {replayed:?}"
    );
    assert_eq!(entries(&root), after_first, "a replay wrote something new");
    assert_eq!(
        journal.status(TASK, ATTEMPT, "provider").unwrap(),
        Stage::Pending,
        "a refused replay must not disturb the recorded stage"
    );
}

#[test]
fn completing_what_was_never_reserved_is_refused() {
    let root = root("complete-unreserved");
    let journal = Journal::open(&root).expect("open");
    let refused = journal.complete(TASK, ATTEMPT, "provider");
    assert!(
        refused.is_err(),
        "a completion with no reservation claims a success nothing started: {refused:?}"
    );
    assert_eq!(
        journal.status(TASK, ATTEMPT, "provider").unwrap(),
        Stage::Absent
    );
}

#[test]
fn a_completed_gate_is_never_reopened_or_recompleted() {
    let root = root("closed");
    let journal = Journal::open(&root).expect("open");
    journal.reserve(TASK, ATTEMPT, "provider").unwrap();
    journal.complete(TASK, ATTEMPT, "provider").unwrap();

    assert!(
        journal.reserve(TASK, ATTEMPT, "provider").is_err(),
        "a finished attempt must not be startable again"
    );
    assert!(
        journal.complete(TASK, ATTEMPT, "provider").is_err(),
        "one confirmed success is not two"
    );
    assert_eq!(
        journal.status(TASK, ATTEMPT, "provider").unwrap(),
        Stage::Completed
    );
}

// ── the root ─────────────────────────────────────────────────────────────

#[test]
fn a_root_is_never_created_and_a_bad_one_is_refused() {
    let base = root("roots");
    let missing = base.join("not-there");
    assert!(
        Journal::open(&missing).is_err(),
        "a missing root is refused"
    );
    assert!(!missing.exists(), "open must never create its root");

    let file = base.join("a-file");
    fs::write(&file, b"x").expect("file");
    assert!(Journal::open(&file).is_err(), "a file is not a root");

    let target = base.join("target");
    fs::DirBuilder::new().mode(0o700).create(&target).unwrap();
    let link = base.join("link");
    symlink(&target, &link).expect("symlink");
    assert!(
        Journal::open(&link).is_err(),
        "a symlinked root is refused rather than resolved"
    );

    let relative = Path::new("relative-root");
    assert!(
        Journal::open(relative).is_err(),
        "a relative root is refused"
    );

    // A world-reachable directory is not private enough to hold this record.
    let loose = base.join("loose");
    fs::DirBuilder::new().mode(0o755).create(&loose).unwrap();
    assert!(
        Journal::open(&loose).is_err(),
        "a world-readable root is refused"
    );
    assert_eq!(
        fs::symlink_metadata(&loose).unwrap().permissions().mode() & 0o777,
        0o755,
        "refusing a root must not chmod it"
    );
}

// ── hostile and malformed input ──────────────────────────────────────────

#[test]
fn no_identifier_can_reach_outside_the_root() {
    let base = root("escape");
    let journal = Journal::open(&base).expect("open");
    let outside = base.parent().expect("a parent").join("ESCAPED");

    for bad in [
        "..",
        "../ESCAPED",
        "../../ESCAPED",
        "/absolute",
        "a/b",
        "a\\b",
        ".",
        "",
        "a\0b",
        "a\nb",
        " leading",
        "trailing ",
        ".hidden",
    ] {
        for (task, attempt) in [(bad, ATTEMPT), (TASK, bad)] {
            let refused = journal.reserve(task, attempt, "provider");
            assert!(
                refused.is_err(),
                "{bad:?} was accepted as an identifier: {refused:?}"
            );
            assert!(
                journal.status(task, attempt, "provider").is_err(),
                "{bad:?} must be refused by status too, not answered"
            );
        }
    }
    assert!(!outside.exists(), "something was written outside the root");
    assert_eq!(entries(&base), 0, "a refused identifier wrote a record");
}

#[test]
fn only_the_two_declared_kinds_are_accepted() {
    let base = root("kinds");
    let journal = Journal::open(&base).expect("open");
    for bad in [
        "",
        "Provider",
        "provider ",
        "session",
        "../provider",
        "create\0",
    ] {
        assert!(
            journal.reserve(TASK, ATTEMPT, bad).is_err(),
            "{bad:?} was accepted as a kind"
        );
    }
    journal
        .reserve(TASK, ATTEMPT, "provider")
        .expect("provider");
    journal.reserve(TASK, ATTEMPT, "create").expect("create");
}

#[test]
fn an_overlong_identifier_is_refused_before_anything_is_written() {
    let base = root("bounds");
    let journal = Journal::open(&base).expect("open");
    let long = "a".repeat(4096);
    assert!(journal.reserve(&long, ATTEMPT, "provider").is_err());
    assert!(journal.reserve(TASK, &long, "provider").is_err());
    assert_eq!(entries(&base), 0, "an overlong identifier wrote a record");
}

// ── damaged and pre-existing on-disk state ───────────────────────────────

#[test]
fn damaged_state_is_an_error_and_never_reads_as_absent() {
    let base = root("damaged");
    let journal = Journal::open(&base).expect("open");
    journal.reserve(TASK, ATTEMPT, "provider").expect("reserve");

    // Whatever the record is, truncating it to nothing must not look like a
    // clean slate: an unreadable record is an error, and an error is not a
    // licence to start the action again.
    let record = fs::read_dir(&base)
        .expect("read_dir")
        .next()
        .expect("one record")
        .expect("entry")
        .path();
    fs::write(&record, b"").expect("truncate the record");
    let answer = journal.status(TASK, ATTEMPT, "provider");
    assert!(
        !matches!(answer, Ok(Stage::Absent)),
        "a truncated record read as Absent: {answer:?}"
    );

    // A short/torn tail is likewise not a clean slate.
    fs::write(&record, b"\x01\x02\x03").expect("tear the record");
    let answer = journal.status(TASK, ATTEMPT, "provider");
    assert!(
        !matches!(answer, Ok(Stage::Absent)),
        "a torn record read as Absent: {answer:?}"
    );
    // And it is certainly not a fresh start.
    assert!(journal.reserve(TASK, ATTEMPT, "provider").is_err());
}

#[test]
fn a_record_replaced_by_a_directory_or_a_link_is_refused() {
    let base = root("wrong-type");
    let journal = Journal::open(&base).expect("open");
    journal.reserve(TASK, ATTEMPT, "provider").expect("reserve");
    let record = fs::read_dir(&base)
        .expect("read_dir")
        .next()
        .expect("one record")
        .expect("entry")
        .path();

    fs::remove_file(&record).expect("remove my own fixture record");
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&record)
        .expect("dir");
    let answer = journal.status(TASK, ATTEMPT, "provider");
    assert!(
        !matches!(answer, Ok(Stage::Absent)),
        "a directory where a record belongs read as Absent: {answer:?}"
    );
    assert!(
        journal.reserve(TASK, ATTEMPT, "provider").is_err(),
        "a record of the wrong type must not be overwritten"
    );
    assert!(record.is_dir(), "the suite must not have removed it");
}

#[test]
fn two_actors_racing_the_same_gate_produce_exactly_one_starter() {
    let base = root("race");
    let winners = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
    let mut threads = Vec::new();
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));
    for _ in 0..8 {
        let (base, winners, barrier) = (base.clone(), winners.clone(), barrier.clone());
        threads.push(std::thread::spawn(move || {
            let journal = Journal::open(&base).expect("open");
            barrier.wait();
            if journal.reserve(TASK, ATTEMPT, "provider").is_ok() {
                winners.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
        }));
    }
    for t in threads {
        t.join().expect("actor");
    }
    assert_eq!(
        winners.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "exactly one actor may start the external action"
    );
}

// ── restart, in a real second process ────────────────────────────────────

/// Re-execute this very test binary as a child playing `role` against `root`,
/// and return the single line it printed. The parent blocks on the child's
/// output and exit: no sleep and no timeout guess anywhere.
fn child(role: &str, root: &Path) -> String {
    let exe = std::env::current_exe().expect("test binary path");
    // libtest names a case by its path from the crate root, so the crate
    // segment of `module_path!()` is dropped. Derived, never hardcoded.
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
        .output()
        .expect("re-execute this test binary");
    assert!(
        output.status.success(),
        "child {role} failed: {:?}",
        String::from_utf8_lossy(&output.stderr)
    );
    // Under `--nocapture` libtest writes its own progress on the same line, so
    // the marker is looked for anywhere in the output rather than at a line
    // start, and the verdict is whatever follows it up to the end of its line.
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let at = stdout
        .find("CHILD ")
        .unwrap_or_else(|| panic!("child {role} printed no verdict: {stdout:?}"));
    stdout[at + "CHILD ".len()..]
        .lines()
        .next()
        .expect("a verdict line")
        .trim()
        .to_string()
}

/// The child half of the restart cases. Without `ROLE` there is nothing to
/// play, so this is a pass rather than a skip.
#[test]
fn child_entry() {
    let Ok(role) = std::env::var(ROLE) else {
        return;
    };
    let root = PathBuf::from(std::env::var(ROLE_ROOT).expect("child needs a root"));
    let journal = Journal::open(&root).expect("the child opens the same root");
    let verdict = match role.as_str() {
        // A process that was not the reserver sees the reservation.
        "status" => format!("{:?}", journal.status(TASK, ATTEMPT, "provider")),
        // And it must not be able to start the action a second time.
        "reserve" => format!("{:?}", journal.reserve(TASK, ATTEMPT, "provider").is_err()),
        other => panic!("unknown role {other}"),
    };
    println!("CHILD {verdict}");
}

#[test]
fn a_reservation_survives_into_a_second_process() {
    let base = root("restart");
    {
        let journal = Journal::open(&base).expect("open");
        journal.reserve(TASK, ATTEMPT, "provider").expect("reserve");
        // The reserving process ends here without completing: exactly the
        // crash-after-start case the gate exists for.
    }

    assert_eq!(
        child("status", &base),
        "Ok(Pending)",
        "a restarted process must see the attempt as already started"
    );
    assert_eq!(
        child("reserve", &base),
        "true",
        "a restarted process must not be able to start the action again"
    );
    assert_eq!(
        Journal::open(&base)
            .unwrap()
            .status(TASK, ATTEMPT, "provider")
            .unwrap(),
        Stage::Pending,
        "and the stage is unchanged by having been asked"
    );
}

#[test]
fn a_completion_survives_into_a_second_process() {
    let base = root("restart-done");
    {
        let journal = Journal::open(&base).expect("open");
        journal.reserve(TASK, ATTEMPT, "provider").expect("reserve");
        journal
            .complete(TASK, ATTEMPT, "provider")
            .expect("complete");
    }
    assert_eq!(
        child("status", &base),
        "Ok(Completed)",
        "a confirmed success must be visible to a later process"
    );
    assert_eq!(
        child("reserve", &base),
        "true",
        "and must not be restartable"
    );
}

// ── JournalRisks.md 1-6 ──────────────────────────────────────────────────

/// Both record paths for one key, as the journal names them. Used only to
/// stage damage a crash or a same-uid actor could leave behind.
fn record_paths(root: &Path, kind: &str) -> (PathBuf, PathBuf) {
    let stem = format!("{TASK}%{ATTEMPT}%{kind}");
    (
        root.join(format!("{stem}.reserved")),
        root.join(format!("{stem}.completed")),
    )
}

/// Risk 1: a completion with no reservation is an impossible pair, and must
/// not be dressed up as a clean success.
#[test]
fn a_completion_without_a_reservation_is_corrupt_not_completed() {
    let base = root("pair");
    let journal = Journal::open(&base).expect("open");
    journal.reserve(TASK, ATTEMPT, "provider").expect("reserve");
    journal
        .complete(TASK, ATTEMPT, "provider")
        .expect("complete");

    // Exactly what an `unlink` of the reservation leaves behind.
    let (reserved, _) = record_paths(&base, "provider");
    fs::remove_file(&reserved).expect("remove my own fixture record");

    let answer = journal.status(TASK, ATTEMPT, "provider");
    assert!(
        !matches!(answer, Ok(Stage::Completed)),
        "an impossible pair reported a clean completion: {answer:?}"
    );
    assert!(
        answer.is_err(),
        "an impossible pair must be an error, not a stage: {answer:?}"
    );
    // And it is certainly not a licence to start the action again.
    assert!(journal.reserve(TASK, ATTEMPT, "provider").is_err());
}

/// Risk 2: the completed-check must hold across the create, so a gate
/// confirmed by another actor mid-call cannot be handed a fresh start.
#[test]
fn a_completion_landing_mid_reserve_still_refuses_the_start() {
    let base = root("mid-reserve");
    let journal = Journal::open(&base).expect("open");
    let (reserved, completed) = record_paths(&base, "provider");

    // The reachable interleaving: `.completed` exists from an earlier,
    // confirmed run whose `.reserved` was removed. `create_new` on a fresh
    // `.reserved` would otherwise succeed and report a clean start.
    fs::write(&completed, b"aigentry-journal-v1 completed\n").expect("stage a completion");
    assert!(!reserved.exists());

    let refused = journal.reserve(TASK, ATTEMPT, "provider");
    assert!(
        refused.is_err(),
        "a confirmed gate handed out a fresh start: {refused:?}"
    );
}

/// Risk 3: the root's identity is re-checked on every operation, not only at
/// `open`, so a directory swapped underneath cannot receive records.
#[test]
fn a_root_swapped_after_open_is_refused_on_the_next_operation() {
    let base = root("swap");
    let live = base.join("live");
    fs::DirBuilder::new().mode(0o700).create(&live).unwrap();
    let live = fs::canonicalize(&live).unwrap();
    let journal = Journal::open(&live).expect("open");
    journal
        .reserve(TASK, ATTEMPT, "provider")
        .expect("works while it is itself");

    // A different directory now stands at the same name.
    let moved = base.join("moved-aside");
    fs::rename(&live, &moved).expect("move my own fixture directory away");
    fs::DirBuilder::new().mode(0o700).create(&live).unwrap();

    let after = journal.status(TASK, ATTEMPT, "create");
    assert!(
        after.is_err(),
        "a replaced root was treated as the one that was opened: {after:?}"
    );
    assert!(
        journal.reserve(TASK, "attempt-b", "provider").is_err(),
        "a replaced root must not receive a new record"
    );
    assert_eq!(
        fs::read_dir(&live).unwrap().count(),
        0,
        "a record landed in the directory that replaced the root"
    );
}

/// Risk 3, second half: the root's privacy is re-checked too, so a root
/// opened private and then opened up is refused.
#[test]
fn a_root_opened_up_after_open_is_refused() {
    let base = root("loosened");
    let live = base.join("live");
    fs::DirBuilder::new().mode(0o700).create(&live).unwrap();
    let live = fs::canonicalize(&live).unwrap();
    let journal = Journal::open(&live).expect("open");

    fs::set_permissions(&live, fs::Permissions::from_mode(0o755)).expect("my own fixture");
    let answer = journal.reserve(TASK, ATTEMPT, "provider");
    assert!(
        answer.is_err(),
        "a root that became world-reachable still accepted a record: {answer:?}"
    );
}

/// Risk 5: the journal must not be pointed at storage a store or lease owns.
#[test]
fn a_store_directory_is_not_a_journal_root() {
    let base = root("store-root");
    fs::write(base.join(".lease-v1"), b"lease-v1\n").expect("stage a store marker");
    let refused = Journal::open(&base);
    assert!(
        refused.is_err(),
        "a lease-governed store was accepted as a journal root: {refused:?}"
    );
    assert!(
        base.join(".lease-v1").exists(),
        "refusing a root must not remove anything in it"
    );
}

/// Risk 6: a stranded `Pending` gets a *reportable* state, so G06 can see the
/// difference between "started, outcome still open" and "started, outcome
/// adjudicated as undeterminable". Neither one ever reopens the gate.
#[test]
fn an_unresolved_reservation_is_distinguishable_and_still_never_reissued() {
    let base = root("unresolved");
    let journal = Journal::open(&base).expect("open");
    journal.reserve(TASK, ATTEMPT, "provider").expect("reserve");
    assert_eq!(
        journal.status(TASK, ATTEMPT, "provider").unwrap(),
        Stage::Pending,
        "before any adjudication it is simply Pending"
    );

    journal
        .record_unresolved(TASK, ATTEMPT, "provider")
        .expect("a reconciler records that the outcome could not be determined");

    assert_eq!(
        journal.status(TASK, ATTEMPT, "provider").unwrap(),
        Stage::Unresolved,
        "an adjudicated-undeterminable gate is reportable as such"
    );
    assert!(
        journal.reserve(TASK, ATTEMPT, "provider").is_err(),
        "recording unresolved must never reopen the gate"
    );
    // Recording it is itself at-most-once, and it is not a completion.
    assert!(journal
        .record_unresolved(TASK, ATTEMPT, "provider")
        .is_err());
}

/// And the documented recovery: an independent reconciliation that establishes
/// the action *did* succeed may still confirm it. Nothing is cleared to do so.
#[test]
fn reconciliation_may_confirm_a_pending_or_unresolved_gate_but_never_clear_it() {
    for (name, adjudicate) in [("recover-pending", false), ("recover-unresolved", true)] {
        let base = root(name);
        let journal = Journal::open(&base).expect("open");
        journal.reserve(TASK, ATTEMPT, "provider").expect("reserve");
        if adjudicate {
            journal
                .record_unresolved(TASK, ATTEMPT, "provider")
                .unwrap();
        }
        let before = fs::read_dir(&base).unwrap().count();

        journal
            .complete(TASK, ATTEMPT, "provider")
            .expect("a reconciler that observed success may confirm it");

        assert_eq!(
            journal.status(TASK, ATTEMPT, "provider").unwrap(),
            Stage::Completed
        );
        assert_eq!(
            fs::read_dir(&base).unwrap().count(),
            before + 1,
            "confirming must add one record and remove none"
        );
    }
}

/// The journal never offers a way to clear a record: the only exits from
/// `Pending` are a confirmation or a new attempt under a new key.
#[test]
fn a_new_attempt_is_the_only_way_past_a_stranded_gate() {
    let base = root("stranded");
    let journal = Journal::open(&base).expect("open");
    journal.reserve(TASK, ATTEMPT, "provider").expect("reserve");
    journal
        .record_unresolved(TASK, ATTEMPT, "provider")
        .unwrap();

    // The stranded attempt stays stranded…
    assert!(journal.reserve(TASK, ATTEMPT, "provider").is_err());
    // …and C09 proceeds by creating a *different* attempt, which is free.
    journal
        .reserve(TASK, "attempt-b", "provider")
        .expect("a new attempt is a new gate");
    assert_eq!(
        journal.status(TASK, ATTEMPT, "provider").unwrap(),
        Stage::Unresolved,
        "the stranded record is untouched by the new attempt"
    );
}

// ── Journal1Corrections.md J1/J2 ─────────────────────────────────────────
//
// `reserve` authorises the external action, so it is the one method that may
// never believe a damaged triple is a fresh start. Everything below stages the
// damage by hand — exactly what an incomplete copy or restore of a journal
// directory leaves behind — and asks `reserve` for a start.

const RESERVED: &[u8] = b"aigentry-journal-v1 reserved\n";
const COMPLETED: &[u8] = b"aigentry-journal-v1 completed\n";
const UNRESOLVED: &[u8] = b"aigentry-journal-v1 unresolved\n";

/// All three record paths for one key, as the journal names them.
fn triple_paths(root: &Path, kind: &str) -> (PathBuf, PathBuf, PathBuf) {
    let stem = format!("{TASK}%{ATTEMPT}%{kind}");
    (
        root.join(format!("{stem}.reserved")),
        root.join(format!("{stem}.completed")),
        root.join(format!("{stem}.unresolved")),
    )
}

/// Every name in a directory with its bytes, sorted — evidence that a refusal
/// changed nothing at all.
fn contents(dir: &Path) -> Vec<(String, Vec<u8>)> {
    let mut out: Vec<(String, Vec<u8>)> = fs::read_dir(dir)
        .expect("read_dir")
        .map(|e| {
            let e = e.expect("entry");
            (
                e.file_name().to_string_lossy().into_owned(),
                fs::read(e.path()).unwrap_or_default(),
            )
        })
        .collect();
    out.sort();
    out
}

/// J1, the reported replay: `.unresolved` survived a copy and `.reserved` did
/// not. `status` already calls that damage; `reserve` must agree, and must not
/// create a reservation that would launder the orphan into a clean pair.
#[test]
fn an_orphan_unresolved_is_corrupt_and_never_a_fresh_start() {
    let base = root("orphan-unresolved");
    let journal = Journal::open(&base).expect("open");
    let (reserved, _, unresolved) = triple_paths(&base, "provider");
    fs::write(&unresolved, UNRESOLVED).expect("stage an adjudicated gate");

    let before = contents(&base);
    let answer = journal.reserve(TASK, ATTEMPT, "provider");

    assert!(
        matches!(answer, Err(JournalError::Corrupt(_))),
        "an orphaned adjudication was not reported as damage: {answer:?}"
    );
    assert!(
        !reserved.exists(),
        "reserve wrote a reservation for a gate it had to refuse"
    );
    assert_eq!(
        contents(&base),
        before,
        "a refusal must add, remove and rewrite nothing"
    );
    // And the evidence `status` was built to catch is still catchable.
    assert!(
        matches!(
            journal.status(TASK, ATTEMPT, "provider"),
            Err(JournalError::Corrupt(_))
        ),
        "the orphan was masked: status no longer sees the damage"
    );
}

/// J1: the same guards as `.completed` gets, for every shape of `.unresolved`
/// — including a malformed one, which is damage and is never skipped over.
#[test]
fn reserve_refuses_every_abnormal_triple_without_starting_anything() {
    /// One staged on-disk triple and the exact refusal it must draw.
    struct Case {
        name: &'static str,
        reserved: Option<&'static [u8]>,
        completed: Option<&'static [u8]>,
        unresolved: Option<&'static [u8]>,
        expected: &'static str,
    }
    const fn case(
        name: &'static str,
        reserved: Option<&'static [u8]>,
        completed: Option<&'static [u8]>,
        unresolved: Option<&'static [u8]>,
        expected: &'static str,
    ) -> Case {
        Case {
            name,
            reserved,
            completed,
            unresolved,
            expected,
        }
    }
    const JUNK: &[u8] = b"junk\n";

    let cases = [
        case("u-orphan", None, None, Some(UNRESOLVED), "corrupt"),
        case("c-orphan", None, Some(COMPLETED), None, "corrupt"),
        case(
            "cu-orphan",
            None,
            Some(COMPLETED),
            Some(UNRESOLVED),
            "corrupt",
        ),
        case("u-malformed", None, None, Some(JUNK), "corrupt"),
        case("r-u-malformed", Some(RESERVED), None, Some(JUNK), "corrupt"),
        case(
            "r-u",
            Some(RESERVED),
            None,
            Some(UNRESOLVED),
            "already-unresolved",
        ),
        case(
            "r-c",
            Some(RESERVED),
            Some(COMPLETED),
            None,
            "already-completed",
        ),
        case("r", Some(RESERVED), None, None, "already-started"),
    ];

    for Case {
        name,
        reserved: r,
        completed: c,
        unresolved: u,
        expected,
    } in cases
    {
        let base = root(name);
        let journal = Journal::open(&base).expect("open");
        let (reserved, completed, unresolved) = triple_paths(&base, "provider");
        for (path, body) in [(&reserved, r), (&completed, c), (&unresolved, u)] {
            if let Some(body) = body {
                fs::write(path, body).expect("stage a record");
            }
        }
        let before = contents(&base);

        let answer = journal.reserve(TASK, ATTEMPT, "provider");
        let matched = match expected {
            "corrupt" => matches!(answer, Err(JournalError::Corrupt(_))),
            "already-unresolved" => answer == Err(JournalError::AlreadyUnresolved),
            "already-completed" => answer == Err(JournalError::AlreadyCompleted),
            "already-started" => answer == Err(JournalError::AlreadyStarted),
            other => panic!("unknown expectation {other}"),
        };
        assert!(matched, "{name}: expected {expected}, got {answer:?}");
        assert_eq!(
            contents(&base),
            before,
            "{name}: a refused reserve changed the journal"
        );
        if r.is_none() {
            assert!(
                !reserved.exists(),
                "{name}: a duplicate start was recorded on an abnormal state"
            );
        }
    }
}

/// Must-fix R1: the refusals are named, not merely "an error", so a caller can
/// tell a damaged store from a gate that is simply taken.
#[test]
fn every_refusal_says_exactly_which_one_it_is() {
    let base = root("named-refusals");
    let journal = Journal::open(&base).expect("open");

    assert_eq!(
        journal.complete(TASK, ATTEMPT, "provider"),
        Err(JournalError::NotStarted),
        "confirming something never started"
    );
    assert_eq!(
        journal.record_unresolved(TASK, ATTEMPT, "provider"),
        Err(JournalError::NotStarted),
        "adjudicating something never started"
    );
    journal.reserve(TASK, ATTEMPT, "provider").expect("reserve");
    assert_eq!(
        journal.reserve(TASK, ATTEMPT, "provider"),
        Err(JournalError::AlreadyStarted)
    );
    journal
        .record_unresolved(TASK, ATTEMPT, "provider")
        .expect("adjudicate");
    assert_eq!(
        journal.reserve(TASK, ATTEMPT, "provider"),
        Err(JournalError::AlreadyUnresolved),
        "an adjudicated gate says so by name"
    );
    assert_eq!(
        journal.record_unresolved(TASK, ATTEMPT, "provider"),
        Err(JournalError::AlreadyUnresolved)
    );
    journal
        .complete(TASK, ATTEMPT, "provider")
        .expect("a reconciler that observed success may still confirm it");
    assert_eq!(
        journal.reserve(TASK, ATTEMPT, "provider"),
        Err(JournalError::AlreadyCompleted)
    );
    assert_eq!(
        journal.complete(TASK, ATTEMPT, "provider"),
        Err(JournalError::AlreadyCompleted)
    );
    assert_eq!(
        journal.record_unresolved(TASK, ATTEMPT, "provider"),
        Err(JournalError::AlreadyCompleted)
    );
    assert_eq!(
        journal.status(TASK, ATTEMPT, "provider"),
        Ok(Stage::Completed),
        "confirmation takes precedence over an earlier adjudication"
    );
    // Three records, none of them replaced: the adjudication is still evidence.
    let (reserved, completed, unresolved) = triple_paths(&base, "provider");
    for path in [&reserved, &completed, &unresolved] {
        assert!(path.exists(), "a record was removed: {path:?}");
    }
    assert_eq!(fs::read(&unresolved).unwrap(), UNRESOLVED);
}

/// J1: a malformed `.unresolved` is damage for *every* method that reads the
/// triple, confirmation included — a journal that cannot be read must not be
/// added to.
#[test]
fn a_malformed_adjudication_is_never_skipped_over() {
    let base = root("malformed-adjudication");
    let journal = Journal::open(&base).expect("open");
    journal.reserve(TASK, ATTEMPT, "provider").expect("reserve");
    let (_, completed, unresolved) = triple_paths(&base, "provider");
    fs::write(&unresolved, b"aigentry-journal-v1 unresolve?\n").expect("stage damage");

    for answer in [
        journal.complete(TASK, ATTEMPT, "provider"),
        journal.record_unresolved(TASK, ATTEMPT, "provider"),
        journal.reserve(TASK, ATTEMPT, "provider"),
    ] {
        assert!(
            matches!(answer, Err(JournalError::Corrupt(_))),
            "a damaged adjudication was read past: {answer:?}"
        );
    }
    assert!(
        !completed.exists(),
        "a confirmation landed on top of a journal that could not be read"
    );
    assert!(
        matches!(
            journal.status(TASK, ATTEMPT, "provider"),
            Err(JournalError::Corrupt(_))
        ),
        "status must report the same damage"
    );
}

// ── Store6 — a third journal kind (D03 submissions) ──────────────────────

/// Red: the submit gate does not exist yet, so an attempt that must journal a
/// submission cannot reserve one at all.
#[test]
fn the_submit_kind_is_a_gate_of_its_own() {
    let base = root("submit-kind");
    let journal = Journal::open(&base).expect("open");

    assert_eq!(
        journal.status(TASK, ATTEMPT, "submit"),
        Ok(Stage::Absent),
        "an unstarted submission is simply absent"
    );
    journal
        .reserve(TASK, ATTEMPT, "submit")
        .expect("a submission may take its own gate");
    assert_eq!(
        journal.status(TASK, ATTEMPT, "submit").unwrap(),
        Stage::Pending
    );
    journal
        .complete(TASK, ATTEMPT, "submit")
        .expect("and be confirmed");
    assert_eq!(
        journal.status(TASK, ATTEMPT, "submit").unwrap(),
        Stage::Completed
    );
}

/// The three kinds of one attempt are independent: nothing done to one ever
/// changes the status of another, in any order.
#[test]
fn the_three_kinds_of_one_attempt_are_independent() {
    const KINDS: [&str; 3] = ["provider", "create", "submit"];
    // Every act, applied to every kind, with the other two watched.
    for (name, act) in [("reserve", 0usize), ("complete", 1), ("unresolved", 2)] {
        for (index, acted) in KINDS.iter().enumerate() {
            let base = root(&format!("independent-{name}-{index}"));
            let journal = Journal::open(&base).expect("open");
            if act > 0 {
                journal.reserve(TASK, ATTEMPT, acted).expect("reserve");
            }
            let before: Vec<Stage> = KINDS
                .iter()
                .map(|k| journal.status(TASK, ATTEMPT, k).expect("status"))
                .collect();

            match act {
                0 => journal.reserve(TASK, ATTEMPT, acted).expect("reserve"),
                1 => journal.complete(TASK, ATTEMPT, acted).expect("complete"),
                _ => journal
                    .record_unresolved(TASK, ATTEMPT, acted)
                    .expect("adjudicate"),
            }

            for (other, kind) in KINDS.iter().enumerate() {
                let now = journal.status(TASK, ATTEMPT, kind).expect("status");
                if other == index {
                    assert_ne!(now, before[other], "{name} did nothing to {kind}");
                } else {
                    assert_eq!(
                        now, before[other],
                        "{name} on {acted} changed {kind} from {:?} to {now:?}",
                        before[other]
                    );
                }
            }
        }
    }
}

/// A pending submission survives close and reopen as pending, and a replay
/// never completes it.
#[test]
fn a_pending_submission_survives_a_reopen_and_is_never_completed_by_replay() {
    let base = root("submit-pending");
    {
        let journal = Journal::open(&base).expect("open");
        journal.reserve(TASK, ATTEMPT, "submit").expect("reserve");
    }
    // A second handle on the same root: the disk is the state.
    let reopened = Journal::open(&base).expect("reopen");
    assert_eq!(
        reopened.status(TASK, ATTEMPT, "submit").unwrap(),
        Stage::Pending,
        "a pending submission is still pending after a reopen"
    );
    assert_eq!(
        reopened.reserve(TASK, ATTEMPT, "submit"),
        Err(JournalError::AlreadyStarted),
        "a replay does no extra work and completes nothing"
    );
    assert_eq!(
        reopened.status(TASK, ATTEMPT, "submit").unwrap(),
        Stage::Pending
    );
}

/// A confirmed submission is never reopened, and a fourth kind is still not a
/// kind.
#[test]
fn a_completed_submission_is_final_and_a_fourth_kind_is_refused() {
    let base = root("submit-final");
    let journal = Journal::open(&base).expect("open");
    journal.reserve(TASK, ATTEMPT, "submit").expect("reserve");
    journal.complete(TASK, ATTEMPT, "submit").expect("complete");

    assert_eq!(
        journal.reserve(TASK, ATTEMPT, "submit"),
        Err(JournalError::AlreadyCompleted)
    );
    assert_eq!(
        journal.complete(TASK, ATTEMPT, "submit"),
        Err(JournalError::AlreadyCompleted)
    );
    assert_eq!(
        journal.record_unresolved(TASK, ATTEMPT, "submit"),
        Err(JournalError::AlreadyCompleted)
    );

    // Store33: `deliver` was in this list and is now a kind of its own, so the
    // example is `read` — which SessionOps also names, and which is still not
    // a kind until somebody asks for it.
    for unknown in ["read", "Submit", "submit ", "submit2", ""] {
        assert_eq!(
            journal.reserve(TASK, ATTEMPT, unknown),
            Err(JournalError::InvalidIdentifier("unknown kind")),
            "{unknown:?} is not a gate"
        );
    }
}

/// A journal written before this change — only provider and create records —
/// replays byte for byte to the same state.
#[test]
fn an_older_journal_replays_to_the_same_state() {
    let base = root("older-journal");
    let journal = Journal::open(&base).expect("open");
    journal.reserve(TASK, ATTEMPT, "provider").expect("reserve");
    journal
        .complete(TASK, ATTEMPT, "provider")
        .expect("complete");
    journal.reserve(TASK, ATTEMPT, "create").expect("reserve");
    journal
        .record_unresolved(TASK, ATTEMPT, "create")
        .expect("adjudicate");

    let mut before: Vec<(String, Vec<u8>)> = fs::read_dir(&base)
        .unwrap()
        .map(|e| {
            let e = e.unwrap();
            (
                e.file_name().to_string_lossy().into_owned(),
                fs::read(e.path()).unwrap(),
            )
        })
        .collect();
    before.sort();

    let reopened = Journal::open(&base).expect("reopen");
    assert_eq!(
        reopened.status(TASK, ATTEMPT, "provider").unwrap(),
        Stage::Completed
    );
    assert_eq!(
        reopened.status(TASK, ATTEMPT, "create").unwrap(),
        Stage::Unresolved
    );
    // The kind that did not exist when those records were written is simply
    // absent, and reading it writes nothing.
    assert_eq!(
        reopened.status(TASK, ATTEMPT, "submit").unwrap(),
        Stage::Absent
    );

    let mut after: Vec<(String, Vec<u8>)> = fs::read_dir(&base)
        .unwrap()
        .map(|e| {
            let e = e.unwrap();
            (
                e.file_name().to_string_lossy().into_owned(),
                fs::read(e.path()).unwrap(),
            )
        })
        .collect();
    after.sort();
    assert_eq!(after, before, "replaying an older journal changed it");
}

// ── Store7: the stop kind ────────────────────────────────────────────────

/// A stop is its own act with its own evidence: settling a creation or a
/// submission never settles a stop, and the reverse. Controller decision on
/// task 1384 — `stop` is accepted beside the other three, keyed
/// `(task, attempt, kind)` like them.
#[test]
fn the_stop_kind_is_a_gate_of_its_own() {
    let base = root("stop-kind");
    let journal = Journal::open(&base).expect("open");

    assert_eq!(
        journal.status(TASK, ATTEMPT, "stop"),
        Ok(Stage::Absent),
        "an unstarted stop is simply absent"
    );
    journal
        .reserve(TASK, ATTEMPT, "stop")
        .expect("a stop may take its own gate");
    assert_eq!(
        journal.status(TASK, ATTEMPT, "stop").unwrap(),
        Stage::Pending
    );
    journal
        .complete(TASK, ATTEMPT, "stop")
        .expect("and be confirmed");
    assert_eq!(
        journal.status(TASK, ATTEMPT, "stop").unwrap(),
        Stage::Completed
    );
}

/// All four kinds of one attempt are independent, in every order: whichever
/// act is applied to whichever kind, the other three are exactly as they were.
#[test]
fn the_four_kinds_of_one_attempt_are_independent_in_every_order() {
    const KINDS: [&str; 4] = ["provider", "create", "submit", "stop"];
    for (name, act) in [("reserve", 0usize), ("complete", 1), ("unresolved", 2)] {
        for (index, acted) in KINDS.iter().enumerate() {
            // Each kind is driven in turn while the others are watched, and
            // the starting order is rotated so no single sequence is assumed.
            let base = root(&format!("four-{name}-{index}"));
            let journal = Journal::open(&base).expect("open");
            for earlier in KINDS.iter().take(index) {
                journal
                    .reserve(TASK, ATTEMPT, earlier)
                    .expect("an earlier kind is already underway");
            }
            if act > 0 {
                journal.reserve(TASK, ATTEMPT, acted).expect("reserve");
            }
            let before: Vec<Stage> = KINDS
                .iter()
                .map(|k| journal.status(TASK, ATTEMPT, k).expect("status"))
                .collect();

            match act {
                0 => journal.reserve(TASK, ATTEMPT, acted).expect("reserve"),
                1 => journal.complete(TASK, ATTEMPT, acted).expect("complete"),
                _ => journal
                    .record_unresolved(TASK, ATTEMPT, acted)
                    .expect("unresolved"),
            }

            let after: Vec<Stage> = KINDS
                .iter()
                .map(|k| journal.status(TASK, ATTEMPT, k).expect("status"))
                .collect();
            for (other, kind) in KINDS.iter().enumerate() {
                if other == index {
                    assert_ne!(before[other], after[other], "{name} on {acted} did nothing");
                } else {
                    assert_eq!(
                        before[other], after[other],
                        "{name} on {acted} moved {kind}"
                    );
                }
            }
        }
    }
}

/// A stop that was reserved and never settled is still pending after the
/// journal is closed and reopened, and replaying the reservation neither
/// completes it nor opens a second one.
#[test]
fn a_pending_stop_survives_a_reopen_and_is_never_completed_by_replay() {
    let base = root("stop-reopen");
    {
        let journal = Journal::open(&base).expect("open");
        journal.reserve(TASK, ATTEMPT, "stop").expect("reserve");
    }
    let reopened = Journal::open(&base).expect("reopen");
    assert_eq!(
        reopened.status(TASK, ATTEMPT, "stop").unwrap(),
        Stage::Pending,
        "a reopened journal forgot an open stop"
    );
    assert_eq!(
        reopened.reserve(TASK, ATTEMPT, "stop"),
        Err(JournalError::AlreadyStarted),
        "a replayed stop took the gate a second time"
    );
    assert_eq!(
        reopened.status(TASK, ATTEMPT, "stop").unwrap(),
        Stage::Pending,
        "the replay settled the stop"
    );
}

/// A completed stop is final: it is never reopened, by any act.
#[test]
fn a_completed_stop_is_never_reopened_and_a_fifth_kind_is_refused() {
    let base = root("stop-final");
    let journal = Journal::open(&base).expect("open");
    journal.reserve(TASK, ATTEMPT, "stop").expect("reserve");
    journal.complete(TASK, ATTEMPT, "stop").expect("complete");

    for outcome in [
        journal.reserve(TASK, ATTEMPT, "stop"),
        journal.complete(TASK, ATTEMPT, "stop"),
        journal.record_unresolved(TASK, ATTEMPT, "stop"),
    ] {
        assert_eq!(
            outcome,
            Err(JournalError::AlreadyCompleted),
            "a completed stop was reopened"
        );
    }
    assert_eq!(
        journal.status(TASK, ATTEMPT, "stop").unwrap(),
        Stage::Completed
    );

    // The set is still closed: a kind outside it is not free text either.
    // store11: `detach` was this case's example and is now a kind of its own
    // (amendment 11), so the example is `read`, which stays a non-kind.
    for fifth in ["read", "Stop", "stop ", "stop2", "cancel", ""] {
        assert_eq!(
            journal.status(TASK, ATTEMPT, fifth),
            Err(JournalError::InvalidIdentifier("unknown kind")),
            "{fifth:?} was accepted as a kind"
        );
    }
}

/// A journal written before this change — holding two kinds, or three, and
/// no stop at all — replays to exactly the same state, byte for byte. Widening
/// `kind()` only widens what is *accepted*; no reader keys on the set, so an
/// older journal is neither migrated, rewritten nor truncated by being read.
#[test]
fn an_older_two_or_three_kind_journal_replays_byte_for_byte() {
    for (label, written) in [
        ("two", &["provider", "create"][..]),
        ("three", &["provider", "create", "submit"][..]),
    ] {
        let base = root(&format!("older-{label}"));
        {
            let journal = Journal::open(&base).expect("open");
            for (index, kind) in written.iter().enumerate() {
                journal.reserve(TASK, ATTEMPT, kind).expect("reserve");
                // A mix of settled and still-open gates, so the replay has
                // both to reproduce.
                if index == 0 {
                    journal.complete(TASK, ATTEMPT, kind).expect("complete");
                }
            }
        }
        let before = contents(&base);

        let reopened = Journal::open(&base).expect("reopen");
        let stages: Vec<Stage> = written
            .iter()
            .map(|k| reopened.status(TASK, ATTEMPT, k).expect("status"))
            .collect();
        let mut expected = vec![Stage::Pending; written.len()];
        expected[0] = Stage::Completed;
        assert_eq!(stages, expected, "{label}: the replayed state differs");

        // The kind that did not exist when this journal was written reads as
        // absent — never as an error, and never invented.
        assert_eq!(
            reopened.status(TASK, ATTEMPT, "stop"),
            Ok(Stage::Absent),
            "{label}: a stop appeared in a journal that never had one"
        );
        assert_eq!(
            contents(&base),
            before,
            "{label}: reading an older journal changed its bytes"
        );
    }
}

/// store8 — a stop taken with no current enforceable evidence is its own kind.
///
/// Wave17Review (b) / task 1384 Part B item 6, reported by the entry owner in
/// `in/host14/host14b-store-request.md`: today a stop the rule lets proceed
/// without current evidence lands on the identically shaped `stop` row, so the
/// trade cannot be audited afterwards. The entry owner's measured Red was this
/// journal's own refusal — `InvalidIdentifier("unknown kind")` — because the
/// kind allow-list is closed and is this file's, not theirs.
///
/// A separate kind rather than a field, because the port is
/// `reserve/complete/status(task, attempt, kind)` and carries no payload: the
/// kind string is the only place the distinction can live.
#[test]
fn store8_a_stop_without_current_evidence_is_a_gate_of_its_own() {
    let base = root("stop-unenforced-kind");
    let journal = Journal::open(&base).expect("open");

    assert_eq!(
        journal.status(TASK, ATTEMPT, "stop-unenforced"),
        Ok(Stage::Absent),
        "an unstarted unenforced stop is simply absent"
    );
    journal
        .reserve(TASK, ATTEMPT, "stop-unenforced")
        .expect("an unenforced stop may take its own gate");
    assert_eq!(
        journal.status(TASK, ATTEMPT, "stop-unenforced").unwrap(),
        Stage::Pending
    );
    journal
        .complete(TASK, ATTEMPT, "stop-unenforced")
        .expect("and be confirmed");
    assert_eq!(
        journal.status(TASK, ATTEMPT, "stop-unenforced").unwrap(),
        Stage::Completed
    );
}

/// The two stop kinds are two gates, and neither settles the other — so the
/// entry can read both before it reserves either, which is how "one journaled
/// stop per attempt" survives the second kind. This journal does not enforce
/// that rule (it has no cross-kind rule for any pair); it is checked here that
/// it gives the entry everything the rule needs: two independently readable
/// answers over the same attempt.
#[test]
fn store8_the_two_stop_kinds_are_independent_and_both_readable() {
    for first in ["stop", "stop-unenforced"] {
        let other = if first == "stop" {
            "stop-unenforced"
        } else {
            "stop"
        };
        let base = root(&format!("stop-pair-{first}"));
        let journal = Journal::open(&base).expect("open");

        journal.reserve(TASK, ATTEMPT, first).expect("reserve");
        assert_eq!(
            journal.status(TASK, ATTEMPT, other),
            Ok(Stage::Absent),
            "{first} reserved the {other} gate as well"
        );
        journal.complete(TASK, ATTEMPT, first).expect("complete");
        assert_eq!(
            journal.status(TASK, ATTEMPT, other),
            Ok(Stage::Absent),
            "{first} settled the {other} gate as well"
        );
        assert_eq!(
            journal.status(TASK, ATTEMPT, first).unwrap(),
            Stage::Completed
        );
        // And the entry's gate is expressible: both answers are available in
        // the same breath, before anything is reserved.
        let both = [
            journal.status(TASK, ATTEMPT, "stop").unwrap(),
            journal.status(TASK, ATTEMPT, "stop-unenforced").unwrap(),
        ];
        assert!(
            both.iter().filter(|s| **s == Stage::Absent).count() == 1,
            "exactly one of the two stop gates is still absent: {both:?}"
        );
    }
}

/// A journal written before this change replays to exactly the same state,
/// byte for byte, and the kind that did not exist reads as absent — never as
/// an error, never invented. Widening `kind()` only widens what is accepted.
#[test]
fn store8_a_journal_written_before_the_new_kind_replays_byte_for_byte() {
    let base = root("older-four-kind");
    {
        let journal = Journal::open(&base).expect("open");
        for kind in ["provider", "create", "submit", "stop"] {
            journal.reserve(TASK, ATTEMPT, kind).expect("reserve");
        }
        journal
            .complete(TASK, ATTEMPT, "stop")
            .expect("a stop taken the old way, with evidence");
    }
    let before = contents(&base);

    let reopened = Journal::open(&base).expect("reopen");
    assert_eq!(
        reopened.status(TASK, ATTEMPT, "stop").unwrap(),
        Stage::Completed,
        "the stop that was taken is still the stop that was taken"
    );
    assert_eq!(
        reopened.status(TASK, ATTEMPT, "stop-unenforced"),
        Ok(Stage::Absent),
        "an unenforced stop appeared in a journal that never had one"
    );
    assert_eq!(
        contents(&base),
        before,
        "reading an older journal changed its bytes"
    );
}

// ───────── store10 — one opaque binding digest per reservation ─────────────
//
// Controller decision for Store33: the session seam is split-phase and
// anchored on this journal. Phase 1 runs every refusal check, reserves, and
// names one action; the product performs it; phase 2 hands back the
// observation or none. A row is payload-free and keyed on task, attempt and
// kind, so nothing ties phase 2 to the target and generation phase 1 reserved
// for — a different host, machine, session, generation, action or text could
// settle a reservation taken for another.
//
// A reservation may therefore carry exactly one opaque fixed-size digest. The
// entry computes it (over host, machine, session id, generation, action and
// the text or marker digest); this journal never interprets it, never rewrites
// it and never clears it, and answers only "does this row's binding equal the
// one you are holding".

/// A dummy binding, as the entry would compute one: 32 opaque bytes.
fn binding(tag: u8) -> [u8; 32] {
    let mut out = [0u8; 32];
    out[0] = tag;
    out[31] = tag.wrapping_mul(7);
    out
}

/// The exact bytes this journal writes for a binding, written here by hand so
/// a crash between the binding and the reservation can be staged.
fn plant_binding(base: &Path, gate: &str, value: &[u8; 32]) {
    let hex: String = value.iter().map(|b| format!("{b:02x}")).collect();
    fs::write(
        base.join(format!("{TASK}%{ATTEMPT}%{gate}.binding")),
        format!("aigentry-journal-v1 binding\n{hex}\n"),
    )
    .expect("plant a binding");
}

#[test]
fn store10_a_reservation_answers_only_the_binding_it_was_taken_for() {
    let base = root("store10-match");
    let journal = Journal::open(&base).expect("open");
    journal
        .reserve_bound(TASK, ATTEMPT, "submit", &binding(1))
        .expect("reserve with a binding");

    // A fresh process over the same root, holding the same binding.
    let reopened = Journal::open(&base).expect("reopen");
    assert_eq!(
        reopened.binding(TASK, ATTEMPT, "submit", &binding(1)),
        Ok(Binding::Matches),
        "the row was taken for exactly this binding"
    );
    assert_eq!(
        reopened.binding(TASK, ATTEMPT, "submit", &binding(2)),
        Ok(Binding::Differs),
        "another host, generation, action or text must not settle this row"
    );
    assert_eq!(
        reopened.status(TASK, ATTEMPT, "submit").unwrap(),
        Stage::Pending,
        "and the stage is what it always was"
    );
}

/// The controller's expectation, stated as a case: a row taken without a
/// digest answers `Unbound`, and `Unbound` never matches anything.
#[test]
fn store10_a_row_without_a_digest_is_unbound_and_matches_nothing() {
    let base = root("store10-unbound");
    let journal = Journal::open(&base).expect("open");
    journal.reserve(TASK, ATTEMPT, "submit").expect("reserve");

    let reopened = Journal::open(&base).expect("reopen");
    for tag in [0u8, 1, 2, 255] {
        assert_eq!(
            reopened.binding(TASK, ATTEMPT, "submit", &binding(tag)),
            Ok(Binding::Unbound),
            "an unbound row answered something other than unbound"
        );
    }
    // An absent row is unbound too: nothing was reserved, so nothing is bound.
    assert_eq!(
        reopened.binding(TASK, ATTEMPT, "stop", &binding(1)),
        Ok(Binding::Unbound)
    );
}

/// A binding is written once and never rewritten: a second reservation of the
/// same gate is refused as it always was, and the first binding stands.
#[test]
fn store10_a_binding_is_never_rewritten() {
    let base = root("store10-once");
    let journal = Journal::open(&base).expect("open");
    journal
        .reserve_bound(TASK, ATTEMPT, "submit", &binding(1))
        .expect("reserve");
    assert_eq!(
        journal.reserve_bound(TASK, ATTEMPT, "submit", &binding(2)),
        Err(JournalError::AlreadyStarted),
        "a second reservation is refused, binding or no binding"
    );
    assert_eq!(
        journal.reserve(TASK, ATTEMPT, "submit"),
        Err(JournalError::AlreadyStarted)
    );
    assert_eq!(
        journal.binding(TASK, ATTEMPT, "submit", &binding(1)),
        Ok(Binding::Matches),
        "the binding the row was taken with is still the row's binding"
    );
    // Completing does not touch it either: what it was taken for, it stays
    // taken for.
    journal.complete(TASK, ATTEMPT, "submit").expect("complete");
    assert_eq!(
        journal.binding(TASK, ATTEMPT, "submit", &binding(1)),
        Ok(Binding::Matches)
    );
    assert_eq!(
        journal.binding(TASK, ATTEMPT, "submit", &binding(2)),
        Ok(Binding::Differs)
    );
}

/// A binding record that is not a digest is damage, like every other record
/// this journal cannot believe: it is never read as `Unbound` and never as a
/// match. "Unreadable" and "not bound" are two different answers.
#[test]
fn store10_a_damaged_binding_is_damage_not_unbound() {
    let base = root("store10-damaged");
    let journal = Journal::open(&base).expect("open");
    journal
        .reserve_bound(TASK, ATTEMPT, "submit", &binding(1))
        .expect("reserve");
    let file = base.join(format!("{TASK}%{ATTEMPT}%submit.binding"));
    fs::write(&file, b"aigentry-journal-v1 binding\nnot a digest\n").expect("damage it");

    let reopened = Journal::open(&base).expect("reopen");
    assert_eq!(
        reopened.binding(TASK, ATTEMPT, "submit", &binding(1)),
        Err(JournalError::Corrupt("binding record is not a digest")),
        "a binding that cannot be read must never answer unbound"
    );
    // And the rest of the journal says so too, rather than reading past it.
    assert_eq!(
        reopened.status(TASK, ATTEMPT, "submit"),
        Err(JournalError::Corrupt("binding record is not a digest"))
    );
}

/// A binding with no reservation is damage, exactly like a completion with
/// none: the binding is written before the reservation, so the only way to
/// have one alone is a crash before the reservation — which is *not* damage —
/// while a binding whose reservation has been removed is.
#[test]
fn store10_a_binding_left_by_a_crash_does_not_block_a_fresh_start() {
    let base = root("store10-crash");
    let journal = Journal::open(&base).expect("open");
    // Exactly what a crash between the two creates.
    plant_binding(&base, "submit", &binding(1));
    assert_eq!(
        journal.status(TASK, ATTEMPT, "submit").unwrap(),
        Stage::Absent,
        "nothing was reserved, so nothing was started"
    );
    journal
        .reserve_bound(TASK, ATTEMPT, "submit", &binding(1))
        .expect("the same binding may complete its own reservation");
    assert_eq!(
        journal.binding(TASK, ATTEMPT, "submit", &binding(1)),
        Ok(Binding::Matches)
    );
}

/// A leftover binding belongs to whoever wrote it: a *different* binding may
/// not take over that reservation, because the digest can never be rewritten.
#[test]
fn store10_a_leftover_binding_is_not_taken_over_by_another() {
    let base = root("store10-crash-other");
    let journal = Journal::open(&base).expect("open");
    plant_binding(&base, "submit", &binding(1));
    assert_eq!(
        journal.reserve_bound(TASK, ATTEMPT, "submit", &binding(2)),
        Err(JournalError::BindingAlreadyWritten),
        "a second actor must not reserve under somebody else's binding"
    );
    assert_eq!(
        journal.status(TASK, ATTEMPT, "submit").unwrap(),
        Stage::Absent,
        "and nothing was started by the refusal"
    );
}

// ───────── deliver — each delivery is its own row ──────────────────────────
//
// The controller: a delivery whose answer was lost must refuse a blind
// re-send until the screen is read, and that must be readable by a fresh
// process. One row per attempt is wrong here — several deliveries into one
// session are legitimate — so the key gains a fourth component, a **slot**
// chosen by the entry: `(task, attempt, kind, slot)`.
//
// `kind()` stays a closed exact list (`deliver` is added to it, not a prefix),
// and the slot is validated exactly like a task or an attempt, so the key
// components still cannot collide: `%` separates them and no identifier may
// contain it.

#[test]
fn deliver_is_a_kind_and_each_slot_is_its_own_row() {
    let base = root("deliver-slots");
    let journal = Journal::open(&base).expect("open");

    assert_eq!(
        journal.status_slot(TASK, ATTEMPT, "deliver", "1"),
        Ok(Stage::Absent)
    );
    journal
        .reserve_slot(TASK, ATTEMPT, "deliver", "1", None)
        .expect("the first delivery takes its own row");
    journal
        .reserve_slot(TASK, ATTEMPT, "deliver", "2", None)
        .expect("a second delivery is legitimate and is a second row");

    assert_eq!(
        journal.status_slot(TASK, ATTEMPT, "deliver", "1").unwrap(),
        Stage::Pending
    );
    journal
        .complete_slot(TASK, ATTEMPT, "deliver", "1")
        .expect("the screen was read for the first");
    assert_eq!(
        journal.status_slot(TASK, ATTEMPT, "deliver", "1").unwrap(),
        Stage::Completed
    );
    assert_eq!(
        journal.status_slot(TASK, ATTEMPT, "deliver", "2").unwrap(),
        Stage::Pending,
        "settling one delivery settles no other"
    );
    // And the unslotted row of the same kind is a different row again.
    assert_eq!(journal.status(TASK, ATTEMPT, "deliver"), Ok(Stage::Absent));
}

/// What a fresh process must be able to ask: is any delivery of this attempt
/// still unsettled? That is the blind-re-send refusal, and it survives a
/// restart because it is read from the directory, not from memory.
#[test]
fn deliver_a_fresh_process_sees_the_unsettled_delivery() {
    let base = root("deliver-unsettled");
    {
        let journal = Journal::open(&base).expect("open");
        journal
            .reserve_slot(TASK, ATTEMPT, "deliver", "1", None)
            .expect("reserve");
        journal
            .complete_slot(TASK, ATTEMPT, "deliver", "1")
            .expect("settled");
        journal
            .reserve_slot(TASK, ATTEMPT, "deliver", "2", None)
            .expect("reserve");
        // …and the answer is lost with the process.
    }
    let reopened = Journal::open(&base).expect("reopen");
    assert_eq!(
        reopened.unsettled_slots(TASK, ATTEMPT, "deliver").unwrap(),
        vec!["2".to_string()],
        "the delivery whose answer was lost is the one still open"
    );

    reopened
        .complete_slot(TASK, ATTEMPT, "deliver", "2")
        .expect("the screen was read");
    assert!(reopened
        .unsettled_slots(TASK, ATTEMPT, "deliver")
        .unwrap()
        .is_empty());
}

/// A slot is still a gate: one reservation per slot, and a replay of the same
/// slot is refused rather than opening a second row for the same delivery.
#[test]
fn deliver_a_replayed_slot_is_refused_like_any_other_gate() {
    let base = root("deliver-replay");
    let journal = Journal::open(&base).expect("open");
    journal
        .reserve_slot(TASK, ATTEMPT, "deliver", "1", None)
        .expect("reserve");
    assert_eq!(
        journal.reserve_slot(TASK, ATTEMPT, "deliver", "1", None),
        Err(JournalError::AlreadyStarted)
    );
    journal
        .complete_slot(TASK, ATTEMPT, "deliver", "1")
        .expect("complete");
    assert_eq!(
        journal.complete_slot(TASK, ATTEMPT, "deliver", "1"),
        Err(JournalError::AlreadyCompleted)
    );
    assert_eq!(
        journal.record_unresolved_slot(TASK, ATTEMPT, "deliver", "1"),
        Err(JournalError::AlreadyCompleted)
    );
}

/// A slot carries its binding exactly as an unslotted row does, so phase 2 of
/// one delivery cannot settle the row of another.
#[test]
fn deliver_a_slot_carries_its_own_binding() {
    let base = root("deliver-binding");
    let journal = Journal::open(&base).expect("open");
    journal
        .reserve_slot(TASK, ATTEMPT, "deliver", "1", Some(&binding(1)))
        .expect("reserve");
    journal
        .reserve_slot(TASK, ATTEMPT, "deliver", "2", Some(&binding(2)))
        .expect("reserve");

    let reopened = Journal::open(&base).expect("reopen");
    assert_eq!(
        reopened.binding_slot(TASK, ATTEMPT, "deliver", "1", &binding(1)),
        Ok(Binding::Matches)
    );
    assert_eq!(
        reopened.binding_slot(TASK, ATTEMPT, "deliver", "1", &binding(2)),
        Ok(Binding::Differs),
        "the second delivery's binding must not settle the first"
    );
    assert_eq!(
        reopened.unsettled_slots(TASK, ATTEMPT, "deliver").unwrap(),
        vec!["1".to_string(), "2".to_string()],
        "both are open, in slot order"
    );
}

/// A slot is an identifier like any other: the same refusals, so a crafted
/// slot cannot reach outside its own key.
#[test]
fn deliver_a_slot_is_validated_like_every_other_key_component() {
    let base = root("deliver-slot-keys");
    let journal = Journal::open(&base).expect("open");
    for bad in ["", "..", "a/b", "a%b", ".hidden", &"x".repeat(65)] {
        assert!(
            matches!(
                journal.reserve_slot(TASK, ATTEMPT, "deliver", bad, None),
                Err(JournalError::InvalidIdentifier(_))
            ),
            "slot {bad:?} was accepted"
        );
    }
    assert_eq!(
        journal.unsettled_slots(TASK, ATTEMPT, "deliver").unwrap(),
        Vec::<String>::new(),
        "and none of them created anything"
    );
}

/// Older journals are unchanged: a directory holding only three-component
/// rows reads exactly as it did, and has no slots.
#[test]
fn deliver_an_older_journal_has_no_slots_and_is_unchanged() {
    let base = root("deliver-older");
    {
        let journal = Journal::open(&base).expect("open");
        journal.reserve(TASK, ATTEMPT, "create").expect("reserve");
        journal.complete(TASK, ATTEMPT, "create").expect("complete");
    }
    let before = contents(&base);
    let reopened = Journal::open(&base).expect("reopen");
    assert_eq!(
        reopened.unsettled_slots(TASK, ATTEMPT, "deliver").unwrap(),
        Vec::<String>::new()
    );
    assert_eq!(
        reopened.status(TASK, ATTEMPT, "create").unwrap(),
        Stage::Completed
    );
    assert_eq!(contents(&base), before, "reading changed the bytes");
}

// ───────── store11 (a) — store9's records are withdrawn ────────────────────
//
// Controller decision of Store35, on the reviewer's case: a caller that
// promised and reserved, delivered, and stopped before `mark_dispatched` was
// answered `NotSent` for a delivery that happened. Under split-phase the
// engine performs no IO and nothing calls them, so `.writeahead`,
// `.dispatched` and `dispatch()` are gone.
//
// What must still hold: a journal written by the store8, store9 and store10
// code reads back byte for byte and answers the same stages. The two withdrawn
// records are simply names this journal no longer writes or reads; a directory
// that still holds them is not damaged by them.

/// Exactly what the store9 code left on disk for one gate.
fn plant_store9_records(base: &Path, gate: &str) {
    for (suffix, body) in [
        ("writeahead", "aigentry-journal-v1 write-ahead\n"),
        ("dispatched", "aigentry-journal-v1 dispatched\n"),
    ] {
        fs::write(base.join(format!("{TASK}%{ATTEMPT}%{gate}.{suffix}")), body)
            .expect("plant a store9 record");
    }
}

#[test]
fn store11_a_journal_written_by_store9_reads_back_byte_for_byte() {
    let base = root("store11-withdrawn");
    {
        let journal = Journal::open(&base).expect("open");
        // store8's kind, store9's order, store10's binding — one of each.
        journal
            .reserve(TASK, ATTEMPT, "stop-unenforced")
            .expect("reserve");
        journal
            .complete(TASK, ATTEMPT, "stop-unenforced")
            .expect("complete");
        journal.reserve(TASK, ATTEMPT, "submit").expect("reserve");
        plant_store9_records(&base, "submit");
        journal
            .reserve_bound(TASK, ATTEMPT, "create", &binding(1))
            .expect("reserve");
        journal
            .record_unresolved(TASK, ATTEMPT, "create")
            .expect("unresolved");
    }
    let before = contents(&base);
    assert!(
        before.iter().any(|(name, _)| name.ends_with(".dispatched")),
        "the fixture really does hold a withdrawn record"
    );

    let reopened = Journal::open(&base).expect("reopen");
    assert_eq!(
        reopened.status(TASK, ATTEMPT, "stop-unenforced").unwrap(),
        Stage::Completed
    );
    assert_eq!(
        reopened.status(TASK, ATTEMPT, "submit").unwrap(),
        Stage::Pending,
        "a gate the store9 code marked as departed is exactly as started as it was"
    );
    assert_eq!(
        reopened.status(TASK, ATTEMPT, "create").unwrap(),
        Stage::Unresolved
    );
    assert_eq!(
        reopened.binding(TASK, ATTEMPT, "create", &binding(1)),
        Ok(Binding::Matches),
        "store10's binding still answers"
    );
    assert_eq!(
        contents(&base),
        before,
        "reading a journal that holds withdrawn records changed its bytes"
    );
}

/// store12 replaces the store11 case that read a lone `.dispatched` as a
/// fresh start. **This is a changed answer, declared:** while store9 was
/// withdrawn such a file was ignored; now that the records are live again, a
/// departure mark with no reservation under it is damage, and a promise alone
/// is still a fresh start — which is what store9 always documented, because
/// nothing had been performed when only the promise was written.
#[test]
fn store12_a_promise_alone_is_a_fresh_start_a_departure_mark_alone_is_damage() {
    let base = root("store12-stale-only");
    let journal = Journal::open(&base).expect("open");
    fs::write(
        base.join(format!("{TASK}%{ATTEMPT}%deliver.writeahead")),
        "aigentry-journal-v1 write-ahead\n",
    )
    .expect("plant a promise left by a crash before the reservation");
    assert_eq!(
        journal.status(TASK, ATTEMPT, "deliver").unwrap(),
        Stage::Absent,
        "a promise is not a start"
    );
    assert_eq!(
        journal.dispatch(TASK, ATTEMPT, "deliver"),
        Ok(Dispatch::NotSent),
        "and nothing was performed under it"
    );
    journal
        .reserve_write_ahead(TASK, ATTEMPT, "deliver")
        .expect("and it does not block a later fresh start");
    assert_eq!(
        journal.status(TASK, ATTEMPT, "deliver").unwrap(),
        Stage::Pending
    );

    let other = root("store12-stale-mark");
    let journal = Journal::open(&other).expect("open");
    plant_store9_records(&other, "deliver");
    assert_eq!(
        journal.status(TASK, ATTEMPT, "deliver"),
        Err(JournalError::Corrupt("dispatched without a reservation")),
        "a departure mark with no reservation under it is damage, for every reader"
    );
}

// ───────── store11 (b) — the kinds of amendment 11 ─────────────────────────

#[test]
fn store11_the_session_kinds_are_each_a_gate_of_their_own() {
    for gate in [
        "create",
        "submit",
        "deliver",
        "stop",
        "confirm_stop",
        "detach",
        "release",
    ] {
        let base = root(&format!("store11-kind-{gate}"));
        let journal = Journal::open(&base).expect("open");
        assert_eq!(journal.status(TASK, ATTEMPT, gate), Ok(Stage::Absent));
        journal.reserve(TASK, ATTEMPT, gate).expect("reserve");
        journal.complete(TASK, ATTEMPT, gate).expect("complete");
        assert_eq!(
            journal.status(TASK, ATTEMPT, gate).unwrap(),
            Stage::Completed
        );

        // …and settles none of the others.
        for other in [
            "create",
            "submit",
            "deliver",
            "stop",
            "confirm_stop",
            "detach",
            "release",
        ] {
            if other == gate {
                continue;
            }
            assert_eq!(
                journal.status(TASK, ATTEMPT, other),
                Ok(Stage::Absent),
                "{gate} settled {other} as well"
            );
        }
    }
}

#[test]
fn store11_read_is_still_not_a_kind() {
    let base = root("store11-read");
    let journal = Journal::open(&base).expect("open");
    for unknown in [
        "read",
        "read_screen",
        "Detach",
        "release ",
        "confirm-stop",
        "",
    ] {
        assert_eq!(
            journal.reserve(TASK, ATTEMPT, unknown),
            Err(JournalError::InvalidIdentifier("unknown kind")),
            "{unknown:?} is not a gate"
        );
    }
}

// ───────── store11 (c) — the create receipt ────────────────────────────────
//
// Amendment 10: `owned` gets a durable home. The create receipt — host,
// machine, session id and the generation at creation — is a **value** record,
// written by phase 2 of create, read by any later phase 1 together with the
// adapter's current identity answer, never from the caller's word. No record
// means not owned. This is also where the generation becomes auditable, which
// store10's digest deliberately could not do.
//
// Assumed, pending `host17-store-request.md`: the four fields of amendment 10,
// the creating task and attempt being the key rather than fields, the
// generation a `u64`, and each value one line of printable ASCII.

fn receipt(generation: u64) -> Receipt {
    Receipt {
        host: "dummy-host".to_string(),
        machine: "dummy-machine".to_string(),
        session: "dummy-session".to_string(),
        generation,
    }
}

#[test]
fn store11_a_create_receipt_is_written_once_and_read_by_a_fresh_process() {
    let base = root("store11-receipt");
    {
        let journal = Journal::open(&base).expect("open");
        assert_eq!(
            journal.receipt(TASK, ATTEMPT),
            Ok(None),
            "absent is its own answer: no receipt means not owned"
        );
        journal
            .reserve(TASK, ATTEMPT, "create")
            .expect("phase 1 reserves");
        journal
            .write_receipt(TASK, ATTEMPT, &receipt(7))
            .expect("phase 2 of create writes the receipt");
        journal
            .complete(TASK, ATTEMPT, "create")
            .expect("and settles the row");
    }
    let reopened = Journal::open(&base).expect("reopen");
    assert_eq!(
        reopened.receipt(TASK, ATTEMPT),
        Ok(Some(receipt(7))),
        "a process that was not there must read the generation it was created at"
    );
    // Another attempt of the same task has its own receipt, and no receipt is
    // another attempt's.
    assert_eq!(reopened.receipt(TASK, "attempt-b"), Ok(None));
}

#[test]
fn store11_a_receipt_is_never_rewritten_and_a_difference_is_named() {
    let base = root("store11-receipt-once");
    let journal = Journal::open(&base).expect("open");
    journal
        .write_receipt(TASK, ATTEMPT, &receipt(7))
        .expect("write");
    // The same values again are the same receipt, not a second write.
    journal
        .write_receipt(TASK, ATTEMPT, &receipt(7))
        .expect("an identical receipt is not a rewrite");

    // A different one is an error that names the field and prints no value.
    let err = journal
        .write_receipt(TASK, ATTEMPT, &receipt(8))
        .expect_err("a second receipt with other values must be refused");
    assert_eq!(err, JournalError::ReceiptDiffers("generation"));
    assert!(
        !format!("{err:?}").contains('8') && !format!("{err:?}").contains("dummy"),
        "the error printed a value: {err:?}"
    );
    for (field, other) in [
        (
            "host",
            Receipt {
                host: "other".into(),
                ..receipt(7)
            },
        ),
        (
            "machine",
            Receipt {
                machine: "other".into(),
                ..receipt(7)
            },
        ),
        (
            "session",
            Receipt {
                session: "other".into(),
                ..receipt(7)
            },
        ),
    ] {
        assert_eq!(
            journal.write_receipt(TASK, ATTEMPT, &other),
            Err(JournalError::ReceiptDiffers(field))
        );
    }
    assert_eq!(
        journal.receipt(TASK, ATTEMPT),
        Ok(Some(receipt(7))),
        "the receipt that was written is still the receipt"
    );
}

#[test]
fn store11_a_damaged_receipt_is_damage_never_no_receipt() {
    let base = root("store11-receipt-damaged");
    let journal = Journal::open(&base).expect("open");
    journal
        .write_receipt(TASK, ATTEMPT, &receipt(7))
        .expect("write");
    let file = base.join(format!("{TASK}%{ATTEMPT}.receipt"));
    for damaged in [
        "aigentry-journal-v1 create-receipt\nhost dummy-host\n",
        "aigentry-journal-v1 create-receipt\nhost dummy-host\nmachine dummy-machine\nsession dummy-session\ngeneration not-a-number\n",
        "something else entirely\n",
        "",
    ] {
        fs::write(&file, damaged).expect("damage it");
        let reopened = Journal::open(&base).expect("reopen");
        assert_eq!(
            reopened.receipt(TASK, ATTEMPT),
            Err(JournalError::Corrupt("create receipt is unreadable")),
            "a damaged receipt was read as {damaged:?}"
        );
        // And a write over damage is refused rather than papering over it.
        assert_eq!(
            reopened.write_receipt(TASK, ATTEMPT, &receipt(7)),
            Err(JournalError::Corrupt("create receipt is unreadable"))
        );
    }
}

#[test]
fn store11_a_receipt_value_cannot_garble_the_record_or_name_a_path() {
    let base = root("store11-receipt-values");
    let journal = Journal::open(&base).expect("open");
    for bad in [
        Receipt {
            host: "two\nlines".into(),
            ..receipt(1)
        },
        Receipt {
            machine: "".into(),
            ..receipt(1)
        },
        Receipt {
            session: "x".repeat(257),
            ..receipt(1)
        },
        Receipt {
            host: "tab\there".into(),
            ..receipt(1)
        },
    ] {
        assert!(
            matches!(
                journal.write_receipt(TASK, ATTEMPT, &bad),
                Err(JournalError::InvalidIdentifier(_))
            ),
            "a value that can garble the record was accepted"
        );
    }
    assert_eq!(
        journal.receipt(TASK, ATTEMPT),
        Ok(None),
        "and none of them wrote"
    );

    // The key is validated exactly as every other key component is.
    assert!(matches!(
        journal.write_receipt("..", ATTEMPT, &receipt(1)),
        Err(JournalError::InvalidIdentifier(_))
    ));
    assert!(matches!(
        journal.receipt(TASK, "a/b"),
        Err(JournalError::InvalidIdentifier(_))
    ));
}

#[test]
fn store11_the_receipt_is_owner_only_and_beside_the_journals_own_records() {
    let base = root("store11-receipt-mode");
    let journal = Journal::open(&base).expect("open");
    journal.reserve(TASK, ATTEMPT, "create").expect("reserve");
    journal
        .write_receipt(TASK, ATTEMPT, &receipt(7))
        .expect("write");

    let file = base.join(format!("{TASK}%{ATTEMPT}.receipt"));
    let mode = fs::symlink_metadata(&file)
        .expect("stat")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(
        mode, 0o600,
        "the receipt must be owner-only, like every record"
    );

    // It lives in the journal's own root, under a name no gate can take: a
    // gate stem always carries a kind, so `task%attempt.receipt` cannot
    // collide with `task%attempt%kind.*`.
    assert!(file.starts_with(&base));
    assert!(
        journal
            .unsettled_slots(TASK, ATTEMPT, "deliver")
            .unwrap()
            .is_empty(),
        "and it is not read as a delivery slot"
    );
}

// ── store12: store9's three records, back and fixed ──────────────────────
//
// The controller's corrected decision (in/SessionOps-decision-2.md, the
// CORRECTED line) restores `reserve_write_ahead` / `mark_dispatched` /
// `dispatch` and fixes the defect the reviewer found. Store35 had already
// removed them; these cases are written against the fixed shape.

#[test]
fn store12_a_a_departure_mark_without_the_promise_is_refused() {
    // Fix (a). A row taken through plain `reserve` makes no promise, so there
    // is nothing for a departure mark to mean on it.
    let root = root("store12-mark-needs-promise");
    let journal = Journal::open(&root).expect("open");
    journal.reserve("t1", "a1", "submit").expect("reserved");
    assert_eq!(
        journal.mark_dispatched("t1", "a1", "submit"),
        Err(JournalError::PromiseMissing),
        "a departure mark was written on a row that promised nothing"
    );
    assert!(
        !root.join("t1%a1%submit.dispatched").exists(),
        "and it must not be on the disk either"
    );
}

#[test]
fn store12_a_a_departure_mark_found_without_the_promise_is_damage() {
    // Fix (a), second half. This code refuses to write such a row, so one on
    // the disk did not come from here — an incomplete copy, a partial sync or
    // tampering. It is damage for every reader, never an answer.
    let root = root("store12-mark-on-disk-is-damage");
    let journal = Journal::open(&root).expect("open");
    journal.reserve("t1", "a1", "submit").expect("reserved");
    fs::write(
        root.join("t1%a1%submit.dispatched"),
        b"aigentry-journal-v1 dispatched\n",
    )
    .expect("forge a departure mark");

    assert_eq!(
        journal.dispatch("t1", "a1", "submit"),
        Err(JournalError::Corrupt(
            "dispatched without a write-ahead promise"
        )),
        "a forged departure mark was read as Sent"
    );
    assert_eq!(
        journal.mark_dispatched("t1", "a1", "submit"),
        Err(JournalError::Corrupt(
            "dispatched without a write-ahead promise"
        ))
    );
    // And it is damage for the stage reader too: one reader never reads past
    // what another reader refuses.
    assert_eq!(
        journal.status("t1", "a1", "submit"),
        Err(JournalError::Corrupt(
            "dispatched without a write-ahead promise"
        ))
    );
}

#[test]
fn store12_b_the_promised_order_answers_not_sent_then_sent() {
    // Fix (b), the guarantee as it holds: mark the departure BEFORE the IO.
    // Stopped anywhere before the mark, a fresh reader answers NotSent and is
    // right; after the mark it answers Sent, which is "possibly performed".
    let root = root("store12-promised-order");
    let journal = Journal::open(&root).expect("open");
    journal
        .reserve_write_ahead("t1", "a1", "submit")
        .expect("promised and reserved");
    assert_eq!(
        journal.dispatch("t1", "a1", "submit"),
        Ok(Dispatch::NotSent)
    );

    journal
        .mark_dispatched("t1", "a1", "submit")
        .expect("departure marked, immediately before the IO");
    // ... the IO happens here ...
    assert_eq!(journal.dispatch("t1", "a1", "submit"), Ok(Dispatch::Sent));

    // A fresh process reads the same, which is the whole point: recovery can
    // tell not-sent from sent with no screen to read.
    let fresh = Journal::open(&root).expect("a second handle, no shared state");
    assert_eq!(fresh.dispatch("t1", "a1", "submit"), Ok(Dispatch::Sent));
    assert_eq!(
        journal.mark_dispatched("t1", "a1", "submit"),
        Err(JournalError::AlreadyDispatched),
        "one departure is not two"
    );
}

#[test]
fn store12_b_marking_after_the_io_is_a_named_misuse_and_not_detectable() {
    // Fix (b), the misuse pinned BY NAME so no reader trusts the short
    // sentence. A caller that performs the IO first and marks afterwards, and
    // is stopped in between, leaves a row that answers NotSent for something
    // that was in fact sent. The records cannot tell the two orders apart;
    // this case exists so that the limit is written down in executable form.
    let root = root("store12-misuse");
    let journal = Journal::open(&root).expect("open");
    journal
        .reserve_write_ahead("t1", "a1", "submit")
        .expect("promised and reserved");

    // The misuse: the action is performed here (the comment is the action —
    // nothing in this test sends anything), and the process is stopped before
    // it reaches `mark_dispatched`.

    assert_eq!(
        journal.dispatch("t1", "a1", "submit"),
        Ok(Dispatch::NotSent),
        "the answer is NotSent ALTHOUGH IT WAS SENT: this is the misuse, and \
         the store cannot detect it. The guarantee holds only for a caller \
         that marks the departure before it performs the IO."
    );
}

#[test]
fn store12_c_a_row_without_the_promise_is_unknown_never_not_sent() {
    // Fix (c). Three ways to take a row without a promise — `reserve`,
    // `reserve_slot`, `reserve_bound` — and all three answer Unknown. Under
    // split-phase the engine has no departure moment, so these are the rows a
    // product adapter's action lives on, and amendment 8 (unresolved) covers
    // them, not NotSent.
    let root = root("store12-unknown");
    let journal = Journal::open(&root).expect("open");
    let digest = [7u8; 32];

    journal.reserve("t1", "a1", "submit").expect("reserve");
    journal
        .reserve_bound("t1", "a1", "stop", &digest)
        .expect("reserve_bound");
    journal
        .reserve_slot("t1", "a1", "deliver", "s1", Some(&digest))
        .expect("reserve_slot with a binding");
    journal
        .reserve_slot("t1", "a1", "deliver", "s2", None)
        .expect("reserve_slot without one");

    assert_eq!(
        journal.dispatch("t1", "a1", "submit"),
        Ok(Dispatch::Unknown)
    );
    assert_eq!(journal.dispatch("t1", "a1", "stop"), Ok(Dispatch::Unknown));
    for slot in ["s1", "s2"] {
        assert_eq!(
            journal.dispatch_slot("t1", "a1", "deliver", slot),
            Ok(Dispatch::Unknown),
            "slot {slot} answered something other than Unknown"
        );
        assert_eq!(
            journal.mark_dispatched_slot("t1", "a1", "deliver", slot),
            Err(JournalError::PromiseMissing),
            "and a departure mark on it is refused"
        );
    }

    // The one NotSent that needs no promise: a row that was never taken.
    assert_eq!(
        journal.dispatch("t1", "a1", "create"),
        Ok(Dispatch::NotSent),
        "an absent row is a statement about the row, not about a caller"
    );
}

#[test]
fn store12_d_a_delivery_slot_has_the_same_three_calls() {
    // Fix (d) and host16 request 1: the entry line's shape, on the slot key.
    let root = root("store12-slot-trio");
    let journal = Journal::open(&root).expect("open");
    let digest = [3u8; 32];

    journal
        .reserve_write_ahead_slot("t1", "a1", "deliver", "s1", Some(&digest))
        .expect("promised, bound and reserved in one call");
    assert_eq!(
        journal.dispatch_slot("t1", "a1", "deliver", "s1"),
        Ok(Dispatch::NotSent)
    );
    assert_eq!(
        journal.binding_slot("t1", "a1", "deliver", "s1", &digest),
        Ok(Binding::Matches),
        "the binding the entry line handed over is the binding it reads back"
    );

    journal
        .mark_dispatched_slot("t1", "a1", "deliver", "s1")
        .expect("departure marked before the transport call");
    assert_eq!(
        journal.dispatch_slot("t1", "a1", "deliver", "s1"),
        Ok(Dispatch::Sent)
    );

    // One delivery settles no other: a second slot is untouched by the first.
    journal
        .reserve_write_ahead_slot("t1", "a1", "deliver", "s2", None)
        .expect("a second delivery");
    assert_eq!(
        journal.dispatch_slot("t1", "a1", "deliver", "s2"),
        Ok(Dispatch::NotSent)
    );
    assert_eq!(
        journal.status_slot("t1", "a1", "deliver", "s1"),
        Ok(Stage::Pending),
        "and a departure is not a completion"
    );
}

#[test]
fn store12_every_generation_of_journal_reads_back_byte_for_byte() {
    // Journals written by store8, store9, store10 and store11 code, laid down
    // here as those versions wrote them, read back unchanged under store12 —
    // and answer the same, with the two documented exceptions below.
    let root = root("store12-generations");
    let journal = Journal::open(&root).expect("open");
    let digest = [9u8; 32];

    // store8: a stop-unenforced gate, reserved then completed.
    journal.reserve("t1", "a1", "stop-unenforced").expect("r");
    journal.complete("t1", "a1", "stop-unenforced").expect("c");
    // store9: a promised submit with a departure mark, written in order.
    journal
        .reserve_write_ahead("t1", "a1", "submit")
        .expect("r");
    journal.mark_dispatched("t1", "a1", "submit").expect("m");
    // store10: a bound reservation and a bound delivery slot.
    journal
        .reserve_bound("t1", "a1", "stop", &digest)
        .expect("r");
    journal
        .reserve_slot("t1", "a1", "deliver", "s1", Some(&digest))
        .expect("r");
    // store11: a create receipt beside them all.
    journal
        .write_receipt(
            "t1",
            "a1",
            &Receipt {
                host: "host-1".into(),
                machine: "machine-1".into(),
                session: "sess-1".into(),
                generation: 7,
            },
        )
        .expect("receipt");

    // Every file's exact bytes, now.
    let mut before: Vec<(String, Vec<u8>)> = fs::read_dir(&root)
        .expect("read_dir")
        .map(|e| {
            let e = e.expect("entry");
            (
                e.file_name().to_string_lossy().into_owned(),
                fs::read(e.path()).expect("bytes"),
            )
        })
        .collect();
    before.sort();

    // A fresh handle, as a fresh process would open it.
    let fresh = Journal::open(&root).expect("re-open");
    assert_eq!(
        fresh.status("t1", "a1", "stop-unenforced"),
        Ok(Stage::Completed)
    );
    assert_eq!(fresh.status("t1", "a1", "submit"), Ok(Stage::Pending));
    assert_eq!(fresh.dispatch("t1", "a1", "submit"), Ok(Dispatch::Sent));
    assert_eq!(fresh.status("t1", "a1", "stop"), Ok(Stage::Pending));
    assert_eq!(
        fresh.binding("t1", "a1", "stop", &digest),
        Ok(Binding::Matches)
    );
    assert_eq!(
        fresh.status_slot("t1", "a1", "deliver", "s1"),
        Ok(Stage::Pending)
    );
    assert_eq!(
        fresh
            .receipt("t1", "a1")
            .expect("readable")
            .map(|r| r.generation),
        Some(7)
    );

    // And nothing was rewritten by reading.
    let mut after: Vec<(String, Vec<u8>)> = fs::read_dir(&root)
        .expect("read_dir")
        .map(|e| {
            let e = e.expect("entry");
            (
                e.file_name().to_string_lossy().into_owned(),
                fs::read(e.path()).expect("bytes"),
            )
        })
        .collect();
    after.sort();
    assert_eq!(before, after, "reading a journal changed its bytes");
}

// ── store13 (a): a name the store cannot read is damage ──────────────────
//
// Wave25Review Group 2 on store10: `unsettled_slots` skipped a filename that
// is not UTF-8 (`let Some(name) = name.to_str() else { continue }`), so a row
// named `t%a%deliver%sl\xffot.reserved` — legal on ext4 and nameable by no
// caller — was never listed and the delivery read settled. The whole answer
// must fail instead: a list that silently omits an unreadable row is read as
// "nothing is open", which is the one thing this answer must never say.

/// Put a file into the root whose name is not valid UTF-8.
///
/// `false` when the filesystem refuses the name. APFS, where this is built,
/// rejects a non-UTF-8 filename with `EPERM`; ext4, where the reviewer's input
/// came from, accepts it. The decision itself is therefore also tested
/// directly, without a filesystem, by the unit cases beside `readable_name`
/// in `src/attempt_store.rs` — those never skip.
fn plant_unreadable_name(base: &Path, bytes: &[u8]) -> bool {
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;
    let name = OsStr::from_bytes(bytes);
    fs::write(base.join(name), b"aigentry-journal-v1 reserved\n").is_ok()
}

#[test]
fn store13_a_an_unreadable_name_fails_the_whole_slot_answer() {
    let base = root("store13-unreadable-name");
    let journal = Journal::open(&base).expect("open");
    journal
        .reserve_slot("t", "a", "deliver", "s1", None)
        .expect("one real open delivery");
    assert_eq!(
        journal.unsettled_slots("t", "a", "deliver"),
        Ok(vec!["s1".to_string()]),
        "the readable row is listed while the root is clean"
    );

    // The reviewer's exact input.
    if !plant_unreadable_name(&base, b"t%a%deliver%sl\xffot.reserved") {
        // This filesystem will not hold the name; the decision is pinned by
        // the unit cases next to `readable_name` instead. Still assert that
        // the clean answer above was not a fluke.
        assert_eq!(
            journal.unsettled_slots("t", "a", "deliver"),
            Ok(vec!["s1".to_string()])
        );
        return;
    }

    assert_eq!(
        journal.unsettled_slots("t", "a", "deliver"),
        Err(JournalError::Corrupt(
            "a name in the journal root cannot be read"
        )),
        "an unreadable name was skipped and the answer was given anyway"
    );
}

#[test]
fn store13_a_an_unreadable_name_fails_even_when_it_cannot_be_this_gate() {
    // The name is unreadable, so nothing about it can be matched — including
    // whether it belongs to this gate at all. Deciding it is irrelevant would
    // mean reading a name the store just said it cannot read.
    let base = root("store13-unreadable-foreign");
    let journal = Journal::open(&base).expect("open");
    journal
        .reserve_slot("t", "a", "deliver", "s1", None)
        .expect("r");
    if !plant_unreadable_name(&base, b"\xfe\xff") {
        return;
    }
    assert_eq!(
        journal.unsettled_slots("t", "a", "deliver"),
        Err(JournalError::Corrupt(
            "a name in the journal root cannot be read"
        ))
    );
}

// ── store13 (b): an unbound row is legitimate and satisfies nothing ───────
//
// Wave25Review Group 2: plain `reserve()` runs `reserve_bound_in(r, None)` and
// `orphaned()` does not flag the result, so an unbound row is a legitimate
// row — not damage. What must hold is the other half: no caller, with any
// digest, can get a binding check on it to say yes.

#[test]
fn store13_b_an_unbound_row_is_legitimate_and_not_damage() {
    let base = root("store13-unbound-ok");
    let journal = Journal::open(&base).expect("open");
    journal.reserve("t", "a", "submit").expect("plain reserve");
    assert_eq!(
        journal.status("t", "a", "submit"),
        Ok(Stage::Pending),
        "an unbound row is a started row, not damage"
    );
    journal
        .complete("t", "a", "submit")
        .expect("and it settles");
    assert_eq!(journal.status("t", "a", "submit"), Ok(Stage::Completed));
    assert!(
        !base.join("t%a%submit.binding").exists(),
        "and no binding was invented for it"
    );
}

#[test]
fn store13_b_an_unbound_row_satisfies_no_binding_check_from_any_caller() {
    let base = root("store13-unbound-never-matches");
    let journal = Journal::open(&base).expect("open");
    journal
        .reserve("t", "a", "submit")
        .expect("gate key, unbound");
    journal
        .reserve_slot("t", "a", "deliver", "s1", None)
        .expect("slot key, unbound");

    // Every digest a caller could hold: all zeroes, all ones, the digest a
    // bound row elsewhere in this journal really carries, and a few others.
    let bound = [5u8; 32];
    journal
        .reserve_bound("t", "a", "stop", &bound)
        .expect("a genuinely bound row, for contrast");
    for probe in [[0u8; 32], [0xffu8; 32], bound, [1u8; 32], [0xa5u8; 32]] {
        assert_eq!(
            journal.binding("t", "a", "submit", &probe),
            Ok(Binding::Unbound),
            "an unbound gate row answered something other than Unbound"
        );
        assert_eq!(
            journal.binding_slot("t", "a", "deliver", "s1", &probe),
            Ok(Binding::Unbound),
            "an unbound slot row answered something other than Unbound"
        );
        assert_ne!(
            journal.binding("t", "a", "submit", &probe),
            Ok(Binding::Matches)
        );
    }
    // And the bound row still answers for its own digest and no other.
    assert_eq!(
        journal.binding("t", "a", "stop", &bound),
        Ok(Binding::Matches)
    );
    assert_eq!(
        journal.binding("t", "a", "stop", &[6u8; 32]),
        Ok(Binding::Differs)
    );
}

// ── store13 (c): the comparison, performed by the store ───────────────────
//
// My own session-adapter note (out/session-adapter-note.md, Store35) asked for
// this and host17 asks for it too: the session adapter must not compare the
// identity itself. It hands over the identity it would act through and gets
// one of three answers. The differing field is named; neither value is.

/// The identity recorded at creation in these cases.
fn recorded() -> Receipt {
    Receipt {
        host: "host-1".into(),
        machine: "machine-1".into(),
        session: "sess-1".into(),
        generation: 7,
    }
}

#[test]
fn store13_c_the_store_compares_the_identity_and_names_only_the_field() {
    let base = root("store13-identity");
    let journal = Journal::open(&base).expect("open");

    // No receipt yet: unbound, which is its own answer and not a difference.
    assert_eq!(
        journal.identity("t", "a", &recorded()),
        Ok(Identity::Unbound),
        "with no receipt the answer must be Unbound, never Matches or Differs"
    );

    journal
        .write_receipt("t", "a", &recorded())
        .expect("receipt");
    assert_eq!(
        journal.identity("t", "a", &recorded()),
        Ok(Identity::Matches)
    );

    // One field at a time, each named, in the receipt's own fixed order.
    for (field, altered) in [
        (
            "host",
            Receipt {
                host: "host-2".into(),
                ..recorded()
            },
        ),
        (
            "machine",
            Receipt {
                machine: "machine-2".into(),
                ..recorded()
            },
        ),
        (
            "session",
            Receipt {
                session: "sess-2".into(),
                ..recorded()
            },
        ),
        (
            "generation",
            Receipt {
                generation: 8,
                ..recorded()
            },
        ),
    ] {
        assert_eq!(
            journal.identity("t", "a", &altered),
            Ok(Identity::Differs(field)),
            "the wrong field was named for a changed {field}"
        );
    }
}

#[test]
fn store13_c_the_answer_carries_neither_value() {
    // The point of the field-by-name rule: a 503 body can say "not performed:
    // identity differs" without putting a host or a session id on the wire.
    let base = root("store13-identity-no-values");
    let journal = Journal::open(&base).expect("open");
    journal
        .write_receipt("t", "a", &recorded())
        .expect("receipt");
    let offered = Receipt {
        host: "SECRET-HOST".into(),
        machine: "SECRET-MACHINE".into(),
        session: "SECRET-SESSION".into(),
        generation: 999,
    };
    let answer = journal.identity("t", "a", &offered);
    let rendered = format!("{answer:?}");
    for secret in [
        "SECRET-HOST",
        "SECRET-MACHINE",
        "SECRET-SESSION",
        "999",
        "host-1",
        "sess-1",
    ] {
        assert!(
            !rendered.contains(secret),
            "the answer {rendered} carries the value {secret}"
        );
    }
    assert_eq!(answer, Ok(Identity::Differs("host")));
}

#[test]
fn store13_c_damage_is_damage_and_never_unbound() {
    let base = root("store13-identity-damage");
    let journal = Journal::open(&base).expect("open");
    journal
        .write_receipt("t", "a", &recorded())
        .expect("receipt");
    fs::write(
        base.join("t%a.receipt"),
        b"aigentry-journal-v1 create-receipt\nhost=",
    )
    .expect("truncate the receipt");
    assert_eq!(
        journal.identity("t", "a", &recorded()),
        Err(JournalError::Corrupt("create receipt is unreadable")),
        "a damaged receipt was reported as no receipt"
    );
}
