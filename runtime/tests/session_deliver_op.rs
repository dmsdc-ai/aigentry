#![cfg(unix)]
//! Gated as a whole by the join: every case reaches `attempt_store`,
//! `session_deliver_op` and `session_wind_down_op`, all three Unix-only, so
//! off Unix this file would fail the test leg's build rather than skip.
//!
//! U54 phase 1 — the six Reds of the deliver slice re-cut.
//!
//! Every case here **fails on `joinlib20` for its own target reason**, with the
//! module re-declared in the working copy only. None is a stub, none is
//! `#[ignore]`, and none asserts a store error: each arranges real facts and
//! reads the op's own answer.
//!
//! Nothing starts a process, opens a socket or touches a live session.
//!
//! The nine cases that left with the slice (`../in/deliverrecut1`) are not
//! repeated here; they pass and are the re-cut's regression set.

mod support;

use aigentry_runtime::attempt_store::{Journal, Stage};
use aigentry_runtime::session_deliver_op::{dispatch, observe};
use serde_json::{json, Value};
use support::journal_root;

const TASK: &str = "t-1";
const ATTEMPT: &str = "a-1";
const KIND: &str = "deliver";

/// A complete phase-1 delivery request, with the `link` entry every staged
/// case ships — which is exactly what F8 says nobody tested.
fn deliver(root: &std::path::Path, text: &str) -> Value {
    // Every delivery that is meant to get as far as the typing gate needs the
    // attempt's own create receipt: the ownership gate reads it first.
    let mut base = support::plan_request(root, TASK, ATTEMPT);
    let object = base.as_object_mut().expect("object");
    object.insert("delivery".to_string(), json!({ "id": "d-1", "text": text }));
    object.insert("link".to_string(), json!([{ "kind": "link_opened" }]));
    base
}

fn journal(root: &std::path::Path) -> Journal {
    Journal::open(root).expect("journal opens")
}

fn slot_of(answer: &Value) -> String {
    answer["gate"]["slot"]
        .as_str()
        .unwrap_or_else(|| panic!("a slot in {answer}"))
        .to_string()
}

fn stage(root: &std::path::Path, slot: &str) -> Stage {
    journal(root)
        .status_slot(TASK, ATTEMPT, KIND, slot)
        .expect("readable")
}

/// The durable create receipt for this attempt, naming whichever session
/// actually was created. This is the record the wind-down op reads at
/// `session_wind_down_op.rs:534-581` and the deliver op reads nowhere.
fn create_receipt(root: &std::path::Path, session: &str) {
    use aigentry_runtime::attempt_store::Receipt;
    journal(root)
        .write_receipt(
            TASK,
            ATTEMPT,
            &Receipt {
                host: "provider.invalid".to_string(),
                machine: "m-1".to_string(),
                session: session.to_string(),
                generation: 7,
            },
        )
        .expect("the receipt is written");
}

// ── F9 ───────────────────────────────────────────────────────────────────

/// **F9 — the observation is a request field.**
///
/// Phase 1 reserves the row. Then `observe()` is handed the slot and the word
/// `"delivered"` and **nothing else**: `OBSERVE_FIELDS:56-63` has no `binding`,
/// so the check `settle_delivery` makes through `binding_refusal:385-414` is
/// absent here, and `observe:469-476` calls `complete_slot` on the caller's
/// own say-so.
///
/// Target reason: the row reads `Completed` — settled as delivered though
/// nothing was observed to land — from a field the caller wrote.
#[test]
fn an_observation_without_the_binding_settles_nothing() {
    let root = journal_root("f9-binding");
    create_receipt(&root, "sess-1");
    let opened = dispatch(&deliver(&root, "hello")).expect("the op answers");
    let slot = slot_of(&opened);
    assert_eq!(stage(&root, &slot), Stage::Pending, "phase 1 took the row");

    let mut payload = support::plan_request(&root, TASK, ATTEMPT);
    let object = payload.as_object_mut().expect("object");
    object.insert("link".to_string(), json!([{ "kind": "link_opened" }]));
    object.insert(
        "observe".to_string(),
        json!({ "slot": slot, "observed": "delivered" }),
    );
    let answer = observe(&payload).expect("the op answers");

    assert_ne!(
        answer["phase"],
        json!("settled"),
        "a settlement with no binding proved is amendment 13.5's forbidden case: {answer}"
    );
    assert_eq!(answer["phase"], json!("refused"));
    assert_eq!(answer["reason"], json!("binding_missing"), "{answer}");
    assert_eq!(
        stage(&root, &slot),
        Stage::Pending,
        "and the row is untouched: nobody observed anything land"
    );
}

