//! U25 — **reading** the screen-observation record, under amendment 13,
//! re-cut under KernelReview2 (U25-1, U25-2, U25-3).
//!
//! Seven conditions bind this unit (`SessionOps-decision-3.md:7-13`), and each
//! case below names the one it holds. Dummy markers and dummy digests only;
//! nothing here reads a real screen, spawns a PTY or contacts a backend.
//!
//! The point of the record (`:15`): after a crash between a read and its
//! phase-2 settle, a restart can settle "delivered, do not resend" — the one
//! direction that cannot cause a duplicate. The opposite direction stays
//! impossible because **only a positive observation is ever recorded** (13.1).
//!
//! The write is not here. It is one function of one adapter-side module
//! (`runtime/adapter/observation-record.mjs`), reachable from no route and no
//! wire — `c14` is the case for that. These cases therefore place a record on
//! disk the way that writer does, from the bytes of the file that owns the
//! format, `runtime/fixtures/observation-record-vectors.json`; `c16` pins
//! those bytes against this reader, and the Node suite pins them against the
//! writer, so the two sides cannot drift.

#![cfg(unix)]
#![forbid(unsafe_code)]

use std::fs;
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};

use aigentry_runtime::attempt_store::{Journal, Stage, BINDING_BYTES};
use aigentry_runtime::observation_record::{
    observed_body, ObsError, Observation, ObservationRecord,
};
use serde_json::Value;

const TASK: &str = "task-1384";
const ATTEMPT: &str = "attempt-a";
/// `deliver` is a real journal kind (`attempt_store.rs:379-384`); the record
/// adds none of its own (13.4).
const KIND: &str = "deliver";
const SLOT: &str = "row-1";

/// A dummy binding digest. The real one is opaque and covers host, machine,
/// session id, generation, the action and the marker (amendment 1 + 9); this
/// unit never computes one and never looks inside it.
fn digest(seed: u8) -> [u8; BINDING_BYTES] {
    [seed; BINDING_BYTES]
}

