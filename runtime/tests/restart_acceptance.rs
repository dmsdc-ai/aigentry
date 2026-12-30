//! C05 / D02-04 / C09 / G05-G06 acceptance: the attempt journal across a real
//! process restart (P7 fault groups, P9 independent re-execution).
//!
//! The contract under test, as specified:
//!
//!   `attempt_store::Journal::open(root: &Path) -> Result<Journal, JournalError>`
//!   `journal.reserve(task, attempt, kind) -> Result<(), JournalError>`   (&self)
//!   `journal.complete(task, attempt, kind) -> Result<(), JournalError>`
//!   `journal.record_unresolved(task, attempt, kind) -> Result<(), JournalError>`
//!   `journal.status(task, attempt, kind) -> Result<Stage, JournalError>`
//!   `Stage::{Absent, Pending, Completed, Unresolved}`, `kind` ∈ {"provider", "create"}
//!
//! What this suite is for: `reserve` must become durable *before* any external
//! action, so that a process which dies between reserving and acting can never
//! be talked into doing that action twice. Every case below therefore crosses a
//! genuine process boundary (P9) rather than simulating one — a restart that is
//! only a new `Journal` value in the same process would not test fsync at all.
//!
//! Boundaries honoured throughout: no host probe, no service, no provider, no
//! credential, no user state, no settings, no network, no install. Every root is
//! a private 0700 directory this test created under its own scratch, and the only
//! executable ever spawned is this test binary itself, re-entered through
//! `AIGENTRY_W4_CHILD` — never an arbitrary program. Nothing pre-existing is
//! deleted: each case gets a fresh uniquely-named directory.
//!
//! STATUS: the module is now supplied (`store1/attempt_store.rs`), so every
//! case below is a behavioural result. Migrated from the W4b run: all earlier
//! adversarial cases are kept verbatim in intent, `Stage::Unresolved` is
//! handled explicitly everywhere a stage is read, and the J1 replay from
//! `Journal1Corrections.md` is added as a new negative. Each synthesized
//! damaged state is built by *writing* the records a real journal would have
//! written, under a fresh private root — nothing pre-existing is ever removed.

#![cfg(unix)]

use std::collections::BTreeSet;
use std::fs;
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use aigentry_runtime::attempt_store::{Journal, JournalError, Stage};

#[path = "support/scratch.rs"]
mod scratch;

const TASK: &str = "task-dummy-1";
const ATTEMPT: &str = "attempt-dummy-1";
const PROVIDER: &str = "provider";
const CREATE: &str = "create";

/// A private root this test owns. Created 0700 in one step, never reused, and
/// never removed — an occupied name is a failure, not something to clear.
struct Root {
    path: PathBuf,
}

impl Root {
    fn new(label: &str) -> Self {
        // The root is handed over already canonical. On macOS the system temp
        // directory lives under `/var/folders/...` and `/var` is a symlink to
        // `/private/var`, so a path built here and passed on as-is is not its
        // own canonical form and `open` refuses it before the case begins —
        // which is right, and `scratch_path_guards.rs` holds it to that.
        // 0700 and the one-shot create are unchanged.
        Self {
            path: scratch::scratch_root(&format!("w4-journal-{label}-{}", std::process::id())),
        }
    }

    fn at(&self) -> &Path {
        &self.path
    }
}

/// Re-enter THIS test binary as a separate process, to cross a real process
/// boundary. `step` selects what the child does; the child never touches
/// anything but the root it is handed.
fn child(step: &str, root: &Path) -> std::process::Output {
    Command::new(std::env::current_exe().expect("own path"))
        .env("AIGENTRY_W4_CHILD", step)
        .env("AIGENTRY_W4_ROOT", root)
        .env_remove("RUST_BACKTRACE")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .expect("the test binary must be re-executable")
}