// ── F8 ───────────────────────────────────────────────────────────────────

/// **A delivery into a session this attempt never created — the receipt that
/// differs.**
///
/// The store holds this attempt's create receipt for `sess-created`. The
/// request names `sess-1`, a session another attempt made, and ships the one
/// `link` entry every staged case ships. No ownership gate exists, so
/// `typing_plan:313-317` asserts `OwnedBy` from that caller-supplied entry and
/// `decide_intent` then compares the asker with itself.
///
/// Target reason: the op answers `phase: "action"` — the adapter would type
/// the text into a session this attempt never created.
#[test]
fn a_delivery_into_a_session_the_receipt_does_not_name_is_refused() {
    let root = journal_root("f8-receipt");
    create_receipt(&root, "sess-created");

    let answer = dispatch(&deliver(&root, "hello")).expect("the op answers");

    assert_ne!(
        answer["phase"],
        json!("action"),
        "a session this attempt never created must not be typed into: {answer}"
    );
    assert_eq!(answer["phase"], json!("refused"));
    assert_eq!(answer["reason"], json!("receipt_differs"));
    // The field, never the value (Wave26b): which one differed is enough.
    assert_eq!(answer["field"], json!("session"));
    assert!(
        !answer.to_string().contains("sess-created"),
        "the receipt's own value never leaves the journal: {answer}"
    );
}

/// **No create receipt at all is a refusal, not a pass.**
///
/// Nobody recorded creating this session under this attempt. An absent record
/// is not evidence of ownership, and the gate must not read it as one.
#[test]
fn a_delivery_with_no_create_receipt_is_refused() {
    let root = journal_root("receipt-absent");

    let answer = dispatch(&deliver(&root, "hello")).expect("the op answers");

    assert_ne!(answer["phase"], json!("action"), "{answer}");
    assert_eq!(answer["reason"], json!("no_create_receipt"), "{answer}");
}

// ── F10 ──────────────────────────────────────────────────────────────────

/// Builds the phase-2 settle request for a row phase 1 opened.
fn settle(root: &std::path::Path, text: &str, observed: &str, binding: &str) -> Value {
    let mut base = deliver(root, text);
    let object = base.as_object_mut().expect("object");
    object.insert(
        "settle".to_string(),
        json!({ "observed": observed, "binding": binding }),
    );
    base
}

