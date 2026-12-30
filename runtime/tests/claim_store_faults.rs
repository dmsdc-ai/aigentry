//! Each `TableFault` at the moment it actually happens, with real IO.
//!
//! The policy owner's cases run `MemoryClaimTable`, which does no file IO and
//! is handed the fault it should report (`MemoryClaimTable::faulting`). So they
//! show that the five words travel correctly; they cannot show that a *disk*
//! raises the right one at the right moment, because nothing in them ever
//! touches a disk. That is this file.
//!
//! One case per variant, each driving the real `ClaimStore` against a real
//! directory under this process's `TMPDIR`:
//!
//! | variant | the moment |
//! | --- | --- |
//! | `NeverCreated` | a root that was never created, and a root with no table |
//! | `NotWritten` | the staging write or the rename does not complete |
//! | `LeaseLost` | another process holds the window and will not give it up |
//! | `Damaged` | bytes are there and do not parse |
//! | `UnsupportedOnPlatform` | the `cfg(not(unix))` half — **compile-shaped only, unmeasured here** |
//!
//! And one case over all five at once: none of them may read as an empty table
//! and none as a grant.
//!
//! Every identifier is a dummy label, every root is a fresh directory under
//! `TMPDIR`, nothing outside those roots is read or written, no network is
//! touched and no product binary is run.

#[cfg(unix)]
use std::collections::{BTreeMap, BTreeSet};
#[cfg(unix)]
use std::fs;
use std::path::Path;
#[cfg(unix)]
use std::path::PathBuf;

use aigentry_runtime::claim_store::{ClaimStore, StoreFault};
use aigentry_runtime::isolation::TableFault;

#[cfg(unix)]
use aigentry_runtime::isolation::{
    AdmitFault, Attempt, Children, ClaimTable, Exposure, Liveness, Observed, Platform, PortPlan,
    Resource, Separation, ServiceObservation, Surface,
};

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

#[cfg(unix)]
use aigentry_runtime::claim_store::{surface, FORMAT_TAG, LEASE_NAME, LOCK_NAME, TABLE_NAME};

// ── fixtures ──────────────────────────────────────────────────────────────

#[cfg(unix)]
fn all(separation: Separation) -> BTreeMap<Resource, Separation> {
    [
        Resource::Home,
        Resource::Prefix,
        Resource::Cache,
        Resource::Binary,
    ]
    .into_iter()
    .map(|r| (r, separation))
    .collect()
}

#[cfg(unix)]
fn steady_service() -> ServiceObservation {
    ServiceObservation {
        service: "svc-pre".to_string(),
        pid_before: Some(4242),
        pid_after: Some(4242),
        state_before: "running".to_string(),
        state_after: "running".to_string(),
    }
}

/// The adopted shape, as `isolation_env` builds it. Copied rather than shared
/// because that file is the policy owner's and is not edited here.
#[cfg(unix)]
fn clean_attempt() -> Attempt {
    Attempt {
        test_id: "h07-a".to_string(),
        platform: Platform {
            os: "disposable-os".to_string(),
            cpu: "arm64".to_string(),
        },
        surface: Surface::Cli,
        separation: all(Separation::DisposableOs),
        ports: PortPlan {
            requested: vec![40_101, 40_102],
            occupied: vec![],
            permitted: (40_000, 40_999),
            separation: Separation::DisposableOs,
        },
        exposure: Exposure::checked_clear(),
        services: Observed::Seen(vec![steady_service()]),
        claims: BTreeSet::from(["store-a".to_string()]),
        children: Children {
            owned: vec!["child-a1".to_string()],
            foreign: Observed::none_seen(),
        },
    }
}

#[cfg(unix)]
fn claimant(test_id: &str, claim: &str) -> Attempt {
    let mut attempt = clean_attempt();
    attempt.test_id = test_id.to_string();
    attempt.claims = BTreeSet::from([claim.to_string()]);
    attempt
}