/// Child entry point. Exits with a distinct code per outcome so the parent reads
/// a fact, not a log line.
///
///   10 reserve returned Ok · 11 reserve returned Err
///   20 complete returned Ok · 21 complete returned Err
///   30 Absent · 31 Pending · 32 Completed · 33 status errored
fn child_main(step: &str, root: &Path) -> ! {
    let code = match step {
        "reserve-then-die" => {
            // Reserve, then exit immediately WITHOUT completing: this models a
            // process that died after reserving and before acting.
            let j = Journal::open(root).expect("open");
            match j.reserve(TASK, ATTEMPT, PROVIDER) {
                Ok(()) => 10,
                Err(_) => 11,
            }
        }
        "reserve-and-complete" => {
            let j = Journal::open(root).expect("open");
            j.reserve(TASK, ATTEMPT, PROVIDER).expect("reserve");
            match j.complete(TASK, ATTEMPT, PROVIDER) {
                Ok(()) => 20,
                Err(_) => 21,
            }
        }
        "reserve-only" => {
            let j = Journal::open(root).expect("open");
            match j.reserve(TASK, ATTEMPT, PROVIDER) {
                Ok(()) => 10,
                Err(_) => 11,
            }
        }
        "status" => {
            let j = Journal::open(root).expect("open");
            match j.status(TASK, ATTEMPT, PROVIDER) {
                Ok(Stage::Absent) => 30,
                Ok(Stage::Pending) => 31,
                Ok(Stage::Completed) => 32,
                // New in `store1`: a started gate a trusted reconciliation
                // could not adjudicate. Given its own code so no test can
                // confuse it with either a clean success or an error.
                Ok(Stage::Unresolved) => 34,
                Err(_) => 33,
            }
        }
        other => panic!("unknown child step {other}"),
    };
    std::process::exit(code);
}

/// Every test goes through here so the child branch is taken before the case
/// body runs.
///
/// `Once` is load-bearing, not decoration. `libtest` runs cases on parallel
/// threads, so in a child process several threads reach `guard()` at once; the
/// first harness version let each of them perform the step, which meant two
/// threads raced on the SAME key and the thread that lost exited first with the
/// refusal code. That was a defect in this file — the journal had done exactly
/// the right thing — so the child must act exactly once per process.
fn guard() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    if let Ok(step) = std::env::var("AIGENTRY_W4_CHILD") {
        ONCE.call_once(|| {
            let root = PathBuf::from(std::env::var_os("AIGENTRY_W4_ROOT").expect("root"));
            child_main(&step, &root);
        });
        // `child_main` diverges, so the first thread never returns here. Any
        // other thread must not fall through into a case body.
        std::thread::park();
        unreachable!("the child process exits inside child_main");
    }
}

// ── R1: a reservation survives the death of the process that made it ────────

#[test]
fn r1_a_reservation_is_durable_across_a_real_restart() {
    guard();
    let root = Root::new("r1");

    let made = child("reserve-then-die", root.at());
    assert_eq!(made.status.code(), Some(10), "the child reserved");

    // A brand-new process, reading the same root: the reservation must be
    // visible. This is the fsync claim — nothing stayed in a dead process.
    let seen = child("status", root.at());
    assert_eq!(
        seen.status.code(),
        Some(31),
        "after a restart the reservation reads as Pending, not Absent"
    );
}

#[test]
fn r2_replay_after_a_reservation_does_no_second_reservation() {
    guard();
    let root = Root::new("r2");
    assert_eq!(child("reserve-then-die", root.at()).status.code(), Some(10));

    // The same request arriving again after the restart. `reserve` must not
    // succeed a second time: a success here is a licence to act twice.
    let again = child("reserve-only", root.at());
    assert_eq!(
        again.status.code(),
        Some(11),
        "a replayed reserve must be refused, not granted again"
    );
    assert_eq!(
        child("status", root.at()).status.code(),
        Some(31),
        "the stage is unchanged by the refused replay"
    );
}

#[test]
fn r3_completion_survives_a_restart_and_is_not_redone() {
    guard();
    let root = Root::new("r3");
    assert_eq!(
        child("reserve-and-complete", root.at()).status.code(),
        Some(20)
    );
    assert_eq!(
        child("status", root.at()).status.code(),
        Some(32),
        "a confirmed completion reads as Completed after a restart"
    );
    assert_eq!(
        child("reserve-only", root.at()).status.code(),
        Some(11),
        "a completed key must not be reservable again"
    );
    assert_eq!(
        child("status", root.at()).status.code(),
        Some(32),
        "and the completion is still Completed"
    );
}