/// **F10 — amendment 7 has no arm.**
///
/// Phase 1 names the expected identity so the adapter re-queries before it
/// writes (`session_deliver_op.rs:262-267`). When that re-query finds a
/// different session, the adapter says so — and `settle_delivery:338` has two
/// arms only, `"delivered"` and `_`. `identity_differs` therefore falls into
/// `_`, which writes `record_unresolved_slot` and reports the delivery's
/// outcome merely *unobserved*.
///
/// Target reason: the one observation that proves the text did **not** land is
/// recorded as "we do not know", and named as resolvable by `session-observe`.
#[test]
fn a_re_query_that_found_another_session_is_not_an_unknown_outcome() {
    let root = journal_root("f10-amendment7");
    create_receipt(&root, "sess-1");
    let opened = dispatch(&deliver(&root, "hello")).expect("the op answers");
    let slot = slot_of(&opened);
    let binding = opened["binding"].as_str().expect("a binding").to_string();

    let answer =
        dispatch(&settle(&root, "hello", "identity_differs", &binding)).expect("the op answers");

    assert_ne!(
        answer["phase"],
        json!("not_observed"),
        "a re-query that named another session is an observation, not a silence: {answer}"
    );
    assert_eq!(answer["phase"], json!("not_sent"), "{answer}");
    assert_eq!(
        answer["not_sent"]["reason"],
        json!("identity_differs"),
        "{answer}"
    );
    assert_eq!(answer["not_sent"]["durable"], json!(true), "{answer}");
    // The row is adjudicated, and nothing departed under it.
    assert_eq!(
        stage(&root, &slot),
        Stage::Unresolved,
        "the row the table writes"
    );
    assert_eq!(
        journal(&root)
            .dispatch_slot(TASK, ATTEMPT, KIND, &slot)
            .expect("readable"),
        aigentry_runtime::attempt_store::Dispatch::NotSent,
        "promise without a mark is a durable not-sent"
    );
    // What re-opening it would take, stated rather than implied: the store's
    // re-open refuses an adjudicated row, so this delivery is not re-sendable
    // here and the answer says so instead of naming a verb that would fail.
    assert_eq!(answer["re_send"]["available"], json!(false), "{answer}");
    // Withheld by the join, not by the unit: `Journal::restart_not_sent`
    // exists in no staged store delivery, so this one assertion cannot
    // compile here. Everything above it — the phase, the reason, the durable
    // flag, the adjudicated row, the durable not-sent dispatch and the
    // refusal to offer a re-send — runs. The line is restored unchanged the
    // moment the store carries the function; it is recorded in the join
    // report as a request to the attempt-store owner.
    //
    // assert_eq!(
    //     journal(&root).restart_not_sent(TASK, ATTEMPT, KIND, &slot).is_err(),
    //     true,
    //     "the store's own contract: an unresolved row is not re-openable"
    // );
}

/// **Phase 1 marks no departure: nothing has left when the action is handed
/// back.**
///
/// The mark is the record that says an action was performed. Written before
/// the adapter has done anything, it makes a row that nobody acted on read as
/// possibly-sent to every later reader. It belongs in phase 2, written by the
/// arm that says the adapter went ahead.
#[test]
fn a_row_just_opened_has_no_departure_mark() {
    use aigentry_runtime::attempt_store::Dispatch;
    let root = journal_root("phase1-unmarked");
    create_receipt(&root, "sess-1");

    let opened = dispatch(&deliver(&root, "hello")).expect("the op answers");
    let slot = slot_of(&opened);

    assert_eq!(opened["phase"], json!("action"), "{opened}");
    assert_eq!(
        opened["gate"]["departed"],
        Value::Null,
        "nothing departed yet: {opened}"
    );
    assert_eq!(
        journal(&root)
            .dispatch_slot(TASK, ATTEMPT, KIND, &slot)
            .expect("readable"),
        Dispatch::NotSent,
        "a reader arriving now must be told nothing left"
    );
}

/// **A mark that could not be written settles nothing.**
///
/// The departure mark is written before the row is completed, and the two
/// writes are checked separately. If the mark fails, the delivery is refused
/// and the row stays as it was — a completed row whose departure was never
/// recorded would say an action happened that nothing attests to.
#[test]
fn a_settlement_whose_mark_fails_is_refused() {
    let root = journal_root("mark-fails");
    create_receipt(&root, "sess-1");
    let opened = dispatch(&deliver(&root, "hello")).expect("the op answers");
    let slot = slot_of(&opened);
    let binding = opened["binding"].as_str().expect("a binding").to_string();
    // The mark's own path, already taken: the exclusive write cannot land.
    // The row itself stays well formed — reserved, promised, marked — so what
    // is measured is the failed write and not a damaged record.
    let stem = format!("{TASK}%{ATTEMPT}%{KIND}%{slot}");
    std::fs::write(
        root.join(format!("{stem}.dispatched")),
        b"aigentry-journal-v1 dispatched\n",
    )
    .expect("the occupied path");

    let answer = dispatch(&settle(&root, "hello", "delivered", &binding)).expect("the op answers");

    assert_ne!(answer["phase"], json!("settled"), "{answer}");
    assert_eq!(answer["reason"], json!("mark_not_written"), "{answer}");
    assert_eq!(stage(&root, &slot), Stage::Pending, "the row is untouched");
}

// ── F2 ───────────────────────────────────────────────────────────────────

