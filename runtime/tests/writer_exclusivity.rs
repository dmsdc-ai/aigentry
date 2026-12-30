//! REC07's single-machine half, exercised ACROSS PROCESSES.
//!
//! **This is a PROTOCOL TEST. It is never a device test.** Two processes of one
//! build on one machine say nothing about a second machine's clock, filesystem
//! or durability. The labelling contract these cases belong to is
//! `runtime/harness/two-process/README.md`, and the strings below are pinned
//! against the single provisional-name table in
//! `runtime/harness/two-process/exchange.mjs` by case 10 of
//! `tests/two-process-exchange.test.mjs`.
//!
//! Spec sentences: `12-recovery.md:25` (REC07 — 각 순간 게시 주체 하나 이하;
//! 옛 소유자의 게시 0, 대기·경합 표시) and `12-recovery.md:11` (별도 프로세스로
//! 둘째 writer의 게시가 차단됨을 확인한다).
//!
//! It adds NOTHING to any surface: it links the crate and calls
//! `writer::acquire` directly, so no `route()` op, no `ALLOWED_OPS` name and no
//! `lib.rs` line is asked of the engine owner. CLI, MCP, SDK and HTTP semantics
//! are untouched.
//!
//! UNIX ONLY, by the same construction as `writer` itself (0700 modes, uid,
//! `(dev, ino)` and advisory file locks). The whole file is gated, so on
//! Windows it compiles to zero cases — and zero cases must never be read as a
//! pass.
#![cfg(unix)]

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use aigentry_runtime::writer::{acquire, Cancel, LeaseError, Purpose};

/// The label every record of this unit carries. Dropping it is the one failure
/// this unit fears most: see case 10 of the JS suite, which refuses a reporter
/// that omits either field.
const KIND: &str = "protocol-substitute";
const PROVES_DEVICE: bool = false;
/// What the loser of a race is: waiting/contended, **not** a failure
/// (`12-recovery.md:25`).
const CONTENDED: &str = "waiting-contended";

/// Env var naming the role a re-executed test binary must play.
const ROLE: &str = "AIGENTRY_U8_CHILD_ROLE";
/// Env var naming the store directory a child must act on.
const ROLE_DIR: &str = "AIGENTRY_U8_CHILD_DIR";

/// A fresh, owner-only store directory for one case. Under an expressly
/// supplied `AIGENTRY_SAFE_SCRATCH`, or else under this build's own target
/// directory — never in a shared temp directory and never under any home.
fn fixture(name: &str) -> PathBuf {
    let base = match std::env::var_os("AIGENTRY_SAFE_SCRATCH") {
        Some(value) => PathBuf::from(value),
        None => std::env::current_exe()
            .expect("test binary path")
            .ancestors()
            .nth(3)
            .expect("a build target directory above the test binary")
            .join("u8-exclusivity-fixtures"),
    };
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&base)
        .expect("private fixture base");
    let dir = base.join(format!("{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&dir)
        .expect("private fixture directory");
    fs::canonicalize(&dir).expect("canonical fixture")
}

/// Run this very test binary again as a child process playing `role`, and
/// return the single line it printed. The parent blocks on the child's output
/// and exit: there is no sleep and no timeout guess anywhere, so this cannot
/// be a flaky case dressed up as a race.
fn child(role: &str, dir: &Path) -> String {
    let exe = std::env::current_exe().expect("test binary path");
    let mut spawned = Command::new(exe)
        .args(["--exact", "--nocapture", "child_entry"])
        .env(ROLE, role)
        .env(ROLE_DIR, dir)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("re-exec the test binary");
    let out = spawned.stdout.take().expect("piped stdout");
    let line = BufReader::new(out)
        .lines()
        .map_while(Result::ok)
        .find(|l| l.starts_with("CHILD "))
        .unwrap_or_else(|| "CHILD missing".to_string());
    spawned.wait().expect("child exits");
    line
}

/// The child half of every cross-process case. Inert in an ordinary run:
/// without `ROLE` set there is nothing to play, so it is not a skipped
/// assertion dressed up as a pass.
#[test]
fn child_entry() {
    let Ok(role) = std::env::var(ROLE) else {
        return;
    };
    let dir = PathBuf::from(std::env::var(ROLE_DIR).expect("child needs a directory"));
    let cancel = Cancel::new();
    let verdict = match role.as_str() {
        // Ask for the lease and say what happened. A refusal while another
        // process holds it is CONTENTION, and the child says so in those words.
        "acquire" => match acquire(&dir, Purpose::Write, &cancel) {
            Ok(lease) => {
                let id = lease.id();
                lease.release().expect("child releases");
                format!("ACQUIRED pid={} generation={}", id.pid, id.generation)
            }
            Err(LeaseError::Busy) => format!("{CONTENDED} reason=Busy"),
            Err(error) => format!("REFUSED {error:?}"),
        },
        // Take the lease, then try to publish and count the publications.
        "acquire-and-publish" => match acquire(&dir, Purpose::Write, &cancel) {
            Ok(lease) => {
                let mut published = 0u32;
                let outcome = match lease.before_publish() {
                    Ok(permit) => {
                        published += 1;
                        match permit.committed() {
                            Ok(()) => "COMMITTED".to_string(),
                            Err(error) => format!("{error:?}"),
                        }
                    }
                    Err(error) => format!("{error:?}"),
                };
                format!("PUBLISHED count={published} outcome={outcome}")
            }
            Err(LeaseError::Busy) => format!("{CONTENDED} reason=Busy"),
            Err(error) => format!("REFUSED {error:?}"),
        },
        other => format!("UNKNOWN role {other}"),
    };
    let mut stdout = std::io::stdout();
    writeln!(stdout, "\nCHILD {verdict}").expect("child reports");
    stdout.flush().expect("flush");
}

/// Case 7 — two peers publish to one base: at most ONE publisher at each
/// moment, and the loser shows waiting/contended, not failure (REC07 s1-s2,
/// `12-recovery.md:11`: 별도 프로세스로 둘째 writer의 게시가 차단됨).
#[test]
fn case7_at_most_one_publisher_and_the_loser_is_contended_not_failed() {
    let root = fixture("case7");
    let cancel = Cancel::new();
    let held = acquire(&root, Purpose::Write, &cancel).expect("the first peer takes the lease");

    // A SECOND PROCESS, not a second call in this one.
    let line = child("acquire-and-publish", &root);
    assert!(
        line.contains(CONTENDED),
        "the second process must report contention, got: {line}"
    );
    assert!(
        line.contains("PUBLISHED count=0") || !line.contains("PUBLISHED"),
        "the second process must publish zero times, got: {line}"
    );
    assert!(
        !line.contains("ACQUIRED"),
        "two holders at one moment, got: {line}"
    );

    // The holder is undisturbed by the loser: contention is the loser's state,
    // not damage to the winner.
    let permit = held.before_publish().expect("the holder may still publish");
    permit
        .committed()
        .expect("the holder's publish is confirmed");

    held.release().expect("release");
    // Once released, the next process is the publisher — at most one at each
    // MOMENT, not one ever.
    let after = child("acquire", &root);
    assert!(
        after.contains("ACQUIRED"),
        "after the release the next process must be able to publish, got: {after}"
    );
}

/// Case 8 — the lease is lost just before publication: the old owner publishes
/// ZERO times (`writer.rs:376`, `assert_owned`), and a new owner re-plans from
/// the CURRENT base (REC07 s3).
#[test]
fn case8_a_lost_owner_publishes_zero_times_and_the_new_owner_replans() {
    let root = fixture("case8");
    let cancel = Cancel::new();
    let lease = acquire(&root, Purpose::Write, &cancel).expect("the old owner takes the lease");

    // The store directory this lease validated is replaced underneath it — the
    // alias the lease exists to catch. Nothing about this is a timeout.
    let moved = root.with_extension("moved");
    let _ = fs::remove_dir_all(&moved);
    fs::rename(&root, &moved).expect("move the validated directory away");
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&root)
        .expect("a different directory now answers to the name");

    let mut published = 0u32;
    match lease.before_publish() {
        Ok(_permit) => published += 1,
        Err(error) => assert!(
            matches!(error, LeaseError::OwnershipLost(_)),
            "a lost owner must be told it lost, got: {error:?}"
        ),
    }
    assert_eq!(published, 0, "옛 소유자의 게시 0");

    // And the loss is sticky: asking again is still a loss, never a recovery.
    assert!(matches!(
        lease.assert_owned(),
        Err(LeaseError::OwnershipLost(_))
    ));
    drop(lease);

    // The new owner plans from the base as it is NOW, in its own process.
    let line = child("acquire-and-publish", &root);
    assert!(
        line.contains("PUBLISHED count=1"),
        "the new owner must be able to publish from the current base, got: {line}"
    );
}