// ── K: the key is task+attempt+kind, and nothing else ───────────────────────

#[test]
fn k1_foreign_keys_are_untouched_and_still_proceed() {
    guard();
    let root = Root::new("k1");
    let j = Journal::open(root.at()).expect("open");
    j.reserve(TASK, ATTEMPT, PROVIDER).expect("ours reserves");

    // A different attempt, a different task, and the other kind for the SAME
    // task+attempt are all distinct keys: each must still be reservable.
    for (task, attempt, kind) in [
        (TASK, "attempt-dummy-2", PROVIDER),
        ("task-dummy-2", ATTEMPT, PROVIDER),
        (TASK, ATTEMPT, CREATE),
    ] {
        assert_eq!(
            j.status(task, attempt, kind).expect("status"),
            Stage::Absent,
            "{task}/{attempt}/{kind} is a different key and starts Absent"
        );
        j.reserve(task, attempt, kind)
            .unwrap_or_else(|e| panic!("{task}/{attempt}/{kind} must proceed: {e:?}"));
    }

    // Reserving a neighbour never advanced ours.
    assert_eq!(
        j.status(TASK, ATTEMPT, PROVIDER).expect("status"),
        Stage::Pending
    );
}

#[test]
fn k2_the_provider_name_is_not_part_of_the_key() {
    guard();
    let root = Root::new("k2");
    let j = Journal::open(root.at()).expect("open");
    j.reserve(TASK, ATTEMPT, PROVIDER).expect("reserve");

    // `kind` is the category ("provider"/"create"), NOT a provider identity.
    // Only the two documented kinds exist, so there is no second "provider-ish"
    // key a caller could use to get a second send for the same attempt.
    assert!(
        j.reserve(TASK, ATTEMPT, PROVIDER).is_err(),
        "the one provider key is already taken for this attempt"
    );
    for bogus in [
        "Provider",
        "provider ",
        "provider/x",
        "",
        "send",
        "anthropic",
    ] {
        assert!(
            j.reserve(TASK, ATTEMPT, bogus).is_err(),
            "{bogus:?} is not a valid kind and must not open a second send"
        );
    }
}

#[test]
fn k3_no_payload_or_credential_is_ever_persisted() {
    guard();
    let root = Root::new("k3");
    let j = Journal::open(root.at()).expect("open");
    j.reserve(TASK, ATTEMPT, PROVIDER).expect("reserve");
    j.complete(TASK, ATTEMPT, PROVIDER).expect("complete");

    // The API is given no payload at all, so there is nothing to leak; this
    // asserts the stored bytes stay that way. Only the three key components may
    // appear anywhere under the root.
    // The three key components, plus the stage vocabulary the journal uses as a
    // filename suffix (`.reserved` / `.completed`). The stage is journal
    // metadata, not caller data, so allowing it does not weaken the claim: no
    // task payload, provider text or credential may still appear anywhere.
    let allowed: BTreeSet<&str> = [TASK, ATTEMPT, PROVIDER, CREATE, "reserved", "completed"]
        .into_iter()
        .collect();
    let mut checked = 0usize;
    for entry in walk(root.at()) {
        let name = entry
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
            .to_string();
        // Measured record layout: `<task>%<attempt>%<kind>.<stage>`, e.g.
        // `task-dummy-1%attempt-dummy-1%provider.reserved`. `%` is the field
        // separator, which my first version did not split on — that was a wrong
        // assumption in this file, not a finding. The assertion itself is
        // unchanged: only key components may appear.
        for part in name.split(['%', '-', '.', '_']) {
            if part.is_empty() || part.chars().all(|c| c.is_ascii_digit()) {
                continue;
            }
            assert!(
                allowed.contains(part) || allowed.iter().any(|a| a.contains(part)),
                "unexpected component {part:?} in journal path {entry:?}"
            );
        }
        if entry.is_file() {
            let bytes = fs::read(&entry).expect("read");
            assert!(
                bytes.len() < 4096,
                "a journal record is a marker, not a payload"
            );
            checked += 1;
        }
    }
    assert!(checked > 0, "the journal did write something durable");
}