/// A fresh installation root: `0700`, canonical, lease held, empty table in
/// place. The installation makes both; this module never does.
#[cfg(unix)]
fn installation(name: &str) -> PathBuf {
    let root = bare_root(name);
    fs::write(root.join(LEASE_NAME), b"dummy-lease\n").expect("fixture lease");
    fs::write(
        root.join(TABLE_NAME),
        format!("{FORMAT_TAG}\nwatermark 0\nrows 0\nend\n"),
    )
    .expect("fixture table");
    root
}

/// The root directory alone — right mode, right owner, and nothing in it.
#[cfg(unix)]
fn bare_root(name: &str) -> PathBuf {
    let root = std::env::temp_dir().join(format!("claim-store-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    fs::create_dir_all(&root).expect("fixture root");
    fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).expect("fixture mode");
    fs::canonicalize(&root).expect("fixture canonical")
}

#[cfg(unix)]
fn open(root: &Path) -> ClaimStore {
    ClaimStore::open(root).expect("a fresh installation root is readable")
}

// ── NeverCreated — nothing was ever created here ──────────────────────────

/// A root that does not exist, and a root with no table in it, are both
/// `NeverCreated`: nothing is wrong with the table, there is not one.
///
/// This is the row that caused the original failure — an operator sent
/// after a damaged file that never existed. The halves are separate on
/// purpose: a path that is not there at all, and a path that is there,
/// correctly made, and simply has no table yet.
#[cfg(unix)]
#[test]
fn an_absent_root_and_an_absent_table_are_never_created() {
    // (a) the root itself was never made.
    let missing = std::env::temp_dir().join(format!("claim-store-absent-{}", std::process::id()));
    let _ = fs::remove_dir_all(&missing);
    assert_eq!(
        ClaimStore::open(&missing).err(),
        Some(StoreFault::Table(TableFault::NeverCreated)),
        "a root that is not there is not a damaged table"
    );

    // (b) the root is there and right, and holds no lease and no table. The
    // installation creates both; this module never does, so their absence is
    // the same statement: nothing was created here.
    let bare = bare_root("bare");
    assert_eq!(
        ClaimStore::open(&bare).err(),
        Some(StoreFault::Table(TableFault::NeverCreated)),
        "a root with no lease has no table either"
    );

    // (c) the lease is there, the table is not. The store opens — the lease is
    // what `open` checks — and the read that follows is the one that finds no
    // table. Still `NeverCreated`, and still not an empty table.
    let partial = bare_root("partial");
    fs::write(partial.join(LEASE_NAME), b"dummy-lease\n").expect("fixture lease");
    let mut table = open(&partial);
    assert_eq!(
        table.claims().err(),
        Some(TableFault::NeverCreated),
        "a missing table file is not an empty table"
    );
    assert_eq!(
        table.admit_and_record(&claimant("n-one", "store-n")),
        Err(AdmitFault::Table(TableFault::NeverCreated)),
        "and nothing may be granted against a table that is not there"
    );
}

// ── Damaged — bytes are there, and they are not a table ───────────────────

/// `Damaged` is the *other* answer, and the distinction is the whole point:
/// something is there, it was read, and it is not a table.
///
/// Each body below is a different way of being not-a-table, and every one of
/// them has to be `Damaged` rather than `NeverCreated` — the file exists — and
/// rather than an empty table, which is the failure that adopts what somebody
/// else holds.
#[cfg(unix)]
#[test]
fn bytes_that_do_not_parse_are_damaged() {
    let bodies: Vec<(&str, Vec<u8>)> = vec![
        ("empty file", Vec::new()),
        ("foreign text", b"not a claim table at all\n".to_vec()),
        ("not utf-8", vec![0xff, 0xfe, 0xfd]),
        (
            "right tag, cut mid-table",
            format!("{FORMAT_TAG}\nwatermark 3\nrows 2\nc store-d t-d\n").into_bytes(),
        ),
        (
            "right tag, trailing byte",
            format!("{FORMAT_TAG}\nwatermark 0\nrows 0\nend\nx\n").into_bytes(),
        ),
        (
            "grant above the watermark",
            format!("{FORMAT_TAG}\nwatermark 1\nrows 1\ng t-d 9\nend\n").into_bytes(),
        ),
        (
            "row label outside the alphabet",
            format!("{FORMAT_TAG}\nwatermark 1\nrows 1\nc store/d t-d\nend\n").into_bytes(),
        ),
    ];

    for (what, body) in bodies {
        let root = installation("damaged");
        fs::write(root.join(TABLE_NAME), &body).expect("fixture body");
        let mut table = open(&root);
        assert_eq!(
            table.claims().err(),
            Some(TableFault::Damaged),
            "{what}: a file that is there and does not parse is damaged"
        );
        assert_eq!(
            table.admit_and_record(&claimant("d-one", "store-d")),
            Err(AdmitFault::Table(TableFault::Damaged)),
            "{what}: and no grant comes out of it"
        );
    }
}

// ── NotWritten — the write did not complete ───────────────────────────────

/// A write that cannot complete is `NotWritten`, and the table that was there
/// before is untouched.
///
/// Made to fail for real, not simulated: a **directory** is put at the exact
/// staging path the next publication will use, so the staging `open` fails
/// with `EISDIR` inside `publish`. Nothing else about the root changes — the
/// mode, the owner, the `(dev, ino)` and the lease are all still what `open`
/// recorded, so this is the publication failing and not the root going bad.
///
/// The staging name is `claims.table.staging.<pid>.<watermark>`, and the
/// watermark it uses is the one being published: `1` for the first admission
/// against an empty table, and the unchanged mark for a release.
#[cfg(unix)]
#[test]
fn a_publication_that_cannot_complete_is_not_written() {
    // (a) an admission. The table is empty, so the grant being published is 1.
    let root = installation("notwritten");
    fs::create_dir(root.join(format!("{TABLE_NAME}.staging.{}.1", std::process::id())))
        .expect("fixture staging block");
    let mut table = open(&root);
    assert_eq!(
        table.admit_and_record(&claimant("w-one", "store-w")),
        Err(AdmitFault::Table(TableFault::NotWritten)),
        "the stage did not complete, so this attempt is not recorded"
    );
    // And the table that was there before is still whole and still empty —
    // `NotWritten` says *this* attempt is not recorded, not that the table is
    // gone.
    assert_eq!(
        open(&root).claims(),
        Ok(BTreeMap::new()),
        "a failed publication leaves the previous table readable"
    );

    // (b) an expiry, which publishes too. A holder is admitted first, with the
    // staging path clear, and the block goes in afterwards.
    let root = installation("notwritten-expire");
    let mut table = open(&root);
    table
        .admit_and_record(&claimant("w-two", "store-w2"))
        .expect("the first admission publishes normally");
    // The expiry rewrites the table at the same mark, so that is the name.
    fs::create_dir(root.join(format!("{TABLE_NAME}.staging.{}.1", std::process::id())))
        .expect("fixture staging block");
    assert_eq!(
        aigentry_runtime::isolation::expire(
            &mut table,
            "w-two",
            Liveness::DeadDeclaredByLivenessOwner,
        ),
        Err(TableFault::NotWritten),
        "an expiry that cannot be written is not written"
    );
    // The claim is therefore still held: a failed expiry that read as done
    // would free a claim nobody dropped.
    assert_eq!(
        open(&root).claims().expect("readable")["store-w2"],
        "w-two",
        "a failed expiry drops nothing"
    );
}

// ── LeaseLost — the exclusive window was lost or not taken ────────────────

/// A window another holder will not give up is `LeaseLost`, and so is a lease
/// that disappears under a run that already had one.
///
/// The lock is taken for real, with a second open file description on the same
/// `claims.lock` — which is what another tenant would look like, because the
/// lock is advisory and per open file description. `Window::take` then waits
/// its full `WINDOW_WAIT` and gives up, which is why this case takes seconds
/// rather than milliseconds.
#[cfg(unix)]
#[test]
fn a_window_that_cannot_be_taken_is_lease_lost() {
    let root = installation("leaselost");
    let mut table = open(&root);

    // Somebody else is in the window and stays there.
    let wedge = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(root.join(LOCK_NAME))
        .expect("fixture lock file");
    wedge.lock().expect("fixture holds the window");

    assert_eq!(
        table.claims().err(),
        Some(TableFault::LeaseLost),
        "a window that cannot be taken is not a damaged table"
    );
    assert_eq!(
        table.admit_and_record(&claimant("l-one", "store-l")),
        Err(AdmitFault::Table(TableFault::LeaseLost)),
        "and no grant is handed out without the window"
    );
    drop(wedge);

    // With the window free again the same store works, which is what makes the
    // answer above a lost window and not a broken root.
    assert_eq!(
        table.claims(),
        Ok(BTreeMap::new()),
        "the window was the only thing wrong"
    );

    // The installation's own lease, removed under a run that already opened
    // the root. `open` treats an absent lease as `NeverCreated` — nothing was
    // created here — but a lease that was there and went away mid-run is the
    // exclusivity this tenant was relying on being taken from it.
    fs::remove_file(root.join(LEASE_NAME)).expect("fixture lease removal");
    assert_eq!(
        table.claims().err(),
        Some(TableFault::LeaseLost),
        "a lease that vanishes under a tenant is a lost lease"
    );
}

// ── UnsupportedOnPlatform — there is no table here at all ─────────────────

/// The `cfg(not(unix))` half: every method answers `UnsupportedOnPlatform`.
///
/// **UNMEASURED HERE, and compile-shaped only.** This machine has one target
/// in its sysroot (`aarch64-apple-darwin`) and nothing may be installed, so
/// the non-unix half of `claim_store` is *not built* by any run in this
/// report. What follows is therefore two different things, and only the first
/// is evidence:
///
/// 1. On unix, a source scan of the `cfg(not(unix))` half — the same method
///    `windows_build_gate.rs` uses, for the same reason — which fails if that
///    half answers anything but `UnsupportedOnPlatform`, or if it answers an
///    empty table or a grant.
/// 2. On a non-unix target, the real assertions, compiled and run. Whether
///    they pass is settled by the hosted Windows runner, not here.
///
/// This is the row that matters most: it is the one that used to say
/// `Unreadable` and send an operator after a damaged file on a platform that
/// never had a file.
#[test]
fn the_non_unix_half_is_unsupported_on_platform_and_never_empty() {
    #[cfg(not(unix))]
    {
        let root = Path::new("C:\\dummy\\claim-store");
        assert_eq!(
            ClaimStore::open(root).err(),
            Some(StoreFault::Table(TableFault::UnsupportedOnPlatform)),
            "there is no claim table on this platform to open"
        );
    }

    #[cfg(unix)]
    {
        let source =
            fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("src/claim_store.rs"))
                .expect("the module this file is about");

        // Every `cfg(not(unix))` block in the module, by the shape the module
        // is written in: the attribute, then a braced block or a fn body.
        //
        // One `cfg(not(unix))` in this module sits on a struct *field* — the
        // `Infallible` placeholder that keeps the win32 `ClaimStore` from
        // having unused fields. A field answers nothing, so it is not one of
        // the blocks this case is about; it is recognised by its first line
        // being `name: Type,` and skipped rather than ignored silently.
        let halves: Vec<&str> = source
            .split("#[cfg(not(unix))]")
            .skip(1)
            .filter(|half| {
                let first = half.trim_start().lines().next().unwrap_or("").trim();
                !(first.ends_with(',') && first.contains(':'))
            })
            .collect();
        assert!(
            halves.len() >= 5,
            "expected the win32 half to answer for `open` and the four trait \
             methods; found {} `cfg(not(unix))` blocks",
            halves.len()
        );
        for half in &halves {
            let body: String = half.chars().take(400).collect();
            assert!(
                body.contains("UnsupportedOnPlatform"),
                "a `cfg(not(unix))` block does not answer \
                 UnsupportedOnPlatform:\n{body}"
            );
            for forbidden in [
                "Unreadable",
                "NeverCreated",
                "Damaged",
                "NotWritten",
                "LeaseLost",
            ] {
                assert!(
                    !body.contains(forbidden),
                    "the win32 half still answers {forbidden}, which sends an \
                     operator after a file that never existed:\n{body}"
                );
            }
        }
        // The old single fault is gone, so no *code* site may
        // still name it. The module's own history note may — explaining what
        // the five words replaced is worth more than the absence of a string.
        let code: String = source
            .lines()
            .filter(|line| {
                let t = line.trim_start();
                !t.starts_with("//!") && !t.starts_with("///") && !t.starts_with("//")
            })
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            !code.contains("Unreadable"),
            "the old single fault is gone; no code site may still name it"
        );
    }
}