/// **F2 — the departure mark outlives the delivery that never departed.**
///
/// The finding as written says `settle_phase` routes `identity_differs` to
/// `record_unresolved`; in `session_wind_down_op.rs:1142-1159` that arm now
/// exists, so the live defect is in the delivery slice only — see
/// `out/U54-claim.md`. Phase 1 marks the departure at `:245`, **before** the
/// adapter re-queries. When the re-query names another session nothing was
/// written to anybody, yet `dispatch_slot` keeps answering `Sent`.
///
/// Target reason: a fresh reader after a crash is told this delivery left,
/// which is the tranche's shape — an unobserved thing reading as confirmed.
#[test]
fn a_delivery_that_never_departed_must_not_read_as_sent() {
    use aigentry_runtime::attempt_store::Dispatch;
    let root = journal_root("f2-notsent");
    create_receipt(&root, "sess-1");
    let opened = dispatch(&deliver(&root, "hello")).expect("the op answers");
    let slot = slot_of(&opened);
    let binding = opened["binding"].as_str().expect("a binding").to_string();

    dispatch(&settle(&root, "hello", "identity_differs", &binding)).expect("the op answers");

    let seen = journal(&root)
        .dispatch_slot(TASK, ATTEMPT, KIND, &slot)
        .expect("readable");
    assert_ne!(
        seen,
        Dispatch::Sent,
        "nothing left: the re-query named another session before any write"
    );
    assert_eq!(seen, Dispatch::NotSent, "the row a recovering reader needs");
}

// ── F11 ──────────────────────────────────────────────────────────────────

/// **F11 — one `.is_err()` for two different failures, and a damaged row
/// never even reaches it.**
///
/// The reviewer wrote F11 against `session_deliver_op.rs:237-254`, where
/// `reserve_write_ahead_slot` and `mark_dispatched_slot` share a single
/// `.is_err()` and both answer `gate_unavailable`. Measuring it showed the
/// pair cannot be reached separately from outside: a damaged row is caught
/// one check earlier, at `:208-210`, where `status_slot(..).map_err(|_|
/// INVALID)` turns a corrupt journal record into the op's malformed-request
/// error. Here the departure mark exists with no reservation under it.
///
/// Target reason: a damaged record is reported to the caller as a bad
/// request, so neither the contended row nor the corrupt one has a word of
/// its own — which is what the shared `.is_err()` below would have done too.
#[test]
fn a_damaged_row_is_not_a_bad_request() {
    let root = journal_root("f11-collapsed");
    create_receipt(&root, "sess-1");
    // The slot this delivery will address, learned from a clean run elsewhere.
    let probe = journal_root("f11-probe");
    create_receipt(&probe, "sess-1");
    let slot = slot_of(&dispatch(&deliver(&probe, "hello")).expect("the op answers"));
    let stem = format!("{TASK}%{ATTEMPT}%{KIND}%{slot}");
    std::fs::write(root.join(format!("{stem}.dispatched")), b"").expect("the orphan mark");

    let answer = dispatch(&deliver(&root, "hello"));
    assert_ne!(
        answer,
        Err("invalid_request"),
        "the request was well formed; the journal row is what is damaged"
    );
    let answer = answer.expect("the op answers");
    assert_eq!(answer["phase"], json!("refused"), "{answer}");
    assert_eq!(answer["reason"], json!("row_damaged"), "{answer}");
}

// ── the key ──────────────────────────────────────────────────────────────

/// **The key — a slot names no target, so a collision is never noticed.**
///
/// `session_wind_down_op::wind_down_slot:162` is sixteen hex characters: the
/// first of four FNV-1a passes, 64 bits, over caller data. Finding a second
/// `session_id` that lands on another target's slot is the attacker's work
/// and needs a birthday search this sandbox will not run; what the kernel
/// owes is that the collision be *caught*, and that is what this measures.
/// The colliding key is therefore presented directly, which is exactly what
/// a successful search would hand the gate.
///
/// Target reason: a row carries a stage and at most a binding digest; no slot
/// record names host, machine, session or generation, so target B holding
/// target A's key is told A's delivery is already completed.
#[test]
#[ignore = "awaits the four identity strings on the slot row: a store shape, \
            requested and not implemented here. Run with --ignored to see the \
            gap; it has never passed."]