// ── G05: exactly one writer wins a contested reservation ────────────────────

#[test]
fn g05_only_one_of_many_racing_processes_reserves() {
    guard();
    let root = Root::new("g05");

    // Eight genuinely concurrent processes, all reserving the same key. The
    // durable exclusive create is the whole mechanism: exactly one may win.
    let mut kids: Vec<_> = (0..8)
        .map(|_| {
            Command::new(std::env::current_exe().expect("own path"))
                .env("AIGENTRY_W4_CHILD", "reserve-only")
                .env("AIGENTRY_W4_ROOT", root.at())
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .expect("spawn")
        })
        .collect();

    let mut granted = 0;
    let mut refused = 0;
    for kid in &mut kids {
        match kid.wait().expect("wait").code() {
            Some(10) => granted += 1,
            Some(11) => refused += 1,
            other => panic!("unexpected child exit {other:?}"),
        }
    }
    assert_eq!(granted, 1, "exactly one process may hold the reservation");
    assert_eq!(refused, 7, "every other process is refused, none crashes");
    assert_eq!(child("status", root.at()).status.code(), Some(31));
}

// ── P7: malformed durable state is never read as permission ─────────────────

#[test]
fn p7_malformed_state_does_not_reopen_a_send() {
    guard();

    // Each fault gets its own root: one fault passing must not excuse another.
    for (label, fault) in FAULTS {
        let root = Root::new(label);
        assert_eq!(
            child("reserve-then-die", root.at()).status.code(),
            Some(10),
            "{label}: the reservation was made first"
        );
        fault(root.at());

        // The only two acceptable answers are "still reserved" or an error.
        // `Absent` would invite a second send, which is the failure this guards.
        let seen = child("status", root.at()).status.code();
        assert!(
            seen == Some(31) || seen == Some(32) || seen == Some(33),
            "{label}: corrupt state read as Absent (exit {seen:?}) — a second send is now possible"
        );
        assert_eq!(
            child("reserve-only", root.at()).status.code(),
            Some(11),
            "{label}: a damaged journal must refuse a fresh reservation, never grant one"
        );
    }
}

/// P7 fault injections, applied to an already-reserved root. None deletes a
/// pre-existing file belonging to anyone else: every target was made above.
type Fault = (&'static str, fn(&Path));
const FAULTS: [Fault; 4] = [
    ("p7-truncated", |root| {
        for path in walk(root) {
            if path.is_file() {
                fs::OpenOptions::new()
                    .write(true)
                    .truncate(true)
                    .open(&path)
                    .expect("truncate");
            }
        }
    }),
    ("p7-garbage", |root| {
        for path in walk(root) {
            if path.is_file() {
                let mut f = fs::OpenOptions::new()
                    .write(true)
                    .open(&path)
                    .expect("open");
                f.write_all(b"\x00\xff not a record \x00").expect("write");
            }
        }
    }),
    ("p7-unreadable", |root| {
        for path in walk(root) {
            if path.is_file() {
                fs::set_permissions(&path, fs::Permissions::from_mode(0o000)).expect("chmod");
            }
        }
    }),
    ("p7-extra-file", |root| {
        // A stray file that looks like a record but was never written by the
        // journal must not be mistaken for one, in either direction.
        fs::write(root.join("not-a-record.tmp"), b"x").expect("write");
    }),
];

// ── Root handling and trust ─────────────────────────────────────────────────

#[test]
fn root_is_never_auto_created() {
    guard();
    let parent = Root::new("root-absent");
    let missing = parent.at().join("does-not-exist");
    assert!(
        Journal::open(&missing).is_err(),
        "open must refuse a missing root"
    );
    assert!(
        !missing.exists(),
        "open must not create the root it was given"
    );
}

#[test]
fn root_must_be_a_directory_not_a_link_or_file() {
    guard();
    let parent = Root::new("root-shape");

    let file = parent.at().join("a-file");
    fs::write(&file, b"").expect("write");
    assert!(Journal::open(&file).is_err(), "a file is not a root");

    let target = parent.at().join("elsewhere");
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&target)
        .expect("dir");
    let link = parent.at().join("a-link");
    std::os::unix::fs::symlink(&target, &link).expect("symlink");
    assert!(
        Journal::open(&link).is_err(),
        "a symlinked root could redirect every record; it must be refused as a link"
    );
}