// ── all five at once — never an empty table, never a grant ────────────────

/// **None of them may read as an empty table, and none as a grant.**
///
/// One case across every variant this machine can reach, because the property
/// is about the set and not about any one member. A per-variant case can be
/// made to pass while the set still has a hole in it — that is exactly how the
/// original `Unreadable` behaved correctly on four paths and wrongly on the
/// fifth.
///
/// `UnsupportedOnPlatform` is absent from the loop for the reason the case
/// above states: its half is not built here. The source scan there covers the
/// same two properties for it.
/// The fault a breakage owes, and what to do to a fresh root to cause it.
#[cfg(unix)]
type Breakage = (TableFault, Box<dyn Fn(&Path)>);

#[cfg(unix)]
#[test]
fn no_fault_ever_reads_as_an_empty_table_or_as_a_grant() {
    let breakages: Vec<Breakage> = vec![
        (
            TableFault::NeverCreated,
            Box::new(|root: &Path| {
                fs::remove_file(root.join(TABLE_NAME)).expect("remove the table");
            }),
        ),
        (
            TableFault::Damaged,
            Box::new(|root: &Path| {
                fs::write(root.join(TABLE_NAME), b"not a table\n").expect("damage the table");
            }),
        ),
        (
            TableFault::NotWritten,
            Box::new(|root: &Path| {
                fs::create_dir(root.join(format!("{TABLE_NAME}.staging.{}.1", std::process::id())))
                    .expect("block the staging path");
            }),
        ),
        (
            TableFault::LeaseLost,
            Box::new(|root: &Path| {
                fs::remove_file(root.join(LEASE_NAME)).expect("remove the lease");
            }),
        ),
    ];

    for (expected, break_it) in breakages {
        let name = format!("never-empty-{}", expected.name());
        let root = installation(&name);
        // Opened while the root is still whole, so the fault is reached by the
        // operation and not by `open` — every variant has to behave on a store
        // somebody is already holding.
        let mut table = open(&root);
        break_it(&root);

        // Not an empty table — for the faults a *read* can reach.
        //
        // `NotWritten` is deliberately not one of them, and the first draft of
        // this case had it wrong: blocking the staging path stops the
        // publication and nothing else, so `claims()` reads the previous
        // table and correctly answers `Ok({})`. That is the right answer. The
        // variant's own meaning says so — "what was there before may be whole;
        // *this attempt* is not recorded" — and a read that faulted because a
        // write would have failed would be the module inventing a problem.
        // `NotWritten`'s never-empty-and-never-a-grant obligation is carried
        // entirely by the write below.
        if expected != TableFault::NotWritten {
            let read = table.claims();
            assert_eq!(
                read,
                Err(expected),
                "{}: wrong fault from claims()",
                expected.name()
            );
            assert!(
                read.is_err(),
                "{}: a fault read as a table",
                expected.name()
            );
        }

        // Not a grant. `admit_and_record` now returns the published grant
        // itself, so "not a grant" is literally "not an `Ok(u64)`" — there is
        // no receipt left to inspect.
        let admitted = table.admit_and_record(&claimant("z-one", "store-z"));
        assert_eq!(
            admitted,
            Err(AdmitFault::Table(expected)),
            "{}: wrong fault from admit_and_record()",
            expected.name()
        );
        assert!(
            admitted.is_err(),
            "{}: a fault read as a grant",
            expected.name()
        );

        // And nothing was recorded by the attempt that faulted. Repairing the
        // one thing that was broken has to give back the table as it was.
        if expected != TableFault::LeaseLost {
            continue;
        }
        fs::write(root.join(LEASE_NAME), b"dummy-lease\n").expect("restore the lease");
        assert_eq!(
            open(&root).claims(),
            Ok(BTreeMap::new()),
            "the faulting attempt recorded nothing"
        );
    }
}