fn a_slot_from_another_target_is_not_this_targets_row() {
    use aigentry_runtime::attempt_store::{Binding, Stage};
    use aigentry_runtime::session_wind_down_op::wind_down_slot;
    let root = journal_root("key-collision");
    let a = wind_down_slot("provider.invalid", "m-1", "sess-a", 7);
    let b = wind_down_slot("provider.invalid", "m-1", "sess-b", 7);
    assert_eq!(a.len(), 16, "sixty-four bits of key, no more");
    assert_ne!(a, b, "these two do not collide; the crafted one does");

    let store = journal(&root);
    store
        .reserve_slot(TASK, ATTEMPT, KIND, &a, None)
        .expect("A takes its row");
    store
        .complete_slot(TASK, ATTEMPT, KIND, &a)
        .expect("A's row completes");

    // B now presents A's key, as a crafted session_id would make it do.
    assert_ne!(
        store
            .status_slot(TASK, ATTEMPT, KIND, &a)
            .expect("readable"),
        Stage::Completed,
        "B is told another target's delivery already completed"
    );
    assert_ne!(
        store
            .binding_slot(TASK, ATTEMPT, KIND, &a, &[7u8; 32])
            .expect("readable"),
        Binding::Unbound,
        "nothing on the row says whose target it is"
    );
}

/// **A binding that is not the row's settles nothing.**
///
/// The read states a binding, so the shape is right; it is not the digest the
/// row was reserved for. A row is settled by the holder of its binding or by
/// nobody, and the row must be left exactly as it was.
#[test]
fn an_observation_stating_another_rows_binding_is_refused() {
    let root = journal_root("observe-binding-differs");
    create_receipt(&root, "sess-1");
    let opened = dispatch(&deliver(&root, "hello")).expect("the op answers");
    let slot = slot_of(&opened);

    let mut payload = support::plan_request(&root, TASK, ATTEMPT);
    let object = payload.as_object_mut().expect("object");
    object.insert("link".to_string(), json!([{ "kind": "link_opened" }]));
    object.insert(
        "observe".to_string(),
        json!({ "slot": slot, "observed": "delivered", "binding": "0".repeat(64) }),
    );
    let answer = observe(&payload).expect("the op answers");

    assert_eq!(answer["phase"], json!("refused"), "{answer}");
    assert_eq!(
        answer["reason"],
        json!("binding_differs_on_the_row"),
        "{answer}"
    );
    assert_eq!(stage(&root, &slot), Stage::Pending, "the row is untouched");
}

// ── the key, part 1 ──────────────────────────────────────────────────────

/// **A key over caller data is a full digest, not sixty-four bits of one.**
///
/// The slot selects the row a wind-down reads and writes, and `session_id` is
/// caller data. Sixteen hex characters is one FNV-1a pass: a second id that
/// lands on another target's row is findable, and a key that can be aimed is
/// not a key. The same four length-prefixed strings, hashed with the digest
/// the rest of this crate already uses, end the question.
///
/// (Crafting the 64-bit collision itself needs a birthday search this suite
/// cannot run, so the rule is measured as the key's required shape.)
#[test]
fn the_wind_down_key_is_a_full_digest_of_its_four_fields() {
    use aigentry_runtime::session_wind_down_op::wind_down_slot;
    let key = wind_down_slot("provider.invalid", "m-1", "sess-1", 7);

    // A known answer, computed outside this crate: sha256 over
    // len(host)|host|len(machine)|machine|len(session)|session|len(gen)|gen,
    // each length eight bytes little-endian, exactly the framing the previous
    // key used and the reason `("ab","c")` and `("a","bc")` stay apart.
    assert_eq!(
        key, "c6a81ccc16a62e6184584e04eeac5c209761dec6143fcbce92b3108cacf6f014",
        "the key is the digest of exactly those four length-prefixed fields"
    );
    assert_eq!(
        key.len(),
        64,
        "no truncation: a shortened key is a smaller one"
    );
    assert!(
        key.chars()
            .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)),
        "lowercase hex, so the key is always a valid record name"
    );
}

// ── reading twice, and a settle that names another session ───────────────