#[test]
fn an_error_is_never_read_as_absent() {
    guard();
    let root = Root::new("conservative");
    let j = Journal::open(root.at()).expect("open");
    j.reserve(TASK, ATTEMPT, PROVIDER).expect("reserve");

    // Make the root itself unreadable, then ask. The answer must be an error,
    // and an error must not be convertible into "nothing was reserved".
    fs::set_permissions(root.at(), fs::Permissions::from_mode(0o000)).expect("chmod");
    let answer = j.status(TASK, ATTEMPT, PROVIDER);
    fs::set_permissions(root.at(), fs::Permissions::from_mode(0o700)).expect("restore");
    match answer {
        Err(_) => {}
        Ok(Stage::Absent) => panic!("an unreadable journal answered Absent"),
        Ok(other) => panic!("an unreadable journal answered {other:?} instead of erroring"),
    }
    // And the reservation is intact once readable again: nothing was cleared.
    assert_eq!(
        j.status(TASK, ATTEMPT, PROVIDER).expect("status"),
        Stage::Pending,
        "uncertain state must never be cleared"
    );
}

#[test]
fn complete_without_a_reservation_is_refused() {
    guard();
    let root = Root::new("complete-first");
    let j = Journal::open(root.at()).expect("open");
    assert!(
        j.complete(TASK, ATTEMPT, PROVIDER).is_err(),
        "completing what was never reserved would forge a success record"
    );
    assert_eq!(
        j.status(TASK, ATTEMPT, PROVIDER).expect("status"),
        Stage::Absent,
        "and nothing was written"
    );
}

/// Every path under `root`, files and directories.
fn walk(root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path.clone());
            }
            out.push(path);
        }
    }
    out
}

// ── JournalRisks.md, independent public behavioural cases ───────────────────

/// Risk 1: "`status` dresses an impossible pair as success."
///
/// A `.completed` with no `.reserved` is a state the journal can never have
/// produced. `status` checks completed first and returns early, so it answers a
/// clean `Completed` for a gate that was never reserved — while `complete` on
/// the same pair answers `NotStarted`. A caller trusting `status` therefore
/// believes a confirmed success that no reservation ever backed.
///
/// The record bytes are obtained through the public API — reserve and complete a
/// *different* key in the same root, then copy that `.completed` file to the
/// target name. Nothing about the format is hardcoded here and nothing belonging
/// to anyone else is removed.
#[test]
fn risk1_a_completed_without_a_reservation_is_not_a_clean_success() {
    guard();
    let root = Root::new("risk1");
    let j = Journal::open(root.at()).expect("open");

    // A donor key, completed the legitimate way.
    let donor_attempt = "attempt-donor-1";
    j.reserve(TASK, donor_attempt, PROVIDER).expect("reserve");
    j.complete(TASK, donor_attempt, PROVIDER).expect("complete");
    let donor = walk(root.at())
        .into_iter()
        .find(|p| {
            p.to_string_lossy().contains(donor_attempt)
                && p.extension().is_some_and(|e| e == "completed")
        })
        .expect("the donor completion record");

    // The impossible pair: a completion for a key that was never reserved.
    let target = donor
        .to_string_lossy()
        .replace(donor_attempt, ATTEMPT)
        .parse::<PathBuf>()
        .expect("path");
    fs::copy(&donor, &target).expect("stage the impossible pair");
    assert!(
        !target.with_extension("reserved").exists(),
        "precondition: there is no reservation for this key"
    );

    let via_status = j.status(TASK, ATTEMPT, PROVIDER);
    let via_complete = j.complete(TASK, ATTEMPT, PROVIDER);

    // `complete` already judges this correctly; `status` must not disagree with
    // it by reporting a success the journal cannot have produced.
    assert!(
        via_complete.is_err(),
        "complete rightly refuses the impossible pair, got {via_complete:?}"
    );
    assert!(
        !matches!(via_status, Ok(Stage::Completed)),
        "status reported a clean Completed for a gate that was never reserved \
         (status={via_status:?} vs complete={via_complete:?}); the two reads \
         disagree and the optimistic one wins"
    );
}