// ── a bad request is not a table fault ────────────────────────────────────

/// An attempt whose test id or claim is not a label is refused **as a
/// request**, and never by accusing the table.
///
/// Every `TableFault` says something about the storage: it was never created,
/// it is damaged, the window was lost, the write did not land, the platform
/// has none. A caller that sent an id with a slash in it has not made any of
/// those true. The table is fine, and answering with any of the five sends an
/// operator to look at a file that has nothing wrong with it.
///
/// The vocabulary's word for this is `AdmitFault::IdNotALabel`, and it does
/// not name which field was wrong. What this case pins is not the name but
/// the property — **whatever it is, it is not a `TableFault`** — which is why
/// it survived the rename it was written to survive.
#[cfg(unix)]
#[test]
fn an_attempt_that_is_not_a_label_is_refused_as_a_request() {
    let root = installation("malformed");
    let mut table = open(&root);

    let bad_id = claimant("not a label/../etc", "store-ok");
    let bad_claim = claimant("m-ok", "store/../../etc/passwd");

    for (what, attempt) in [("the test id", bad_id), ("the claim", bad_claim)] {
        let answer = table.admit_and_record(&attempt);
        assert!(
            !matches!(answer, Err(AdmitFault::Table(_))),
            "{what}: a malformed request accused the table — {answer:?}"
        );
        assert_eq!(
            answer,
            Err(AdmitFault::IdNotALabel),
            "{what}: refused by the wrong name"
        );
    }

    // And the table really is fine: it still reads, and still admits.
    assert_eq!(table.claims(), Ok(BTreeMap::new()));
    assert!(
        table
            .admit_and_record(&claimant("m-ok", "store-ok"))
            .is_ok(),
        "a refused request left the table unusable"
    );
}