/// This test binary's own private scratch, named for the pid. Never a shared
/// temp dir, never a home — the same discipline as `journal_recovery.rs`.
fn scratch_root() -> PathBuf {
    static ROOT: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    ROOT.get_or_init(|| {
        let base = std::env::current_exe()
            .expect("test binary path")
            .ancestors()
            .nth(3)
            .expect("a build target directory above the test binary")
            .join("observation-fixtures");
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

/// A fresh private directory suitable as a journal root.
fn root(name: &str) -> PathBuf {
    let dir = scratch_root().join(name);
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&dir)
        .expect("fixture root");
    fs::canonicalize(&dir).expect("canonical root")
}

/// A reserved delivery row bound to `digest(seed)` — phase 1's work, which the
/// record never does and never repeats.
fn reserved_row(root: &Path, seed: u8) -> Journal {
    let journal = Journal::open(root).expect("open");
    journal
        .reserve_slot(TASK, ATTEMPT, KIND, SLOT, Some(&digest(seed)))
        .expect("phase 1 reserves the row and binds it");
    journal
}

/// The file that owns the format. Both suites read it; neither side's code
/// defines it.
fn vectors() -> Value {
    let path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/observation-record-vectors.json");
    serde_json::from_slice(&fs::read(&path).expect("the shared vector file")).expect("vector JSON")
}

/// The record's filename suffix as this suite expects it. `c16` pins it to the
/// shared file and `c13` pins it to a real row, so it cannot drift into
/// testing nothing.
const OBSERVED_SUFFIX_FOR_TESTS: &str = ".observed";
const CONFLICT_SUFFIX_FOR_TESTS: &str = ".observed-conflict";

/// Put a record on the disk the way the adapter's writer does — exclusive
/// create, the one canonical body. **No Rust code under test writes one**: the
/// engine side has no write path at all, which is the whole of U25-1's answer,
/// so a case that needs a record must place it itself.
fn placed_by_the_adapter(root: &Path, suffix: &str, slot: &str, body: &[u8]) -> PathBuf {
    let path = root.join(format!("{TASK}%{ATTEMPT}%{KIND}%{slot}{suffix}"));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    std::io::Write::write_all(&mut options.open(&path).expect("exclusive create"), body)
        .expect("write the record");
    path
}

/// The ordinary case: this row was observed under this digest.
fn observed(root: &Path, digest: &[u8; BINDING_BYTES]) -> PathBuf {
    placed_by_the_adapter(
        root,
        OBSERVED_SUFFIX_FOR_TESTS,
        SLOT,
        &observed_body(digest),
    )
}

/// Files in the root whose name ends in `suffix`.
fn files_ending(dir: &Path, suffix: &str) -> Vec<String> {
    let mut out: Vec<String> = fs::read_dir(dir)
        .expect("read_dir")
        .filter_map(|e| e.ok()?.file_name().to_str().map(str::to_string))
        .filter(|name| name.ends_with(suffix))
        .collect();
    out.sort();
    out
}

// ── 1. the record outlives the process that made the observation ─────────

#[test]
fn c01_a_recorded_observation_is_read_back_by_a_fresh_reader() {
    let root = root("c01");
    let _journal = reserved_row(&root, 1);

    // The adapter process that performed the read (13.6) recorded the fact.
    observed(&root, &digest(1));

    // A reader that was never there — the restart case. Nothing is carried in
    // memory between the two: this is a handle opened after the fact.
    let reader = ObservationRecord::open(&root).expect("open");
    assert_eq!(
        reader
            .read_checked(TASK, ATTEMPT, KIND, SLOT)
            .expect("read"),
        Observation::Shown {
            binding_digest: digest(1)
        },
        "the observation must survive the process that made it"
    );
}

// ── 2. the whole point: a restart settles in the safe direction ──────────

#[test]
fn c02_after_a_crash_the_restart_settles_delivered_and_the_row_leaves_the_open_list() {
    let root = root("c02");
    let journal = reserved_row(&root, 2);
    assert_eq!(
        journal
            .unsettled_slots(TASK, ATTEMPT, KIND)
            .expect("open rows"),
        vec![SLOT.to_string()],
        "phase 1 reserved the row, so it is open"
    );

    // The adapter saw the marker and recorded it (13.6) — then the product
    // died before phase 2. Nothing else was written.
    observed(&root, &digest(2));
    assert_eq!(
        journal
            .status_slot(TASK, ATTEMPT, KIND, SLOT)
            .expect("status"),
        Stage::Pending,
        "the record settles nothing by itself (13.4): the row is still open"
    );

    // Restart. Fresh handles; the process that made the observation is gone.
    let journal = Journal::open(&root).expect("re-open");
    let record = ObservationRecord::open(&root).expect("open");

    // The engine's own decision, from the record read through the store
    // (13.5). "Delivered, do not resend" is the direction that cannot cause a
    // duplicate (`SessionOps-decision-3.md:15`).
    let observation = record
        .read_checked(TASK, ATTEMPT, KIND, SLOT)
        .expect("read");
    assert!(observation.is_settling_evidence());
    let settle = match observation {
        Observation::Shown { binding_digest } => {
            assert_eq!(binding_digest, digest(2));
            journal.complete_slot(TASK, ATTEMPT, KIND, SLOT)
        }
        // Without the record this is where a restart lands, and the row can
        // never be settled by its own evidence.
        Observation::None | Observation::Conflict => panic!("the record was there to be read"),
    };
    settle.expect("the engine settles the row it reserved");

    assert_eq!(
        journal
            .status_slot(TASK, ATTEMPT, KIND, SLOT)
            .expect("status"),
        Stage::Completed
    );
    assert!(
        journal
            .unsettled_slots(TASK, ATTEMPT, KIND)
            .expect("open rows")
            .is_empty(),
        "the row is settled, so a later phase 1 names no re-read and no resend"
    );
}

// ── 3 and 4. the heart of the unit: nothing negative is ever recorded ────

#[test]
fn c03_a_read_that_did_not_see_the_marker_records_nothing_at_all() {
    let root = root("c03");
    let journal = reserved_row(&root, 3);
    let record = ObservationRecord::open(&root).expect("open");

    // The adapter looked and the marker was not there. 13.1: that is not
    // settling evidence, so there is nothing to call — neither side has a
    // negative form to call, and the adapter calls nothing.
    assert!(
        files_ending(&root, OBSERVED_SUFFIX_FOR_TESTS).is_empty(),
        "a negative read must leave no record behind"
    );
    let observation = record
        .read_checked(TASK, ATTEMPT, KIND, SLOT)
        .expect("read");
    assert_eq!(
        observation,
        Observation::None,
        "no record is the absence of evidence, never an observation of absence"
    );
    assert!(
        !observation.is_settling_evidence(),
        "an absence settles nothing"
    );
    assert_eq!(
        journal
            .status_slot(TASK, ATTEMPT, KIND, SLOT)
            .expect("status"),
        Stage::Pending,
        "the row stays unresolved, to be read again — never re-sent"
    );
}

#[test]
fn c04_could_not_observe_records_nothing_and_causes_no_resend() {
    let root = root("c04");
    let journal = reserved_row(&root, 4);
    let record = ObservationRecord::open(&root).expect("open");

    // D03-X: a failed read does not repeat a submission. One submission was
    // made in phase 1; the count must still be one after a read that could not
    // observe anything, however many times the read is retried.
    let mut submissions = vec!["the phase-1 submit"];
    for _ in 0..3 {
        // "Could not observe": no adapter answer at all. There is no call to
        // make here, and nothing in this unit can make one.
        match record
            .read_checked(TASK, ATTEMPT, KIND, SLOT)
            .expect("read")
        {
            Observation::None => { /* read again later; send nothing */ }
            Observation::Shown { .. } | Observation::Conflict => {
                submissions.push("a resend the record caused");
            }
        }
    }
    assert_eq!(
        submissions,
        vec!["the phase-1 submit"],
        "no resend, ever, from a failed read (13.1)"
    );
    assert!(files_ending(&root, OBSERVED_SUFFIX_FOR_TESTS).is_empty());
    assert_eq!(
        journal
            .status_slot(TASK, ATTEMPT, KIND, SLOT)
            .expect("status"),
        Stage::Pending,
        "unknown is preserved as unknown (D03-R), not resolved by guessing"
    );
}

// ── 5. a preserved conflict, and what it settles: nothing (13.2, U25-3) ──

#[test]
fn c05_a_preserved_conflict_is_read_as_a_conflict_and_both_facts_stay_readable() {
    let root = root("c05");
    let _journal = reserved_row(&root, 5);
    let record = ObservationRecord::open(&root).expect("open");

    // **How this state arises.** The writer creates the record with `O_EXCL`,
    // so the first fact owns the name; a second, differing fact is preserved
    // beside it under `.observed-conflict` and the writer refuses. That is the
    // state placed here — both files, neither overwritten (13.2).
    let incumbent = observed(&root, &digest(0x55));
    let incumbent_bytes = fs::read(&incumbent).expect("the incumbent's bytes");
    placed_by_the_adapter(
        &root,
        CONFLICT_SUFFIX_FOR_TESTS,
        SLOT,
        &observed_body(&digest(5)),
    );

    assert_eq!(
        fs::read(&incumbent).expect("still there"),
        incumbent_bytes,
        "the first record must be byte-identical after the conflict"
    );
    let (first, second) = record
        .conflicting(TASK, ATTEMPT, KIND, SLOT)
        .expect("conflicting")
        .expect("both facts are on disk");
    assert_eq!(
        (first, second),
        (digest(0x55), digest(5)),
        "both are readable"
    );
    assert_eq!(
        record.read(TASK, ATTEMPT, KIND, SLOT).expect("read"),
        Observation::Conflict,
        "two different facts are not a fact: the engine must not settle from it"
    );
}

#[test]
fn c15_a_conflict_settles_nothing_and_the_row_stays_as_the_journal_has_it() {
    let root = root("c15");
    let journal = reserved_row(&root, 15);
    let record = ObservationRecord::open(&root).expect("open");

    // One row, two different facts, both preserved.
    observed(&root, &digest(0x55));
    placed_by_the_adapter(
        &root,
        CONFLICT_SUFFIX_FOR_TESTS,
        SLOT,
        &observed_body(&digest(15)),
    );

    let before = journal
        .status_slot(TASK, ATTEMPT, KIND, SLOT)
        .expect("status");
    let open_before = journal
        .unsettled_slots(TASK, ATTEMPT, KIND)
        .expect("open rows");

    // U25-3: what does a conflict settle? **Nothing.** Read it as often as a
    // restart loop would, through the checked read site and the plain one.
    let mut actions: Vec<&str> = Vec::new();
    for _ in 0..3 {
        for observation in [
            record.read(TASK, ATTEMPT, KIND, SLOT).expect("read"),
            record
                .read_checked(TASK, ATTEMPT, KIND, SLOT)
                .expect("checked read"),
        ] {
            assert_eq!(observation, Observation::Conflict);
            assert_eq!(
                observation.name(),
                "conflict",
                "the answer names the conflict, and names no digest"
            );
            assert!(
                !observation.is_settling_evidence(),
                "a preserved conflict is never settling evidence"
            );
            // An engine driven by this answer has nothing to do: it does not
            // settle, does not resend and does not skip.
            if observation.is_settling_evidence() {
                actions.push("settled from a conflict");
            }
        }
    }
    assert!(
        actions.is_empty(),
        "a conflict caused an action: {actions:?}"
    );

    // The row is exactly as the journal had it — the record changed no stage
    // and removed nothing from the open list.
    assert_eq!(
        journal
            .status_slot(TASK, ATTEMPT, KIND, SLOT)
            .expect("status"),
        before
    );
    assert_eq!(before, Stage::Pending);
    assert_eq!(
        journal
            .unsettled_slots(TASK, ATTEMPT, KIND)
            .expect("open rows"),
        open_before
    );
    assert_eq!(open_before, vec![SLOT.to_string()]);

    // And the engine is still free to settle the row by its own evidence
    // later: a conflict neither opens nor closes that door.
    journal
        .record_unresolved_slot(TASK, ATTEMPT, KIND, SLOT)
        .expect("the engine, not the record, decides");
}

// ── 7. an observation belongs to one reservation (amendment 9) ──────────

#[test]
fn c07_a_record_whose_digest_is_not_the_rows_binding_is_never_evidence() {
    let root = root("c07");
    let _journal = reserved_row(&root, 7);
    let record = ObservationRecord::open(&root).expect("open");

    // The write happens in another process, so this is the only check the
    // engine can make — and it is made on **every** read. A record filed under
    // some other attempt's binding is not this row's observation.
    observed(&root, &digest(77));
    assert_eq!(
        record.read_checked(TASK, ATTEMPT, KIND, SLOT),
        Err(ObsError::BindingMismatch),
        "the same marker to the same session from another attempt is another \
         binding, and its observation is not this row's"
    );

    // A row nobody reserved has no binding at all, so there is nothing an
    // observation could belong to — even with a well-formed file sitting there.
    placed_by_the_adapter(
        &root,
        OBSERVED_SUFFIX_FOR_TESTS,
        "row-unreserved",
        &observed_body(&digest(7)),
    );
    assert_eq!(
        record.read_checked(TASK, ATTEMPT, KIND, "row-unreserved"),
        Err(ObsError::SlotUnknown)
    );

    // Neither refusal is settling evidence, and neither changed the store.
    assert_eq!(
        ObservationRecord::open(&root)
            .expect("open")
            .journal()
            .status_slot(TASK, ATTEMPT, KIND, SLOT)
            .expect("status"),
        Stage::Pending
    );
}

// ── 8. nothing from the screen is stored (13.3) ─────────────────────────

/// A dummy screen fragment of the kind an adapter really does see. None of it
/// is an argument either side accepts, and none of it may reach the disk.
const SCREEN: &str = "user@host:~/work$ aigentry submit\nMARKER-9f2a shown\n> ";

#[test]
fn c08_the_record_holds_the_binding_and_the_fact_and_no_screen_text() {
    let root = root("c08");
    let _journal = reserved_row(&root, 8);
    // The adapter read this fragment and decided the marker was shown. The
    // decision is all that crosses: the writer has no parameter for the text.
    let saw_marker = SCREEN.contains("MARKER-9f2a");
    assert!(saw_marker);

    observed(&root, &digest(8));

    let names = files_ending(&root, OBSERVED_SUFFIX_FOR_TESTS);
    let bytes = fs::read(root.join(&names[0])).expect("the record's bytes");
    let text = String::from_utf8_lossy(&bytes);

    // The record's own header is its namespace, not screen content, so a
    // fragment that is only a substring of that header proves nothing; every
    // other fragment of the screen must be absent.
    let header = String::from_utf8_lossy(b"aigentry-observation-v1 shown").to_string();
    for fragment in SCREEN.split_whitespace() {
        if header.contains(fragment) {
            continue;
        }
        assert!(
            !text.contains(fragment),
            "a screen fragment reached the record: {fragment:?} in {text:?}"
        );
    }
    for word in ["MARKER", "9f2a", "submit", "user@host", "$", ">", "~"] {
        assert!(!text.contains(word), "screen content in the record: {word}");
    }
    // What it does hold: the header and the digest in hex, and nothing else.
    assert_eq!(
        text,
        format!("aigentry-observation-v1 shown\n{}\n", "08".repeat(32)),
        "the body is the fact and the binding digest — no third field exists"
    );
}

// ── 10. the record opens no gate and grants no authority (13.4) ─────────

#[test]
fn c10_a_record_neither_opens_the_gate_nor_permits_a_second_keystroke() {
    let root = root("c10");
    let journal = reserved_row(&root, 10);
    let record = ObservationRecord::open(&root).expect("open");
    observed(&root, &digest(10));

    // With the record present and the gate unspent, the gate is still there:
    // the record changed no stage and granted nothing.
    assert_eq!(
        journal
            .status_slot(TASK, ATTEMPT, KIND, SLOT)
            .expect("status"),
        Stage::Pending,
        "a record is not a settlement"
    );
    // The engine still has to spend the gate itself — the record cannot.
    journal
        .complete_slot(TASK, ATTEMPT, KIND, SLOT)
        .expect("the engine settles");

    // With the gate spent, no second keystroke follows: the record is still
    // there and still authorises nothing.
    assert_eq!(
        journal.complete_slot(TASK, ATTEMPT, KIND, SLOT),
        Err(aigentry_runtime::attempt_store::JournalError::AlreadyCompleted),
        "a present record must not re-open a spent gate"
    );
    assert_eq!(
        record
            .read_checked(TASK, ATTEMPT, KIND, SLOT)
            .expect("read"),
        Observation::Shown {
            binding_digest: digest(10)
        },
        "the fact outlives the settle, and is still only a fact"
    );
}

// ── 12. "either no file or a complete one", from the reader's side ──────

#[test]
fn c12_a_truncated_record_is_never_read_back_as_a_fact() {
    let root = root("c12");
    let _journal = reserved_row(&root, 12);
    let record = ObservationRecord::open(&root).expect("open");
    let path = observed(&root, &digest(12));

    // The writer creates the name once, with `O_EXCL`, so nothing ever opens
    // the file to write again and a record cannot be half-overwritten by a
    // later one. What the reader must still refuse is a short tail.
    let complete = fs::read(&path).expect("bytes");
    assert_eq!(
        complete.len(),
        "aigentry-observation-v1 shown\n".len() + BINDING_BYTES * 2 + 1
    );
    for cut in 0..complete.len() {
        fs::write(&path, &complete[..cut]).expect("truncate");
        assert!(
            matches!(
                record.read(TASK, ATTEMPT, KIND, SLOT),
                Err(ObsError::Corrupt(_)) | Ok(Observation::None)
            ),
            "a truncated record must be refused, not read as a fact (cut {cut})"
        );
    }
    fs::write(&path, &complete).expect("restore");
    assert_eq!(
        record
            .read_checked(TASK, ATTEMPT, KIND, SLOT)
            .expect("read"),
        Observation::Shown {
            binding_digest: digest(12)
        }
    );
}

// ── 13. the record is filed beside its row, and is not a journal kind ───

#[test]
fn c13_the_record_shares_the_rows_stem_and_is_invisible_to_the_open_list() {
    let root = root("c13");
    let journal = reserved_row(&root, 13);
    observed(&root, &digest(13));

    // The store names its own records `<stem>.reserved` etc. The observation
    // must sit on the *same* stem, or it belongs to no row at all. This is
    // what pins this suite's suffix constants to the store's real key.
    let reserved = files_ending(&root, ".reserved");
    assert_eq!(reserved.len(), 1);
    let stem = reserved[0]
        .strip_suffix(".reserved")
        .expect("stem")
        .to_string();
    assert_eq!(
        files_ending(&root, OBSERVED_SUFFIX_FOR_TESTS),
        vec![format!("{stem}{OBSERVED_SUFFIX_FOR_TESTS}")],
        "the record is filed beside the row it belongs to"
    );

    // 13.4: not a journal kind. The open-row list is answered from `.reserved`
    // alone, so a record of this unit changes no store answer — and the record
    // is not one of the journal's bodies either.
    assert_eq!(
        journal
            .unsettled_slots(TASK, ATTEMPT, KIND)
            .expect("open rows"),
        vec![SLOT.to_string()],
        "the record neither adds nor removes an open row"
    );
    let bytes = fs::read(root.join(format!("{stem}{OBSERVED_SUFFIX_FOR_TESTS}"))).expect("bytes");
    let text = String::from_utf8_lossy(&bytes);
    let vectors = vectors();
    let forbidden = vectors["journal_bodies_that_must_never_appear"]
        .as_array()
        .expect("the shared list of journal bodies");
    assert_eq!(forbidden.len(), 6);
    for journal_body in forbidden {
        let journal_body = journal_body.as_str().expect("a body string");
        assert!(
            !text.contains(journal_body),
            "the record must not masquerade as a journal record: {journal_body}"
        );
    }
}

// ── 16. one format, owned by one file, read by both sides ───────────────

#[test]
fn c16_the_reader_and_the_shared_vector_file_agree_byte_for_byte() {
    let vectors = vectors();
    assert_eq!(
        vectors["header"].as_str().expect("header"),
        "aigentry-observation-v1 shown\n"
    );
    assert_eq!(
        vectors["observed_suffix"].as_str().expect("suffix"),
        OBSERVED_SUFFIX_FOR_TESTS
    );
    assert_eq!(
        vectors["conflict_suffix"].as_str().expect("suffix"),
        CONFLICT_SUFFIX_FOR_TESTS
    );
    assert_eq!(vectors["separator"].as_str().expect("separator"), "%");
    assert_eq!(
        vectors["digest_hex_len"].as_u64().expect("len"),
        (BINDING_BYTES * 2) as u64
    );

    let cases = vectors["vectors"].as_array().expect("vectors");
    assert_eq!(cases.len(), 2, "both vectors must be exercised");
    for case in cases {
        let hex = case["digest"].as_str().expect("digest");
        let body = case["body"].as_str().expect("body");
        assert_eq!(
            body.len() as u64,
            vectors["body_len"].as_u64().expect("body_len")
        );
        // The digest the file states, as bytes.
        let mut bytes = [0u8; BINDING_BYTES];
        for (i, slot) in bytes.iter_mut().enumerate() {
            *slot = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).expect("hex");
        }
        // The reader's own body, built from that digest, must be the file's
        // bytes exactly. The Node suite makes the same assertion about the
        // writer, so writer and reader are pinned to one format.
        assert_eq!(
            observed_body(&bytes),
            body.as_bytes(),
            "vector {} does not match this reader's format",
            case["name"]
        );
    }

    // And every rejected vector must be refused by the reader, not parsed.
    let root = root("c16");
    let _journal = reserved_row(&root, 16);
    let record = ObservationRecord::open(&root).expect("open");
    let path = root.join(format!(
        "{TASK}%{ATTEMPT}%{KIND}%{SLOT}{OBSERVED_SUFFIX_FOR_TESTS}"
    ));
    for case in vectors["rejected"].as_array().expect("rejected") {
        fs::write(&path, case["body"].as_str().expect("body")).expect("place");
        assert!(
            matches!(
                record.read(TASK, ATTEMPT, KIND, SLOT),
                Err(ObsError::Corrupt(_))
            ),
            "rejected vector {} was not refused: {}",
            case["name"],
            case["why"]
        );
    }
}

// ── 14. there is no write path on this side at all (U25-1, U25-2) ───────

#[test]
fn c14_no_route_op_and_no_engine_code_can_write_a_record() {
    // 1. No op. The record has no name on `route()`, so no caller — over the
    //    wire, over the generic CLI route or in-process — can reach a write by
    //    naming one. This is the whole of U25-1's answer: an op that writes
    //    lets a caller that read nothing manufacture a "shown" observation,
    //    after which a restart settles that row and suppresses a real resend.
    for name in [
        "observation-record",
        "observation",
        "record-observation",
        "session-observation",
        "observation-write",
    ] {
        assert_eq!(
            aigentry_runtime::route(name, &serde_json::json!({})),
            Err("unknown_op"),
            "{name} must not be an op of this engine"
        );
    }

    // 2. No write anywhere in the engine. Every quoted name on an `=>` arm in
    //    `lib.rs`, driven through `route()` over a real journal root, must
    //    leave no record behind: nothing the engine can be asked to do creates
    //    one. The parse is a deliberate superset of the route surface — it
    //    also picks up arms outside `route()`, and driving a name that is not
    //    an op simply gets `unknown_op`, which is the answer we want anyway.
    let root = root("c14");
    let _journal = reserved_row(&root, 14);
    let source = fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("src/lib.rs"))
        .expect("lib.rs");
    let mut ops = 0usize;
    for line in source.lines() {
        let line = line.trim();
        if line.starts_with("//") || !line.contains("=>") {
            continue;
        }
        let Some(rest) = line.split_once('"') else {
            continue;
        };
        let Some((name, _)) = rest.1.split_once('"') else {
            continue;
        };
        if name.is_empty() || name.contains(' ') {
            continue;
        }
        ops += 1;
        let payload = serde_json::json!({
            "root": root.to_string_lossy(),
            "task": TASK,
            "attempt": ATTEMPT,
            "kind": KIND,
            "slot": SLOT,
            "binding_digest": "0e".repeat(BINDING_BYTES),
            "observation": "shown",
        });
        let _ = aigentry_runtime::route(name, &payload);
        assert!(
            files_ending(&root, OBSERVED_SUFFIX_FOR_TESTS).is_empty()
                && files_ending(&root, CONFLICT_SUFFIX_FOR_TESTS).is_empty(),
            "op {name} wrote an observation record"
        );
    }
    assert!(
        ops >= 20,
        "the whole route surface must have been driven, not a handful: {ops} ops"
    );

    // 3. No write in this unit's own public surface either: the module is a
    //    reader. 13.6 — who may write is bounded by who can load the adapter
    //    module and write the store directory — is an assumption this engine
    //    cannot verify, and the module's doc states it as one.
    let module =
        fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("src/observation_record.rs"))
            .expect("the module");
    for writing in ["create_new", "OpenOptions", "fs::write", "File::create"] {
        assert!(
            !module.contains(writing),
            "the engine-side module must not be able to write a record: {writing}"
        );
    }
}