/// Risk 6: a `Pending` record is terminal for every *reopening* route.
///
/// Migrated: `store1` answers the resolution half of the original note with
/// `record_unresolved` + `Stage::Unresolved`, so the closing assertion no longer
/// claims there is no procedure at all. What is pinned — and what the case was
/// really for — is unchanged: nothing short of editing the files reopens the
/// gate, so any future "cleanup" that quietly does shows up here.
#[test]
fn risk6_pending_is_terminal_and_offers_no_resolution() {
    guard();
    let root = Root::new("risk6");
    let j = Journal::open(root.at()).expect("open");
    j.reserve(TASK, ATTEMPT, PROVIDER).expect("reserve");

    // Whatever a caller does short of editing the files, the gate stays shut and
    // there is no API that resolves it.
    for _ in 0..3 {
        assert!(j.reserve(TASK, ATTEMPT, PROVIDER).is_err());
        assert_eq!(
            j.status(TASK, ATTEMPT, PROVIDER).expect("status"),
            Stage::Pending
        );
    }
    // Re-opening the journal does not resolve it either.
    let reopened = Journal::open(root.at()).expect("reopen");
    assert_eq!(
        reopened.status(TASK, ATTEMPT, PROVIDER).expect("status"),
        Stage::Pending,
        "Pending must survive a reopen: a restart is not a resolution"
    );

    // The documented resolution is an adjudication, not a reopening: it changes
    // the label on a started gate and still never lets the action run again.
    reopened
        .record_unresolved(TASK, ATTEMPT, PROVIDER)
        .expect("a trusted reconciliation may adjudicate a started gate");
    assert_eq!(
        reopened.status(TASK, ATTEMPT, PROVIDER).expect("status"),
        Stage::Unresolved
    );
    assert!(
        reopened.reserve(TASK, ATTEMPT, PROVIDER).is_err(),
        "an adjudicated gate is still shut"
    );
}

/// J1 (`Journal1Corrections.md`): a damaged `.unresolved` with no `.reserved`.
///
/// The pair is reachable by ordinary accident — an incomplete copy or restore of
/// the journal directory, a partial rsync, filesystem damage — because the two
/// records are separate files and nothing couples their survival. `status`
/// refuses it as `Corrupt("unresolved without a reservation")`. The question is
/// whether `reserve`, the call that actually authorises the external action,
/// agrees; if it does not, the damaged store is read as a fresh start and the
/// action is performed a second time for a gate the journal already records as
/// started *and* adjudicated.
///
/// The record bytes come through the public API: a donor key is reserved and
/// adjudicated the legitimate way, and only its `.unresolved` file is copied to
/// the target name. Nothing is hardcoded about the format, nothing pre-existing
/// is removed, and the missing half is missing because it was never written.
#[test]
fn j1_a_damaged_unresolved_without_a_reservation_must_not_reissue() {
    guard();
    let root = Root::new("j1");
    let j = Journal::open(root.at()).expect("open");

    let donor_attempt = "attempt-donor-j1";
    j.reserve(TASK, donor_attempt, PROVIDER).expect("reserve");
    j.record_unresolved(TASK, donor_attempt, PROVIDER)
        .expect("adjudicate");
    let donor = walk(root.at())
        .into_iter()
        .find(|p| {
            p.to_string_lossy().contains(donor_attempt)
                && p.extension().is_some_and(|e| e == "unresolved")
        })
        .expect("the donor adjudication record");

    let target = donor
        .to_string_lossy()
        .replace(donor_attempt, ATTEMPT)
        .parse::<PathBuf>()
        .expect("path");
    fs::copy(&donor, &target).expect("stage the damaged pair");
    let reservation = target.with_extension("reserved");
    assert!(
        !reservation.exists(),
        "precondition: this key has an adjudication and no reservation"
    );

    // Both reads of the same damaged state, taken before anything else.
    let via_status = j.status(TASK, ATTEMPT, PROVIDER);
    let via_reserve = j.reserve(TASK, ATTEMPT, PROVIDER);

    assert!(
        matches!(via_status, Err(JournalError::Corrupt(_))),
        "precondition: status judges the orphan as damage, got {via_status:?}"
    );
    assert!(
        via_reserve.is_err(),
        "reserve must refuse a gate the journal records as started and \
         adjudicated (status={via_status:?} vs reserve={via_reserve:?}); a \
         damaged store must never read as a fresh start, or the external \
         action is performed a second time"
    );
    // The second half of the defect, asserted separately so a partial fix is
    // still visible: refusing late, *after* winning the create, would leave the
    // pair looking clean and destroy the evidence `status` was built to catch.
    assert!(
        !reservation.exists(),
        "reserve created a reservation for the damaged gate, converting an \
         orphan `status` refuses into a legitimate-looking Unresolved and \
         erasing the damage"
    );
    assert!(
        matches!(
            j.status(TASK, ATTEMPT, PROVIDER),
            Err(JournalError::Corrupt(_))
        ),
        "and the damage must still be reported after the refused reserve"
    );
}