// ── two outcomes that are none of the five ───────────────────────────────

/// A read that fails for a reason that is neither absence nor content, and a
/// path that is not the table at all, each get their **own** outcome.
///
/// Neither fits any of the five. A table whose bytes cannot be fetched —
/// `EACCES`, `EIO` — is not "never created": something is there. It is not
/// "damaged" either: nothing was read, so nothing can be said about the
/// content, and calling it damaged sends an operator to recover a file that
/// may be perfectly whole. A symlink where the table should be is a third
/// thing again: the path is occupied by something this store refuses to
/// follow, which is a statement about the *path*, not about a table.
///
/// Folding either into one of the five is what this case exists to stop. The
/// two interim names are `StoreFault::ReadFailed` and
/// `StoreFault::NotTheTable`; the final names belong to the owner of the
/// fault vocabulary. The property pinned here is that they are **distinct
/// from each other and from all five**, so it survives the rename.
#[cfg(unix)]
#[test]
fn a_read_that_fails_and_a_path_that_is_not_the_table_are_neither_absent_nor_damaged() {
    // (a) the bytes are there and cannot be fetched.
    //
    // **Which branch this reaches, stated.** A mode of `0o000` does not stop
    // `symlink_metadata`: stat needs search permission on the directory, not
    // read permission on the file. So this exercises the `fs::read` branch,
    // and the *stat* branch of the same function is **not reached by any case
    // in this file** — provoking an `EACCES` there means taking search
    // permission off the root, and that trips the root's identity re-check
    // first, which is a different and earlier answer. The branch is one line
    // and is written the same way; that it is unexercised is a real gap and
    // is recorded as one rather than implied by a passing case.
    let root = installation("unfetchable");
    fs::set_permissions(root.join(TABLE_NAME), fs::Permissions::from_mode(0o000))
        .expect("fixture unreadable table");
    let table = open(&root);
    let fault = table
        .read_claims()
        .expect_err("an unfetchable table faults");
    assert_eq!(
        fault,
        StoreFault::PermissionDenied,
        "a table this process may not open got the wrong outcome"
    );
    assert!(
        !matches!(fault, StoreFault::Table(_)),
        "a failed read was folded into one of the five"
    );
    // Restored, so the fixture leaves nothing behind that another case trips on.
    fs::set_permissions(root.join(TABLE_NAME), fs::Permissions::from_mode(0o600)).expect("restore");

    // (b) the table's path is a symlink, which this store will not follow.
    let root = installation("symlinked");
    let decoy = root.join("decoy");
    fs::write(&decoy, format!("{FORMAT_TAG}\nwatermark 0\nrows 0\nend\n")).expect("decoy");
    fs::remove_file(root.join(TABLE_NAME)).expect("untable");
    std::os::unix::fs::symlink(&decoy, root.join(TABLE_NAME)).expect("symlink");
    let table = open(&root);
    let fault = table.read_claims().expect_err("a symlinked table faults");
    assert_eq!(
        fault,
        StoreFault::NotTheTable,
        "a path that is not the table got the wrong outcome"
    );
    assert!(
        !matches!(fault, StoreFault::Table(_)),
        "the symlink guard was folded into one of the five"
    );
    // The decoy is readable and says the table is empty. That it is never
    // read is the whole point of refusing to follow the link.
    assert_eq!(
        fs::read_to_string(&decoy)
            .expect("decoy readable")
            .lines()
            .count(),
        4
    );
}