/// Case 9 — `PublishPermit::uncertain` (`writer.rs:469`): the answer is
/// uncertain, NEVER success. G06's question, not an answer.
#[test]
fn case9_an_uncertain_publish_is_never_reported_as_success() {
    let root = fixture("case9");
    let cancel = Cancel::new();
    let lease = acquire(&root, Purpose::Write, &cancel).expect("lease");

    let permit = lease.before_publish().expect("permit");
    let outcome = permit.uncertain();
    assert_eq!(outcome, LeaseError::CommitUncertain);
    assert_ne!(outcome, LeaseError::Busy);
    // Not a success and not a plain failure: an uncertain publish may well have
    // landed, and nothing here is allowed to claim otherwise.
    let as_result: Result<(), LeaseError> = Err(outcome);
    assert!(as_result.is_err());
    assert!(!matches!(as_result, Err(LeaseError::OwnershipLost(_))));

    lease.release().expect("release");
}

/// Case 10's Rust half: these cases are a PROTOCOL substitute and say so.
///
/// The labels are not merely declared here — they are read back out of the ONE
/// place the provisional names live, `PROVISIONAL` in
/// `runtime/harness/two-process/exchange.mjs`. If a name there is changed or
/// removed, this case fails rather than letting the two halves drift apart.
#[test]
fn case10_these_cases_are_labelled_a_protocol_substitute() {
    let table = Path::new(env!("CARGO_MANIFEST_DIR")).join("harness/two-process/exchange.mjs");
    let text = fs::read_to_string(&table).expect("the provisional-name table is readable");
    for expected in [
        &format!("kind: '{KIND}'"),
        &format!("contended: '{CONTENDED}'"),
        &format!("provesDeviceField: '{}'", "proves_device"),
    ] {
        assert!(
            text.contains(expected.as_str()),
            "the name table no longer carries {expected}: these cases must never be read \
             as a device test (proves_device is {PROVES_DEVICE})"
        );
    }

    // The README states the contract in words, and a reporter that drops either
    // field is refused by `report()` in `peer.mjs` (JS case 10).
    let readme = fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("harness/two-process/README.md"),
    )
    .expect("the labelling contract is readable");
    assert!(readme.contains("PROTOCOL TEST"));
    assert!(readme.contains("never a device test"));
    println!("kind={KIND} proves_device={PROVES_DEVICE} contended={CONTENDED}");
}
