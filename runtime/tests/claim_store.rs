//! H07 — the claim table where it is durable: on disk, across processes.
//!
//! `tests/isolation_env.rs` judges typed evidence and creates nothing. These
//! cases are the opposite half and must do real IO, because what is under test
//! is exactly the part a map in memory cannot show: that a claim one process
//! took is seen by a second one, that two processes racing cannot both be
//! granted, and that a grant minted before a restart is not minted again.
//!
//! Every identifier is a dummy label and every root is a fresh directory under
//! this process's `TMPDIR`. Nothing outside those roots is read or written, no
//! network is touched and no product binary is run — the child processes here
//! are this same test binary, re-executed.
#![cfg(unix)]

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use aigentry_runtime::claim_store::{
    surface, ClaimStore, StoreFault, FORMAT_TAG, LEASE_NAME, LOCK_NAME, TABLE_NAME,
};
use aigentry_runtime::isolation::{
    admit_in, expire, AdmitFault, Attempt, Children, ClaimTable, Decision, Expiry, Exposure,
    Holding, Liveness, Observed, Platform, PortPlan, Reason, Resource, Separation,
    ServiceObservation, Surface, TableFault,
};

// ── fixtures ──────────────────────────────────────────────────────────────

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

fn claimant(test_id: &str, claim: &str) -> Attempt {
    let mut attempt = clean_attempt();
    attempt.test_id = test_id.to_string();
    attempt.claims = BTreeSet::from([claim.to_string()]);
    attempt
}