/// The other side of J1: every *consistent* state that involves `.unresolved`
/// must also refuse a replay. The orphan above is the damaged case; these are
/// the states a correct journal actually produces, and none of them may let the
/// external action run again.
#[test]
fn j1b_no_consistent_unresolved_state_permits_a_replay() {
    guard();
    let root = Root::new("j1b");
    let j = Journal::open(root.at()).expect("open");

    // (a) reserved + unresolved — the adjudicated gate.
    let a = "attempt-u-a";
    j.reserve(TASK, a, PROVIDER).expect("reserve");
    j.record_unresolved(TASK, a, PROVIDER).expect("adjudicate");
    assert_eq!(
        j.status(TASK, a, PROVIDER).expect("status"),
        Stage::Unresolved
    );
    assert!(
        j.reserve(TASK, a, PROVIDER).is_err(),
        "an adjudicated gate must not be reissued"
    );
    // Adjudicating twice is not two adjudications.
    assert_eq!(
        j.record_unresolved(TASK, a, PROVIDER),
        Err(JournalError::AlreadyUnresolved)
    );

    // (b) reserved + unresolved + completed — the documented C09 step 2, where a
    // later confirmation lands on an adjudicated gate. It reads Completed, and
    // still refuses a replay.
    let b = "attempt-u-b";
    j.reserve(TASK, b, PROVIDER).expect("reserve");
    j.record_unresolved(TASK, b, PROVIDER).expect("adjudicate");
    j.complete(TASK, b, PROVIDER)
        .expect("a confirmation may still land on an adjudicated gate");
    assert_eq!(
        j.status(TASK, b, PROVIDER).expect("status"),
        Stage::Completed
    );
    assert!(
        j.reserve(TASK, b, PROVIDER).is_err(),
        "a confirmed gate must not be reissued"
    );

    // (c) reserved + completed — adjudicating a finished gate is refused, and
    // the finished state is unchanged by the attempt.
    let c = "attempt-u-c";
    j.reserve(TASK, c, PROVIDER).expect("reserve");
    j.complete(TASK, c, PROVIDER).expect("complete");
    assert_eq!(
        j.record_unresolved(TASK, c, PROVIDER),
        Err(JournalError::AlreadyCompleted)
    );
    assert_eq!(
        j.status(TASK, c, PROVIDER).expect("status"),
        Stage::Completed
    );
    assert!(j.reserve(TASK, c, PROVIDER).is_err());

    // (d) nothing at all — adjudicating a gate that was never started is
    // refused, and must not leave a record that changes what `reserve` sees.
    let d = "attempt-u-d";
    assert_eq!(
        j.record_unresolved(TASK, d, PROVIDER),
        Err(JournalError::NotStarted)
    );
    assert_eq!(
        j.status(TASK, d, PROVIDER).expect("status"),
        Stage::Absent,
        "a refused adjudication writes nothing"
    );
    // Positive control: an untouched gate is still usable exactly once, so none
    // of the above is a blanket refusal.
    j.reserve(TASK, d, PROVIDER)
        .expect("a genuinely fresh gate still opens");
    assert!(j.reserve(TASK, d, PROVIDER).is_err());
}