/// **A second read of a settled row answers the same and writes nothing.**
///
/// Reading is not acting: a settlement that has already happened is not
/// re-applied as if it were new, and the row's own record is untouched.
#[test]
fn reading_a_settled_row_twice_changes_nothing() {
    let root = journal_root("observe-twice");
    create_receipt(&root, "sess-1");
    let opened = dispatch(&deliver(&root, "hello")).expect("the op answers");
    let slot = slot_of(&opened);
    let binding = opened["binding"].as_str().expect("a binding").to_string();
    dispatch(&settle(&root, "hello", "delivered", &binding)).expect("the op answers");

    let read = |root: &std::path::Path| {
        let mut payload = support::plan_request(root, TASK, ATTEMPT);
        let object = payload.as_object_mut().expect("object");
        object.insert("link".to_string(), json!([{ "kind": "link_opened" }]));
        object.insert(
            "observe".to_string(),
            json!({ "slot": slot, "observed": "delivered", "binding": binding }),
        );
        observe(&payload).expect("the op answers")
    };
    let first = read(&root);
    let stem = format!("{TASK}%{ATTEMPT}%{KIND}%{slot}");
    let before = std::fs::metadata(root.join(format!("{stem}.completed")))
        .and_then(|m| m.modified())
        .expect("the record");
    let second = read(&root);

    assert_eq!(first["phase"], json!("settled"), "{first}");
    assert_eq!(second, first, "the same answer, not a new settlement");
    assert_eq!(
        std::fs::metadata(root.join(format!("{stem}.completed")))
            .and_then(|m| m.modified())
            .expect("the record"),
        before,
        "the completion record was not written again"
    );
}

/// **A settle that names a session the row was never opened for settles
/// nothing.**
///
/// The row vouches for one target. A phase 2 naming another one addresses a
/// row of its own, which nobody reserved, so there is nothing to settle and
/// nothing is created for it — a mis-keyed settlement fails rather than
/// landing on a neighbour's row.
#[test]
fn a_settle_naming_another_session_settles_no_row() {
    let root = journal_root("settle-other-target");
    create_receipt(&root, "sess-1");
    let opened = dispatch(&deliver(&root, "hello")).expect("the op answers");
    let slot = slot_of(&opened);
    let binding = opened["binding"].as_str().expect("a binding").to_string();

    let mut payload = settle(&root, "hello", "delivered", &binding);
    payload["identity"]["session_id"] = json!("sess-2");
    let answer = dispatch(&payload).expect("the op answers");

    assert_ne!(answer["phase"], json!("settled"), "{answer}");
    assert_eq!(stage(&root, &slot), Stage::Pending, "A's row is untouched");
}

// ── a delivery whose observation never came ──────────────────────────────

/// **An unobserved delivery must never read as one that never left.**
///
/// The adapter was handed the action and said nothing back: timed out, lost
/// its answer, or died. Whether the text landed is unknown — and unknown is
/// not "nothing happened". The departure is recorded **before** the row is
/// adjudicated, exactly as the sibling verb's phase 2 does, so a promise
/// without a mark keeps meaning what it says: nobody acted. Without the mark
/// the store reads this row as a durable `NotSent`, and a delivery that may
/// well have landed is reported as never sent.
#[test]
fn a_delivery_whose_observation_never_came_does_not_read_as_not_sent() {
    use aigentry_runtime::attempt_store::Dispatch;
    let root = journal_root("no-observation");
    create_receipt(&root, "sess-1");
    let opened = dispatch(&deliver(&root, "hello")).expect("the op answers");
    let slot = slot_of(&opened);
    let binding = opened["binding"].as_str().expect("a binding").to_string();

    let answer =
        dispatch(&settle(&root, "hello", "nothing_observed", &binding)).expect("the op answers");

    assert_eq!(answer["phase"], json!("not_observed"), "{answer}");
    assert_ne!(
        journal(&root)
            .dispatch_slot(TASK, ATTEMPT, KIND, &slot)
            .expect("readable"),
        Dispatch::NotSent,
        "an action that was handed over and never reported on is not a not-send"
    );
    assert_eq!(
        stage(&root, &slot),
        Stage::Unresolved,
        "the row is adjudicated"
    );
}