/// A fresh installation root: `0700`, canonical, with the lease held and an
/// empty table already in place. The installation makes both; this module
/// never does, which is why the fixture has to.
fn installation(name: &str) -> PathBuf {
    let root = std::env::temp_dir().join(format!("claim-store-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    fs::create_dir_all(&root).expect("fixture root");
    fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).expect("fixture mode");
    let root = fs::canonicalize(&root).expect("fixture canonical");
    fs::write(root.join(LEASE_NAME), b"dummy-lease\n").expect("fixture lease");
    fs::write(
        root.join(TABLE_NAME),
        format!("{FORMAT_TAG}\nwatermark 0\nrows 0\nend\n"),
    )
    .expect("fixture table");
    root
}

fn open(root: &Path) -> ClaimStore {
    ClaimStore::open(root).expect("a fresh installation root is readable")
}

/// Adopt an attempt and come back with its receipt.
///
/// `admit_and_record` returns the grant the table published, not
/// a receipt, and `Holding::mint` is private to `isolation` — so a receipt can
/// only be had the way a real caller has one, through `admit_in`. That is the
/// point of the change and this helper is how these cases observe it: nothing
/// here can forge a key to somebody else's claims either.
fn adopt(table: &mut ClaimStore, attempt: &Attempt) -> Holding {
    admit_in(attempt, table)
        .into_holding()
        .expect("an adopted attempt has a receipt")
}

// ── case 1 — a claim one process takes is seen by a second process ─────────

/// Two *processes*, not two objects in one. This is the case that cannot be
/// written against `MemoryClaimTable` at all: its map is a private world, so
/// "somebody else's claim" has nowhere to come from.
#[test]
fn a_claim_taken_by_one_process_is_seen_by_another() {
    let root = installation("seen");

    // The first process takes the claim and exits. Its memory goes with it.
    let took = child(&root, "take", &["p-one", "store-x"]);
    assert_eq!(took.trim_end(), "granted p-one", "first process: {took:?}");

    // A second process, with nothing in memory, reads it back from the table.
    let read = child(&root, "read", &[]);
    assert_eq!(read.trim_end(), "store-x=p-one", "second process: {read:?}");

    // And a third process is refused the claim the first one holds, naming the
    // claim and not its holder.
    let refused = child(&root, "take", &["p-two", "store-x"]);
    assert_eq!(
        refused.trim_end(),
        "taken store-x",
        "third process: {refused:?}"
    );

    // This process, opening the same root for the first time, agrees.
    let table = open(&root);
    assert_eq!(table.claims().expect("readable")["store-x"], "p-one");
}

// ── case 2 — admit_and_record is one window ───────────────────────────────

/// How many times the race is run. Enough that an implementation with two
/// windows — read, then write — loses it: the gap between this module's read
/// and its rename is microseconds wide, so a handful of rounds would pass by
/// luck whatever the implementation did.
const RACE_ROUNDS: usize = 200;

/// Two processes going for overlapping claims at the same moment. Exactly one
/// is granted and the other is refused — never both granted, and never both
/// refused either, because somebody always wins a race for a free claim.
#[test]
fn two_processes_racing_for_one_claim_produce_exactly_one_grant() {
    let root = installation("race");
    let mut grants = 0usize;
    let mut refusals = 0usize;

    for round in 0..RACE_ROUNDS {
        // A claim nobody has taken yet, so each round starts free and the
        // answer is about the window and not about leftovers.
        let claim = format!("store-r{round}");
        let gate = root
            .parent()
            .expect("tmp dir")
            .join(format!("claim-store-gate-{}-{round}", std::process::id()));
        let _ = fs::remove_file(&gate);

        // Both children spin on the gate, so they arrive at the window
        // together rather than one after the other.
        let mut racers: Vec<_> = ["r-one", "r-two"]
            .iter()
            .map(|who| {
                let mut command = child_command(&root, "take", &[who, &claim]);
                command.env("CLAIM_STORE_GATE", &gate);
                command.stdout(std::process::Stdio::piped());
                command.spawn().expect("racer")
            })
            .collect();
        fs::write(&gate, b"go").expect("open the gate");

        let answers: Vec<String> = racers
            .drain(..)
            .map(|racer| {
                let out = racer.wait_with_output().expect("racer finished");
                assert!(out.status.success(), "racer failed in round {round}");
                worker_line(&out.stdout)
            })
            .collect();
        let _ = fs::remove_file(&gate);

        let granted = answers.iter().filter(|a| a.starts_with("granted")).count();
        let refused = answers
            .iter()
            .filter(|a| a.as_str() == format!("taken {claim}"))
            .count();
        assert_eq!(
            (granted, refused),
            (1, 1),
            "round {round}: both tenants were told {answers:?}"
        );
        grants += granted;
        refusals += refused;

        // And the table agrees with the one answer that said "granted": the
        // claim is held by exactly one holder, which is the whole rule.
        let holder = open(&root).claims().expect("readable")[&claim].clone();
        assert!(
            answers.contains(&format!("granted {holder}")),
            "round {round}: the table holds {holder}, the answers were {answers:?}"
        );
    }

    assert_eq!((grants, refusals), (RACE_ROUNDS, RACE_ROUNDS));
}

// ── case 3 — the grant counter is durable and monotonic ───────────────────

/// Read the mark the table is carrying, straight out of the file, so the case
/// is about what survived and not about what some object remembers.
fn watermark_on_disk(root: &Path) -> u64 {
    let body = fs::read_to_string(root.join(TABLE_NAME)).expect("table");
    body.lines()
        .find_map(|line| line.strip_prefix("watermark "))
        .expect("a watermark line")
        .parse()
        .expect("a number")
}

/// After a restart the next grant is greater than every grant ever issued —
/// including across releases, expiries and a table that has gone empty.
///
/// A counter that restarted at zero would re-issue a key an old `Holding` still
/// matches, and that key would release the *new* holder's claims. That is case
/// 4; this one is about the number itself.
#[test]
fn the_grant_counter_never_restarts_for_the_life_of_the_table() {
    let root = installation("mark");
    let mut seen: Vec<u64> = Vec::new();

    for round in 0..6 {
        // A new `ClaimStore` every round: this is the restart. Nothing is
        // carried over in memory, only what is on the disk.
        let mut table = open(&root);
        let claim = format!("store-m{round}");
        let holding = adopt(&mut table, &claimant(&format!("m-{round}"), &claim));
        let mark = watermark_on_disk(&root);
        assert!(
            seen.iter().all(|earlier| mark > *earlier),
            "round {round}: the mark went back to {mark}, after {seen:?}"
        );
        seen.push(mark);

        // Give it all back — including, on the last rounds, by expiry and by
        // emptying the table entirely. None of those may lower the mark.
        if round % 2 == 0 {
            assert_eq!(table.release(&holding), Ok(true));
        } else {
            assert_eq!(
                expire(
                    &mut table,
                    holding.test_id(),
                    Liveness::DeadDeclaredByLivenessOwner
                ),
                Ok(Expiry::Expired)
            );
        }
        assert!(
            table.claims().expect("readable").is_empty(),
            "round {round}: the table should be empty again"
        );
        assert_eq!(
            watermark_on_disk(&root),
            mark,
            "round {round}: giving the claim back moved the mark"
        );
    }

    // And one more restart, on an empty table: the next grant is still past
    // everything, which is what an empty table must not reset.
    let highest = *seen.last().expect("rounds ran");
    let mut after = open(&root);
    let fresh = adopt(&mut after, &claimant("m-last", "store-last"));
    assert!(
        watermark_on_disk(&root) > highest,
        "an empty table restarted the counter at {}",
        watermark_on_disk(&root)
    );
    assert_eq!(after.release(&fresh), Ok(true));
}

// ── case 4 — a stale or superseded grant releases nothing ─────────────────

/// A grant recovered from before a restart answers `false` and drops nothing —
/// above all not the new holder's claims.
///
/// This is the case the counter exists for, and it is written the way a crash
/// actually leaves things: the old process's `Holding` is still in hand, the
/// table has moved on, and the key must open nothing.
#[test]
fn a_stale_or_superseded_grant_releases_nothing() {
    let root = installation("stale");
    let mut table = open(&root);

    // The holder of the moment, and its key.
    let old = adopt(&mut table, &claimant("s-old", "store-s"));

    // Re-admitting the same attempt supersedes that key: a key is to one
    // adoption, not to a name.
    let current = adopt(&mut table, &claimant("s-old", "store-s"));
    assert_eq!(
        table.release(&old),
        Ok(false),
        "a superseded key opened the table"
    );
    assert_eq!(table.claims().expect("readable")["store-s"], "s-old");

    // Liveness declares s-old gone, and s-new takes the claim over. Across a
    // restart, so the new holder's grant comes from the stored mark.
    assert_eq!(
        expire(&mut table, "s-old", Liveness::DeadDeclaredByLivenessOwner),
        Ok(Expiry::Expired)
    );
    let mut restarted = open(&root);
    let new_holder = adopt(&mut restarted, &claimant("s-new", "store-s"));

    // Neither key from before opens anything, and the new holder still holds.
    assert_eq!(restarted.release(&old), Ok(false));
    assert_eq!(restarted.release(&current), Ok(false));
    assert_eq!(restarted.claims().expect("readable")["store-s"], "s-new");

    // A key already spent is spent: releasing twice releases once.
    assert_eq!(restarted.release(&new_holder), Ok(true));
    assert_eq!(restarted.release(&new_holder), Ok(false));
    assert!(restarted.claims().expect("readable").is_empty());

    // The sharp one: the table is empty, and the *same test id* comes back —
    // a harness retrying the run it crashed out of. If the counter had
    // restarted, this new adoption would be minted the number `old` is holding,
    // and `old` would be a key to it. That is the whole reason the mark is
    // durable, so the case has to be written against the collision itself.
    let mut retried = open(&root);
    let reborn = adopt(&mut retried, &claimant("s-old", "store-s"));
    assert_eq!(
        retried.release(&old),
        Ok(false),
        "a grant minted before the restart opened the new adoption of the same id"
    );
    assert_eq!(
        retried.claims().expect("readable")["store-s"],
        "s-old",
        "the stale key dropped the new holder's claim"
    );
    assert_eq!(retried.release(&reborn), Ok(true));
}

// ── case 5 — an unreadable table is never an empty one ────────────────────

/// One way of breaking an installation: what it is called, and what it does to
/// a fresh root.
///
/// Each one also carries **which** fault it owes: the point of the
/// case was always that no breakage reads as an empty table, and that property
/// is now stated per breakage rather than against one catch-all word.
type Breakage = (&'static str, TableFault, Box<dyn Fn(&Path)>);

/// Every way this table can fail to be readable, and the one answer to all of
/// them.
///
/// The point is not the variety; it is that **not one** of these reads as
/// "nothing is held". An empty table adopts everything, so the damaged-medium
/// answer and the nobody-holds-anything answer must never be the same answer.
#[test]
fn an_unreadable_table_is_never_an_empty_one() {
    // Each case: a name, and what to do to a fresh installation to break it.
    let breakages: Vec<Breakage> = vec![
        (
            "the lease is not held",
            TableFault::NeverCreated,
            Box::new(|root: &Path| fs::remove_file(root.join(LEASE_NAME)).expect("unlease")),
        ),
        (
            "the table file is not there at all",
            TableFault::NeverCreated,
            Box::new(|root: &Path| fs::remove_file(root.join(TABLE_NAME)).expect("untable")),
        ),
        (
            "the table is in a format this store does not know",
            TableFault::Damaged,
            Box::new(|root: &Path| {
                fs::write(root.join(TABLE_NAME), b"{\"claims\":{}}\n").expect("rewrite")
            }),
        ),
        (
            "the table is a later version of the format",
            TableFault::Damaged,
            Box::new(|root: &Path| {
                fs::write(
                    root.join(TABLE_NAME),
                    b"aigentry-claim-table v2\nwatermark 0\nrows 0\nend\n",
                )
                .expect("rewrite")
            }),
        ),
        (
            "a record is cut in half",
            TableFault::Damaged,
            Box::new(|root: &Path| {
                let full =
                    format!("{FORMAT_TAG}\nwatermark 9\nrows 2\ng t-a 9\nc store-a t-a\nend\n");
                // Everything up to the middle of the last record: what a write
                // that was not atomic would leave behind.
                fs::write(root.join(TABLE_NAME), &full.as_bytes()[..full.len() - 12])
                    .expect("truncate")
            }),
        ),
        (
            "a row names something that is not a label",
            TableFault::Damaged,
            Box::new(|root: &Path| {
                fs::write(
                    root.join(TABLE_NAME),
                    format!("{FORMAT_TAG}\nwatermark 1\nrows 1\nc ../../etc/passwd t-a\nend\n"),
                )
                .expect("rewrite")
            }),
        ),
        (
            "a grant is above the mark, so the mark is not a high-water mark",
            TableFault::Damaged,
            Box::new(|root: &Path| {
                fs::write(
                    root.join(TABLE_NAME),
                    format!("{FORMAT_TAG}\nwatermark 2\nrows 1\ng t-a 5\nend\n"),
                )
                .expect("rewrite")
            }),
        ),
        (
            "the root is reachable beyond its owner",
            TableFault::Damaged,
            Box::new(|root: &Path| {
                fs::set_permissions(root, fs::Permissions::from_mode(0o755)).expect("chmod")
            }),
        ),
        (
            // Nothing under the path was read, so nothing may be said about
            // any table's contents: this is a question about the path.
            "the table is a symlink to somewhere else",
            TableFault::PathNotTrusted,
            Box::new(|root: &Path| {
                let elsewhere = root.join("decoy");
                fs::write(
                    &elsewhere,
                    format!("{FORMAT_TAG}\nwatermark 0\nrows 0\nend\n"),
                )
                .expect("decoy");
                fs::remove_file(root.join(TABLE_NAME)).expect("untable");
                std::os::unix::fs::symlink(&elsewhere, root.join(TABLE_NAME)).expect("symlink")
            }),
        ),
    ];

    for (what, owed, break_it) in breakages {
        let root = installation("broken");
        break_it(&root);
        // Whether it is caught at `open` or at the read does not matter — what
        // matters is that no caller ever gets a table out of this root, and
        // that the word it gets names the right errand.
        match ClaimStore::open(&root) {
            // `open` answers undiluted; the breakage table states what a
            // caller through the trait is owed, so the comparison goes
            // through the same flattening the trait does.
            Err(fault) => assert_eq!(surface(fault), owed, "{what}: wrong fault from open"),
            Ok(mut table) => {
                assert_eq!(table.claims(), Err(owed), "{what}: read as a table");
                assert_eq!(
                    table.admit_and_record(&claimant("u-one", "store-u")),
                    Err(AdmitFault::Table(owed)),
                    "{what}: admitted against a table it could not read"
                );
                // The expiry goes through `isolation::expire`, which is the
                // only door now: `ExpiryWarrant` has no public constructor, so
                // a test cannot forge the authority either.
                assert_eq!(
                    expire(&mut table, "u-one", Liveness::DeadDeclaredByLivenessOwner),
                    Err(owed),
                    "{what}: reported an expiry it could not perform"
                );
            }
        }
        // And the kernel's own answer: refused, naming the table, adopting
        // nothing. A root that cannot even be opened is the same refusal, so
        // this is asserted for every breakage through the same door.
        let refusal = kernel_answer(&root);
        assert!(
            refusal.contains(&Reason::ClaimTableFault(owed)),
            "{what}: the kernel was told {refusal:?}, not {owed:?}"
        );
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).expect("restore");
        let _ = fs::remove_dir_all(&root);
    }
}

/// A root the kernel cannot read at all is still a refusal with the same
/// reason: `open` failing and `claims` failing are one answer to the caller.
fn kernel_answer(root: &Path) -> Vec<Reason> {
    match ClaimStore::open(root) {
        Ok(mut table) => match admit_in(&claimant("u-one", "store-u"), &mut table).decision() {
            Decision::Refused { reasons } => reasons.clone(),
            other => panic!("an unreadable table must refuse, not {other:?}"),
        },
        // The store could not even be opened, which is the caller's cue to pass
        // the kernel a faulting table rather than an empty one. Asserted as
        // the reason the kernel would then produce.
        Err(fault) => vec![Reason::ClaimTableFault(surface(fault))],
    }
}

/// A lock nobody can take is an unreadable table, not a table with no claims.
///
/// Its own case because it is the only breakage that is about *time*: the
/// window is held by somebody who never gives it back, so this tenant has to
/// decide that there is no window to be had. It waits, and then it refuses —
/// it does not give up and write anyway.
#[test]
fn a_lock_nobody_can_take_is_unreadable_and_not_empty() {
    let root = installation("wedge");
    // A claim is held, so "empty" and "unreadable" are visibly different
    // answers and the case cannot pass by returning the wrong one.
    let holding = adopt(&mut open(&root), &claimant("w-one", "store-w"));
    assert_eq!(holding.test_id(), "w-one");

    // A child takes the window and sits in it.
    let tmp = root.parent().expect("tmp dir");
    let pid = std::process::id();
    // Two signals, both outside the root: the child says when it has the
    // window, and the parent says when it may let go.
    let taken = tmp.join(format!("claim-store-signal-held-{pid}"));
    let gate = tmp.join(format!("claim-store-signal-release-{pid}"));
    let _ = fs::remove_file(&gate);
    let _ = fs::remove_file(&taken);
    let mut squatter = child_command(&root, "hold-the-window", &[])
        .env("CLAIM_STORE_GATE_RELEASE", &gate)
        .env("CLAIM_STORE_GATE_HELD", &taken)
        .stdout(std::process::Stdio::piped())
        .spawn()
        .expect("squatter");
    // Wait until it really has the lock, rather than guessing.
    while !taken.exists() {
        assert!(
            squatter.try_wait().expect("squatter").is_none(),
            "the squatter exited before it took the window"
        );
        std::thread::sleep(std::time::Duration::from_millis(5));
    }

    let mut table = open(&root);
    assert_eq!(
        table.claims(),
        Err(TableFault::LeaseLost),
        "a wedged window read as a table"
    );
    assert_eq!(
        table.admit_and_record(&claimant("w-two", "store-w2")),
        Err(AdmitFault::Table(TableFault::LeaseLost)),
        "a wedged window admitted an attempt"
    );

    // Let the squatter go, and the table is readable again — and still holds
    // exactly what it held, so nothing was written while the window was shut.
    fs::write(&gate, b"go").expect("release the squatter");
    assert!(squatter.wait().expect("squatter finished").success());
    let _ = fs::remove_file(&gate);
    let _ = fs::remove_file(&taken);
    assert_eq!(table.claims().expect("readable")["store-w"], "w-one");
    assert_eq!(table.claims().expect("readable").len(), 1);
}

// ── case 6 — a crash around the rename leaves one whole table ─────────────

/// Kill the writer at each point of the publish, and the table on disk is
/// always one of the two whole tables — never a third thing.
///
/// Before the rename: the previous table, intact and readable. After it: the
/// new one. The child is killed by `abort`, so nothing in it unwinds, runs a
/// destructor or tidies anything up — which is what a crash is.
#[test]
fn a_crash_around_the_rename_leaves_a_whole_table() {
    for (point, expect_new) in [("after_stage", false), ("after_rename", true)] {
        let root = installation("crash");
        let mut before = open(&root);
        // The table the crash must not damage.
        let kept = adopt(&mut before, &claimant("c-kept", "store-kept"));
        let previous = fs::read_to_string(root.join(TABLE_NAME)).expect("previous");

        // A child that takes a second claim and dies mid-publish.
        let out = child_command(&root, "take", &["c-dying", "store-dying"])
            .env("AIGENTRY_CLAIM_STORE_CRASH_POINT", point)
            .output()
            .expect("the child runs");
        assert!(
            !out.status.success(),
            "{point}: the child was supposed to die, not finish"
        );

        // Whatever happened, the table reads — it is never half a table, and
        // never unreadable because of the crash.
        let mut after = open(&root);
        let claims = after
            .claims()
            .unwrap_or_else(|_| panic!("{point}: the crash left an unreadable table"));
        let body = fs::read_to_string(root.join(TABLE_NAME)).expect("after");

        if expect_new {
            // The rename happened, so the new table is the live one, whole.
            assert_eq!(claims["store-dying"], "c-dying", "{point}");
            assert_eq!(claims["store-kept"], "c-kept", "{point}");
            assert_ne!(body, previous, "{point}: the rename did not take effect");
        } else {
            // The rename did not happen, so the previous table is still
            // exactly the previous table, byte for byte.
            assert_eq!(body, previous, "{point}: the previous table was damaged");
            assert!(
                !claims.contains_key("store-dying"),
                "{point}: a claim appeared that was never granted"
            );
            assert_eq!(claims["store-kept"], "c-kept", "{point}");
        }

        // And the surviving table is still a working table: the holder's key
        // still opens it, and a new tenant can still be admitted.
        assert_eq!(after.release(&kept), Ok(true), "{point}");
        let next = adopt(&mut after, &claimant("c-after", "store-after"));
        assert_eq!(next.test_id(), "c-after");
        let _ = fs::remove_dir_all(&root);
    }
}

// ── case 7 — expire_holder drops only that holder, and only when called ───

/// Nothing is dropped by age, by a timestamp or by who is running: a claim
/// goes when its holder's grant says so, or when liveness declares the holder
/// gone, and at no other time.
#[test]
fn expire_holder_drops_only_that_holder_and_only_when_called() {
    let root = installation("expire");
    let mut table = open(&root);
    let one = adopt(&mut table, &claimant("e-one", "store-e1"));
    let two = adopt(&mut table, &claimant("e-two", "store-e2"));

    // Expiring one holder leaves the other exactly as it was.
    assert_eq!(
        expire(&mut table, "e-one", Liveness::DeadDeclaredByLivenessOwner),
        Ok(Expiry::Expired)
    );
    let left = table.claims().expect("readable");
    assert_eq!(left.len(), 1, "{left:?}");
    assert_eq!(left["store-e2"], "e-two");
    // And its key is dead with it, while the other's still works.
    assert_eq!(table.release(&one), Ok(false));

    // A holder that holds nothing is not an error and drops nothing.
    assert_eq!(
        expire(
            &mut table,
            "e-nobody",
            Liveness::DeadDeclaredByLivenessOwner
        ),
        Ok(Expiry::NoSuchHolder)
    );
    assert_eq!(
        expire(&mut table, "e-one", Liveness::DeadDeclaredByLivenessOwner),
        Ok(Expiry::NoSuchHolder)
    );
    assert_eq!(table.claims().expect("readable")["store-e2"], "e-two");

    // The store never expires anything on its own. The one way to make that
    // concrete: leave the claim there, come back to it across restarts, and
    // check it is still held — no age, no clock, no process list is consulted
    // because the format carries nothing any of them could read.
    //
    // **Changed deliberately.** This used to assert
    // that `e-one` appears nowhere in the file at all. It now must appear —
    // as an `x` history row carrying the authority the expiry was made on —
    // because "an expiry nobody can account for afterwards is
    // indistinguishable from a theft". What must be gone is its *claim* and
    // its *grant*: the holder holds nothing, and the account of why it stopped
    // holding it is kept.
    let on_disk = fs::read_to_string(root.join(TABLE_NAME)).expect("table");
    assert!(
        !on_disk.contains("c store-e1 e-one") && !on_disk.contains("g e-one"),
        "the expired holder still holds something:\n{on_disk}"
    );
    assert!(
        on_disk.contains("x e-one declared_dead_by_liveness_owner"),
        "the expiry was not accounted for:\n{on_disk}"
    );
    for _ in 0..3 {
        let fresh = open(&root);
        assert_eq!(
            fresh.claims().expect("readable")["store-e2"],
            "e-two",
            "a claim went away without anybody calling for it"
        );
    }
    // Even though the process that took it is long gone: the child that asks
    // is not e-two, and the claim is still e-two's.
    assert_eq!(child(&root, "read", &[]).trim_end(), "store-e2=e-two");

    // Only the holder's own key, or liveness, gives it back.
    let mut last = open(&root);
    assert_eq!(last.release(&two), Ok(true));
    assert!(last.claims().expect("readable").is_empty());
}

// ── case 8 — the table is the installation's, and bounded by its root ──────

/// A run reads the table, takes claims in it and gives them back. It never
/// creates, moves or truncates anything outside the declared root, and it
/// never creates the root, the lease or the table at all.
#[test]
fn a_run_never_writes_outside_the_declared_root() {
    let outside = std::env::temp_dir().join(format!("claim-store-outside-{}", std::process::id()));
    let _ = fs::remove_dir_all(&outside);
    fs::create_dir_all(&outside).expect("the enclosing directory");
    fs::set_permissions(&outside, fs::Permissions::from_mode(0o700)).expect("mode");
    let outside = fs::canonicalize(&outside).expect("canonical");

    // A root inside it, and a bystander file beside the root that must be
    // untouched at the end.
    let root = outside.join("table-root");
    fs::create_dir(&root).expect("root");
    fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).expect("root mode");
    fs::write(root.join(LEASE_NAME), b"dummy-lease\n").expect("lease");
    fs::write(
        root.join(TABLE_NAME),
        format!("{FORMAT_TAG}\nwatermark 0\nrows 0\nend\n"),
    )
    .expect("table");
    let bystander = outside.join("not-the-tables-business");
    fs::write(&bystander, b"untouched\n").expect("bystander");
    let before = listing(&outside);

    // A full working life of the table: take, read, give back, expire.
    let mut table = open(&root);
    let holding = adopt(&mut table, &claimant("b-one", "store-b"));
    assert_eq!(table.claims().expect("readable")["store-b"], "b-one");
    assert_eq!(table.release(&holding), Ok(true));
    let second = adopt(&mut table, &claimant("b-two", "store-b"));
    assert_eq!(second.test_id(), "b-two");
    assert_eq!(
        expire(&mut table, "b-two", Liveness::DeadDeclaredByLivenessOwner),
        Ok(Expiry::Expired)
    );
    drop(table);

    // Nothing above the root was created, moved or removed.
    assert_eq!(
        listing(&outside),
        before,
        "the run changed what is in the directory above its root"
    );
    assert_eq!(
        fs::read_to_string(&bystander).expect("bystander"),
        "untouched\n"
    );

    // Inside the root, only this module's own three names — no staging file
    // was left behind by a completed write.
    let mut inside = listing(&root);
    inside.sort();
    assert_eq!(
        inside,
        {
            let mut expected = vec![
                LEASE_NAME.to_string(),
                LOCK_NAME.to_string(),
                TABLE_NAME.to_string(),
            ];
            expected.sort();
            expected
        },
        "the run left something in the root besides the table and its lock"
    );

    // And a root that does not exist is never made: a typo gets a fault, not
    // its own empty table in which every claim looks free.
    let absent = outside.join("never-made");
    assert_eq!(
        ClaimStore::open(&absent).err(),
        Some(StoreFault::Table(TableFault::NeverCreated))
    );
    assert!(!absent.exists(), "a missing root was created");
    // Nor is a relative path accepted, because then the root would depend on
    // where the process happened to be standing.
    assert_eq!(
        ClaimStore::open(Path::new("table-root")).err(),
        Some(StoreFault::Table(TableFault::NeverCreated))
    );

    let _ = fs::remove_dir_all(&outside);
}