/// The two outcomes above, and the five, are five-plus-two distinct answers —
/// not seven names for the same thing.
///
/// Stated as its own case because the failure being guarded against is a
/// later edit quietly mapping one onto another: each collapse is individually
/// plausible and the set is what matters.
#[cfg(unix)]
#[test]
fn every_outcome_this_store_can_give_is_distinct() {
    let all = [
        StoreFault::Table(TableFault::NeverCreated),
        StoreFault::Table(TableFault::Damaged),
        StoreFault::Table(TableFault::LeaseLost),
        StoreFault::Table(TableFault::NotWritten),
        StoreFault::Table(TableFault::UnsupportedOnPlatform),
        StoreFault::PermissionDenied,
        StoreFault::StorageFailed,
        StoreFault::NotTheTable,
    ];
    for (i, one) in all.iter().enumerate() {
        for (j, other) in all.iter().enumerate() {
            assert_eq!(
                i == j,
                one == other,
                "{one:?} and {other:?} are the same answer"
            );
        }
    }
    // And every one of them has its own word, so an operator reading a log
    // can tell them apart too.
    let mut names: Vec<&str> = all.iter().map(|f| f.name()).collect();
    names.sort_unstable();
    let distinct = names.len();
    names.dedup();
    assert_eq!(
        names.len(),
        distinct,
        "two outcomes share one word: {names:?}"
    );
}

