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

use aigentry_runtime::attempt_store::{Journal, JournalError, Stage};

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

    for unknown in ["deliver", "Submit", "submit ", "submit2", ""] {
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

    // The set is still closed: a fifth kind is not free text either.
    for fifth in ["detach", "Stop", "stop ", "stop2", "cancel", ""] {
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