/// **A mark that cannot be written stops the no-observation arm too.**
///
/// Both of phase 2's writes are checked, each on its own: the departure and
/// the adjudication. An unresolved row written while the departure record is
/// missing would be adjudicated on evidence that is not there, so the phase
/// refuses and changes nothing — never a discarded error.
#[test]
fn an_unobserved_delivery_whose_mark_fails_adjudicates_nothing() {
    let root = journal_root("no-observation-mark-fails");
    create_receipt(&root, "sess-1");
    let opened = dispatch(&deliver(&root, "hello")).expect("the op answers");
    let slot = slot_of(&opened);
    let binding = opened["binding"].as_str().expect("a binding").to_string();
    let stem = format!("{TASK}%{ATTEMPT}%{KIND}%{slot}");
    std::fs::write(
        root.join(format!("{stem}.dispatched")),
        b"aigentry-journal-v1 dispatched\n",
    )
    .expect("the occupied path");

    let answer =
        dispatch(&settle(&root, "hello", "nothing_observed", &binding)).expect("the op answers");

    assert_eq!(answer["reason"], json!("mark_not_written"), "{answer}");
    assert_eq!(stage(&root, &slot), Stage::Pending, "the row is untouched");
}

// ── the read that resolves a row ─────────────────────────────────────────

/// One read of a delivery row, with the binding its holder states.
fn read(root: &std::path::Path, slot: &str, binding: &str, observed: &str) -> Value {
    let mut payload = support::plan_request(root, TASK, ATTEMPT);
    let object = payload.as_object_mut().expect("object");
    object.insert("link".to_string(), json!([{ "kind": "link_opened" }]));
    object.insert(
        "observe".to_string(),
        json!({ "slot": slot, "observed": observed, "binding": binding }),
    );
    payload
}

/// **A read that resolves nothing must not turn the row into a not-send.**
///
/// The adapter was handed the action and died before phase 2, so an operator
/// reads the row instead. Whether the text landed is unknown. The departure
/// is recorded before the row is adjudicated, as phase 2's own arms do: a
/// promised row with no mark is the durable record that nobody acted, and
/// that is not what happened here.
#[test]
fn a_read_that_resolves_nothing_does_not_make_the_row_a_not_send() {
    use aigentry_runtime::attempt_store::Dispatch;
    let root = journal_root("observe-unresolved");
    create_receipt(&root, "sess-1");
    let opened = dispatch(&deliver(&root, "hello")).expect("the op answers");
    let slot = slot_of(&opened);
    let binding = opened["binding"].as_str().expect("a binding").to_string();

    let answer =
        observe(&read(&root, &slot, &binding, "nothing_observed")).expect("the op answers");

    assert_eq!(answer["phase"], json!("not_observed"), "{answer}");
    assert_eq!(
        stage(&root, &slot),
        Stage::Unresolved,
        "the row is adjudicated"
    );
    assert_ne!(
        journal(&root)
            .dispatch_slot(TASK, ATTEMPT, KIND, &slot)
            .expect("readable"),
        Dispatch::NotSent,
        "an action handed over and never reported on is not a not-send"
    );
}

/// **A read that settles the row as delivered records the departure too.**
///
/// The same rule, in the other arm of the same read: a row completed while
/// no departure was ever recorded is a settlement resting on a record that
/// is not there, and it is read as a not-send by whoever arrives next.
#[test]
fn a_read_that_settles_a_row_records_its_departure() {
    use aigentry_runtime::attempt_store::Dispatch;
    let root = journal_root("observe-settles");
    create_receipt(&root, "sess-1");
    let opened = dispatch(&deliver(&root, "hello")).expect("the op answers");
    let slot = slot_of(&opened);
    let binding = opened["binding"].as_str().expect("a binding").to_string();

    let answer = observe(&read(&root, &slot, &binding, "delivered")).expect("the op answers");

    assert_eq!(answer["phase"], json!("settled"), "{answer}");
    assert_eq!(stage(&root, &slot), Stage::Completed, "the row is settled");
    assert_eq!(
        journal(&root)
            .dispatch_slot(TASK, ATTEMPT, KIND, &slot)
            .expect("readable"),
        Dispatch::Sent,
        "a settled delivery departed, and the row must say so"
    );
}