// ── what the trait's callers are told, now the vocabulary can say it ──────

/// A read that was refused is not a table known to be wrong.
///
/// One word for both sends every caller to recover a file that is intact,
/// and the operator's errands are opposite: whose identity the runner has,
/// versus repair the contents. The vocabulary distinguishes them, so the
/// store must stop flattening them.
#[cfg(unix)]
#[test]
fn a_read_this_process_may_not_make_is_permission_denied_and_not_damage() {
    let root = installation("eacces-surface");
    let table = open(&root);
    let file = root.join(TABLE_NAME);
    fs::set_permissions(&file, fs::Permissions::from_mode(0o000)).expect("fixture mode");

    let answer = table.claims();
    // Restore before asserting, so a failure does not leave an unreadable
    // fixture behind for the next case in this binary.
    fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).expect("fixture restore");

    assert_eq!(answer, Err(TableFault::PermissionDenied), "a refused read");
    assert_ne!(
        answer,
        Err(TableFault::Damaged),
        "a file nobody could open was reported as a file known to be wrong"
    );
}

/// Something that is not the table at the table's path is a question about
/// the path, not about any table's contents: nothing was read, so nothing
/// may be said about what is in it.
#[cfg(unix)]
#[test]
fn a_redirection_at_the_tables_path_is_not_trusted_and_not_damage() {
    let root = installation("symlink-surface");
    let file = root.join(TABLE_NAME);
    fs::remove_file(&file).expect("fixture clear");
    std::os::unix::fs::symlink(root.join("elsewhere"), &file).expect("fixture symlink");
    let table = open(&root);

    assert_eq!(table.claims(), Err(TableFault::PathNotTrusted));
    assert_ne!(
        table.claims(),
        Err(TableFault::Damaged),
        "a path that was never followed was reported as contents known to be wrong"
    );
}