// ── 17. the preservation gaps the kernel reviewer found (U25-4, U25-5) ──

#[test]
fn c17_a_conflict_file_alone_is_a_conflict_and_never_no_record() {
    let root = root("c17");
    let _journal = reserved_row(&root, 17);
    let record = ObservationRecord::open(&root).expect("open");

    // KernelReview4 U25-5. A `.observed-conflict` with no `.observed` beside
    // it: a store restored file by file, or an `.observed` lost to a repair.
    // Answering `None` there would read a *conflict* as "nothing was ever
    // recorded", which is the one reading 13.1 forbids — an absence is
    // supposed to mean no evidence, not suppressed evidence.
    placed_by_the_adapter(
        &root,
        CONFLICT_SUFFIX_FOR_TESTS,
        SLOT,
        &observed_body(&digest(17)),
    );
    assert!(
        files_ending(&root, OBSERVED_SUFFIX_FOR_TESTS).is_empty(),
        "the winner's file is the one that is missing"
    );

    for observation in [
        record.read(TASK, ATTEMPT, KIND, SLOT).expect("read"),
        record
            .read_checked(TASK, ATTEMPT, KIND, SLOT)
            .expect("checked read"),
    ] {
        assert_eq!(
            observation,
            Observation::Conflict,
            "a preserved conflict must never read as no record"
        );
        assert!(!observation.is_settling_evidence());
    }
}