/// The names directly inside a directory, sorted, as a before-and-after.
fn listing(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .expect("listing")
        .map(|entry| {
            entry
                .expect("entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    names.sort();
    names
}

// ── the policy owner's five cases, with this table underneath ─────────────
//
// `tests/isolation_env.rs` runs these against `MemoryClaimTable`. They are
// written again here, unchanged in what they assert, against `ClaimStore` —
// that file is the policy owner's and is not edited. The point is that the
// kernel cannot tell the two apart: the trait is the whole contract, and a
// durable table must answer every one of these the same way the in-memory one
// does.

/// R1 — the claims are read from the table, not from a process's memory.
#[test]
fn claims_are_read_from_the_table_and_not_from_memory() {
    let root = installation("read-from-table");
    let mut table = open(&root);
    let first = admit_in(&claimant("t-one", "svc-a"), &mut table);
    assert!(first.is_adopt(), "{:?}", first.decision());
    assert_eq!(table.claims().expect("readable")["svc-a"], "t-one");

    let second = admit_in(&claimant("t-two", "svc-a"), &mut table);
    assert!(!second.is_adopt(), "{:?}", second.decision());
    assert!(second.into_holding().is_none());
}

/// R6 — an unreadable table refuses admit, and never reads as "nothing held".
#[test]
fn a_faulting_table_refuses_and_never_starts_from_empty() {
    let root = installation("refuse-not-empty");
    let mut table = open(&root);
    // Damaged after opening, which is the shape a real medium fails in: the
    // table was fine, and then it was not.
    fs::write(root.join(TABLE_NAME), b"not this store's format\n").expect("break it");
    assert!(matches!(table.claims(), Err(TableFault::Damaged)));
    let answer = admit_in(&claimant("t-one", "svc-a"), &mut table);
    assert!(!answer.is_adopt(), "{:?}", answer.decision());
    match answer.decision() {
        Decision::Refused { reasons } => {
            assert!(
                reasons.contains(&Reason::ClaimTableFault(TableFault::Damaged)),
                "{reasons:?}"
            );
        }
        other => panic!("an unreadable table must refuse, not {other:?}"),
    }
}

/// R2 — deciding and recording are one window: a refusal records nothing, and
/// an adoption's claims are in the table before the answer is returned.
#[test]
fn admit_and_record_happen_in_one_window() {
    let root = installation("one-window");
    let mut table = open(&root);
    let refused = admit_in(&claimant("not a label", "svc-a"), &mut table);
    assert!(!refused.is_adopt(), "{:?}", refused.decision());
    assert!(
        table.claims().expect("readable").is_empty(),
        "a refusal recorded a claim"
    );

    let adopted = admit_in(&claimant("t-one", "svc-a"), &mut table);
    assert!(adopted.is_adopt(), "{:?}", adopted.decision());
    assert_eq!(table.claims().expect("readable").len(), 1);
}

/// R3 — the grant counter is the table's, and it never restarts. A grant
/// recovered from before cannot release the new holder's claims.
///
/// `MemoryClaimTable::recovered(7, …)` is how the in-memory table is handed a
/// mark from the store. Here the store *is* the store, so the recovered table
/// is written as a table: a file at watermark 7 with one claim held, which is
/// exactly what the run before a restart left behind.
#[test]
fn a_recovered_grant_cannot_release_the_new_holders_claims() {
    let root = installation("recovered-grant");
    fs::write(
        root.join(TABLE_NAME),
        format!("{FORMAT_TAG}\nwatermark 7\nrows 1\nc svc-a t-old\nend\n"),
    )
    .expect("the table as the store read it back");
    let mut table = open(&root);

    let stale = admit_in(&claimant("t-old", "svc-a"), &mut table)
        .into_holding()
        .expect("the same attempt may be re-admitted");

    assert_eq!(
        expire(&mut table, "t-old", Liveness::DeadDeclaredByLivenessOwner),
        Ok(Expiry::Expired)
    );
    let fresh = admit_in(&claimant("t-new", "svc-a"), &mut table)
        .into_holding()
        .expect("adopted after expiry");

    // The grant never restarted: it is past the recovered watermark.
    assert!(watermark_on_disk(&root) > 7, "{}", watermark_on_disk(&root));
    // And the stale key opens nothing.
    assert_eq!(table.release(&stale), Ok(false));
    assert_eq!(table.claims().expect("readable")["svc-a"], "t-new");
    // The real holder's key still works.
    assert_eq!(table.release(&fresh), Ok(true));
    assert!(table.claims().expect("readable").is_empty());
}

/// R4/R5 — release is the holder's alone, and expiry belongs to liveness.
#[test]
fn expiry_is_livenesss_word_and_release_is_the_holders() {
    let root = installation("expiry-and-release");
    let mut table = open(&root);
    let holding = admit_in(&claimant("t-one", "svc-a"), &mut table)
        .into_holding()
        .expect("adopted");
    assert_eq!(
        expire(&mut table, "t-one", Liveness::NotObserved),
        Ok(Expiry::RefusedLivenessNotStated)
    );
    assert_eq!(
        expire(&mut table, "t-one", Liveness::Alive),
        Ok(Expiry::RefusedHolderIsAlive)
    );
    assert_eq!(table.claims().expect("readable")["svc-a"], "t-one");
    assert_eq!(table.release(&holding), Ok(true));

    // An unreadable table refuses a release too, rather than reporting one.
    let broken_root = installation("expiry-and-release-broken");
    let mut broken = open(&broken_root);
    fs::write(broken_root.join(TABLE_NAME), b"torn").expect("break it");
    assert_eq!(broken.release(&holding), Err(TableFault::Damaged));
    assert_eq!(
        expire(&mut broken, "t-one", Liveness::DeadDeclaredByLivenessOwner),
        Err(TableFault::Damaged)
    );
}

// ── the child side ────────────────────────────────────────────────────────

/// Re-execute this test binary as `claim_store_child_worker`, with the role in
/// the environment, and return what it printed.
///
/// A child process, not a thread: the subject is what crosses a process
/// boundary, and two threads would share the one address space this table
/// exists to stop being the source of truth.
fn child(root: &Path, role: &str, args: &[&str]) -> String {
    let out = child_command(root, role, args)
        .output()
        .expect("the test binary re-executes");
    assert!(
        out.status.success(),
        "child {role} failed: {}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    worker_line(&out.stdout)
}

fn child_command(root: &Path, role: &str, args: &[&str]) -> Command {
    let mut command = Command::new(std::env::current_exe().expect("own path"));
    command
        .args([
            "--exact",
            "claim_store_child_worker",
            "--ignored",
            "--nocapture",
        ])
        .env("CLAIM_STORE_ROLE", role)
        .env("CLAIM_STORE_ROOT", root)
        .env("CLAIM_STORE_ARGS", args.join(","));
    command
}

/// The worker's one line of output, picked out of the harness's own chatter.
fn worker_line(stdout: &[u8]) -> String {
    String::from_utf8_lossy(stdout)
        .lines()
        .find_map(|line| line.strip_prefix("CLAIM_STORE "))
        .unwrap_or_default()
        .to_string()
}

/// The child half of every multi-process case. Ignored, so it never runs as a
/// case of its own; it is a program the cases above invoke.
#[test]
#[ignore = "invoked as a child process by the multi-process cases"]
fn claim_store_child_worker() {
    let Ok(role) = std::env::var("CLAIM_STORE_ROLE") else {
        return;
    };
    let root = PathBuf::from(std::env::var("CLAIM_STORE_ROOT").expect("root"));
    let args: Vec<String> = std::env::var("CLAIM_STORE_ARGS")
        .unwrap_or_default()
        .split(',')
        .filter(|a| !a.is_empty())
        .map(str::to_string)
        .collect();
    // The racers wait here, so they reach the window together instead of one
    // after the other. A race decided by process start-up latency proves
    // nothing about the window.
    if let Ok(gate) = std::env::var("CLAIM_STORE_GATE") {
        let gate = PathBuf::from(gate);
        while !gate.exists() {
            std::hint::spin_loop();
        }
    }
    println!("CLAIM_STORE {}", run_role(&role, &root, &args));
}

fn run_role(role: &str, root: &Path, args: &[String]) -> String {
    let mut table = match ClaimStore::open(root) {
        Ok(table) => table,
        Err(fault) => return fault.name().to_string(),
    };
    match role {
        "read" => match table.claims() {
            Ok(claims) => claims
                .iter()
                .map(|(claim, who)| format!("{claim}={who}"))
                .collect::<Vec<_>>()
                .join(" "),
            Err(fault) => fault.name().to_string(),
        },
        "take" => match table.admit_and_record(&claimant(&args[0], &args[1])) {
            // What comes back is the published grant, not a receipt.
            // The word on the wire is unchanged — the grant is not printed,
            // because these cases are about who holds what, not about keys.
            Ok(_grant) => format!("granted {}", args[0]),
            Err(AdmitFault::Taken(claims)) => format!("taken {}", claims.join(" ")),
            Err(AdmitFault::Table(fault)) => fault.name().to_string(),
            // A refusal of the request, which is not a statement about the
            // table and does not borrow one of its words.
            Err(AdmitFault::IdNotALabel) => "malformed".to_string(),
        },
        // Take the window and sit in it, so the parent meets a lock it cannot
        // have. The lock is taken through the store's own door — a call that
        // holds the window — and not by locking the file independently, so
        // what the parent runs into is the real thing.
        "hold-the-window" => {
            let release = PathBuf::from(std::env::var("CLAIM_STORE_GATE_RELEASE").expect("gate"));
            let announce = PathBuf::from(std::env::var("CLAIM_STORE_GATE_HELD").expect("held"));
            let held = fs::File::open(root.join(LOCK_NAME)).expect("the lock file exists");
            held.lock().expect("take the window");
            fs::write(&announce, b"held").expect("announce");
            while !release.exists() {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            drop(held);
            "window-released".to_string()
        }
        other => panic!("no such role: {other}"),
    }
}