/// Storage that failed mid-call leaves the contents **unknown**, not
/// known-bad, and the errand is the device rather than the file.
///
/// Unlike the two above this one is not provoked through the filesystem:
/// no ordinary offline operation here makes a read fail for a reason that
/// is neither absence, nor permission, nor an untrusted path. So the
/// mapping is pinned where it lives, and the gap is stated rather than
/// papered over with a fixture that proves something else.
#[cfg(unix)]
#[test]
fn storage_that_failed_says_so_and_does_not_borrow_the_word_for_damage() {
    assert_eq!(
        surface(StoreFault::StorageFailed),
        TableFault::StorageFailed
    );
    assert_ne!(surface(StoreFault::StorageFailed), TableFault::Damaged);
}

/// Every outcome the store can have keeps its own word on the way out.
///
/// The flattening this replaces was invisible at each call site and only
/// legible in one place, which is why the mapping is one function and why
/// this case reads it whole: no two distinct outcomes may leave through the
/// same word.
#[cfg(unix)]
#[test]
fn no_two_store_outcomes_leave_through_one_word() {
    let pairs = [
        (StoreFault::PermissionDenied, TableFault::PermissionDenied),
        (StoreFault::StorageFailed, TableFault::StorageFailed),
        (StoreFault::NotTheTable, TableFault::PathNotTrusted),
        (
            StoreFault::Table(TableFault::NeverCreated),
            TableFault::NeverCreated,
        ),
        (StoreFault::Table(TableFault::Damaged), TableFault::Damaged),
        (
            StoreFault::Table(TableFault::LeaseLost),
            TableFault::LeaseLost,
        ),
        (
            StoreFault::Table(TableFault::NotWritten),
            TableFault::NotWritten,
        ),
    ];
    let mut seen = BTreeSet::new();
    for (store_fault, expected) in pairs {
        assert_eq!(surface(store_fault), expected, "{store_fault:?}");
        assert!(
            seen.insert(surface(store_fault)),
            "{store_fault:?} shares a word"
        );
    }
}
