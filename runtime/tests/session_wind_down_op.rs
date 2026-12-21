//! `session-wind-down` — detach, release, stop, confirm_stop.
//!
//! Nothing here starts a process, opens a socket or touches a live session.
//! Every case goes through `route`, which is the only way a user command
//! reaches this op.
//!
//! **plat2 §1: the whole suite is Unix-only, stated at the top.** Every case
//! here reaches `attempt_store::Journal`, which `lib.rs` declares under
//! `#[cfg(unix)]`; ungated, a Windows job got a compile error for the binary —
//! the suite neither passing nor failing and `cargo test` stopping — instead
//! of an honest absence. The three sibling journal suites
//! (`host_attempt.rs`, `journal_recovery.rs`, `restart_acceptance.rs`) already
//! say it this way. Nothing is split out: a wind-down phase without its row is
//! not this op, so there is no kernel-only remainder to keep running.
#![cfg(unix)]

mod support;

use aigentry_runtime::attempt_store::Stage;
use serde_json::{json, Value};
use support::journal_root;

const TASK: &str = "t-1";
const ATTEMPT: &str = "a-1";

fn ask(payload: &Value) -> Value {
    aigentry_runtime::route("session-wind-down", payload).expect("the op answers")
}

/// A complete phase-1 request. Every value is a dummy.
fn request(root: &std::path::Path, verb: &str) -> Value {
    let mut base = support::plan_request(root, TASK, ATTEMPT);
    let object = base.as_object_mut().expect("object");
    object.insert("verb".to_string(), json!(verb));
    // What the adapter saw of the link. A single `link_opened` is a live link
    // this attempt owns.
    object.insert("link".to_string(), json!([{ "kind": "link_opened" }]));
    base
}

/// The adapter's re-query receipt, naming the target the request is about.
/// `host` is the **machine** the session runs on, which is the kernel's own
/// `host`; the provider endpoint is a different field and not this one.
fn matching_receipt() -> Value {
    json!({ "host": "m-1", "session_id": "sess-1", "generation": 7 })
}

/// Give this attempt the durable create receipt amendment 10 asks ownership to
/// rest on.
///
/// Until store12 this was a **completed `create` row** and nothing more, which
/// said only *that* this attempt created a session — not *which* one. store12
/// carries the identity itself (`write_receipt`, `attempt_store.rs:1030`), so
/// the fixture writes the real thing and the three cases below can name a
/// receipt for another session, another machine, or none at all.
fn own_the_session(root: &std::path::Path) {
    // `host` is the provider endpoint the session was reached through,
    // `machine` the machine it runs on — the two fields store12's receipt keeps
    // apart, and `support::plan_request` states both.
    receipt_for(root, "provider.invalid", "m-1", "sess-1", 7);
}

fn receipt_for(root: &std::path::Path, host: &str, machine: &str, session: &str, generation: u64) {
    let journal = aigentry_runtime::attempt_store::Journal::open(root).expect("journal opens");
    journal.reserve(TASK, ATTEMPT, "create").expect("reserved");
    journal
        .complete(TASK, ATTEMPT, "create")
        .expect("completed");
    journal
        .write_receipt(
            TASK,
            ATTEMPT,
            &aigentry_runtime::attempt_store::Receipt {
                host: host.to_string(),
                machine: machine.to_string(),
                session: session.to_string(),
                generation,
            },
        )
        .expect("receipt written");
}

/// Release the link, so a stop carries `ConfirmHostAndGeneration`.
fn released(payload: &mut Value) {
    payload["link"] = json!([{ "kind": "link_opened" }, { "kind": "link_closed" }]);
}

// ---------------------------------------------------------------- D04-X
//
// A stop for another owner or another generation performs **zero actions**.
// "Zero" is the whole claim: not refused after acting, not reserved and then
// rolled back. Each case below asserts both that no action is named and that
// no row was written.

fn journal(root: &std::path::Path) -> aigentry_runtime::attempt_store::Journal {
    aigentry_runtime::attempt_store::Journal::open(root).expect("journal opens")
}

/// The slot every row of this attempt's default target lives in (Wave26b F3).
fn slot() -> String {
    aigentry_runtime::session_wind_down_op::wind_down_slot("provider.invalid", "m-1", "sess-1", 7)
}

/// The stage of one verb's own row, for the default target.
fn row(root: &std::path::Path, kind: &str) -> Stage {
    journal(root)
        .status_slot(TASK, ATTEMPT, kind, &slot())
        .expect("readable")
}

fn stop_row(root: &std::path::Path) -> aigentry_runtime::attempt_store::Stage {
    row(root, "stop")
}

/// Another owner: this attempt holds no durable create receipt, so amendment
/// 10's rule applies — not owned, and nothing is named.
#[test]
fn d04x_a_stop_without_a_durable_create_receipt_names_no_action() {
    let root = journal_root("d04x-unowned");
    let mut payload = request(&root, "stop");
    payload["requery"] = matching_receipt();

    let answer = ask(&payload);
    assert_eq!(answer["phase"], "refused");
    assert_eq!(answer["reason"], "not_owned");
    assert_eq!(answer["evidence"]["rule"], "no_create_receipt");
    assert!(answer.get("action").is_none(), "no action may be named");
    assert_eq!(
        stop_row(&root),
        aigentry_runtime::attempt_store::Stage::Absent,
        "and no row was written: the refusal came before the reservation"
    );
}

/// Another generation wearing the same id. The receipt is what exposes it, and
/// the answer reports both identities without acting on either.
#[test]
fn d04x_a_stop_whose_requery_shows_another_generation_names_no_action() {
    let root = journal_root("d04x-generation");
    own_the_session(&root);
    let mut payload = request(&root, "stop");
    released(&mut payload);
    payload["requery"] = json!({ "host": "m-1", "session_id": "sess-1", "generation": 9 });

    let answer = ask(&payload);
    assert_eq!(answer["phase"], "refused");
    assert_eq!(answer["reason"], "identity_differs");
    assert_eq!(answer["expected"]["generation"], 7);
    assert_eq!(answer["observed"]["generation"], 9);
    assert!(answer.get("action").is_none());
    assert_eq!(
        stop_row(&root),
        aigentry_runtime::attempt_store::Stage::Absent
    );
}

/// Another host answering for the id is the same finding under a different
/// field, and is not tolerated as a near miss.
#[test]
fn d04x_a_stop_whose_requery_shows_another_host_names_no_action() {
    let root = journal_root("d04x-host");
    own_the_session(&root);
    let mut payload = request(&root, "stop");
    released(&mut payload);
    payload["requery"] =
        json!({ "host": "elsewhere.invalid", "session_id": "sess-1", "generation": 7 });

    let answer = ask(&payload);
    assert_eq!(answer["reason"], "identity_differs");
    assert!(answer.get("action").is_none());
    assert_eq!(
        stop_row(&root),
        aigentry_runtime::attempt_store::Stage::Absent
    );
}

// ===========================================================================
// Wave26b Group 1 (c): the three rejections, each the reviewer's own input
// ===========================================================================

/// **F2 — a KNOWN not-sent must settle as not sent, never as Unresolved.**
///
/// The reviewer's input, verbatim: a stop reserved at generation 7; the adapter
/// re-queries, sees another identity and performs **nothing**; phase 2 states
/// `observed: "identity_differs"`. Before this cut that wrote the *same* record
/// as the no-observation case, so every later phase 1 `stop` for the attempt —
/// including the correct one — was answered `confirm_only` forever, and the
/// distinction survived only in a JSON string.
#[test]
fn f2_a_known_not_sent_does_not_block_the_correct_stop() {
    let root = journal_root("f2-known-not-sent");
    own_the_session(&root);

    let mut payload = request(&root, "stop");
    released(&mut payload);
    payload["requery"] = matching_receipt();
    let first = ask(&payload);
    assert_eq!(first["phase"], "action", "{first}");

    // The adapter re-queried, saw another identity, and sent nothing.
    let mut settle = request(&root, "stop");
    settle["settle"] = json!({
        "binding": first["binding"],
        "observed": "identity_differs"
    });
    let settled = ask(&settle);
    assert_eq!(settled["phase"], "settled", "{settled}");
    assert_eq!(settled["observed"], "not_performed_identity_differs");

    // **The claim: nothing was sent, and the journal says so durably** — not
    // "unknown", which is what `Unresolved` alone means.
    assert_eq!(
        settled["gate"], "not_sent",
        "a known not-sent is its own answer, not the no-observation one"
    );

    // And **the correct stop is nameable**: the re-query saw another
    // generation, so the session that is actually there is the next one, and a
    // stop naming it is a different target with a row of its own. Before this
    // cut the attempt was answered `confirm_only` for every later stop, that one
    // included, because the row was keyed without the target at all.
    // The attempt that **owns** the re-issued session is the one that created
    // it — not this one, which created generation 7 and has the receipt to
    // prove it. So the correct stop is named by that attempt, on its own row.
    // (This attempt asking for generation 8 is refused `not_owned`, which is
    // amendment 10 doing its job and is asserted below.)
    let mut again = request(&root, "stop");
    again["identity"]["attempt"] = json!("a-2");
    again["identity"]["generation"] = json!(8);
    released(&mut again);
    again["requery"] = json!({ "host": "m-1", "session_id": "sess-1", "generation": 8 });
    {
        let journal = journal(&root);
        journal.reserve("t-1", "a-2", "create").expect("reserved");
        journal.complete("t-1", "a-2", "create").expect("completed");
        journal
            .write_receipt(
                "t-1",
                "a-2",
                &aigentry_runtime::attempt_store::Receipt {
                    host: "provider.invalid".to_string(),
                    machine: "m-1".to_string(),
                    session: "sess-1".to_string(),
                    generation: 8,
                },
            )
            .expect("receipt written");
    }
    let retry = ask(&again);
    assert_eq!(
        retry["phase"], "action",
        "a stop that was never sent must leave the correct one nameable: {retry}"
    );

    // And this attempt cannot name it: it created generation 7, not 8.
    let mut wrong = request(&root, "stop");
    wrong["identity"]["generation"] = json!(8);
    released(&mut wrong);
    wrong["requery"] = json!({ "host": "m-1", "session_id": "sess-1", "generation": 8 });
    let refused = ask(&wrong);
    assert_eq!(refused["reason"], "not_owned", "{refused}");
}

/// **F3 — the stop row must be keyed to the target it stopped.**
///
/// The reviewer's input: `(t1,a1)` stops session A and settles it; the same
/// attempt asks to stop session **B** with a valid receipt. Before this cut the
/// row was keyed `(task, attempt, "stop")` with no target, so B was answered
/// `already_completed` for a session nobody ever stopped — while amendment 9's
/// digest already separated the two requests and nothing keyed by it was read.
#[test]
fn f3_a_completed_stop_of_one_session_does_not_answer_for_another() {
    let root = journal_root("f3-row-key");
    own_the_session(&root);

    // Stop A, and settle it with the service's own answer.
    let mut payload = request(&root, "stop");
    released(&mut payload);
    payload["requery"] = matching_receipt();
    let first = ask(&payload);
    assert_eq!(first["phase"], "action", "{first}");
    let mut settle = request(&root, "stop");
    settle["link"] = json!([
        { "kind": "link_opened" },
        { "kind": "stop_requested" },
        { "kind": "stop_confirmed" }
    ]);
    settle["settle"] = json!({ "binding": first["binding"], "observed": "stopped" });
    assert_eq!(ask(&settle)["phase"], "settled");

    // Now the same attempt asks about **B**, with a receipt that matches B.
    let mut other = request(&root, "stop");
    other["identity"]["session_id"] = json!("sess-B");
    released(&mut other);
    other["requery"] = json!({ "host": "m-1", "session_id": "sess-B", "generation": 7 });
    let answer = ask(&other);

    assert_ne!(
        answer["phase"], "already_completed",
        "A's completed row must not answer for B: {answer}"
    );
}

/// **The reachable ownership attack**, as the reviewer set it up: a completed
/// create row for A, `verb: "stop"`, `identity.session_id: "B"`, a non-empty
/// `link` and an honest `requery` that matches B.
///
/// The boundary must refuse **before the kernel is asked**, from the store's
/// own create receipt, and name the field — never the value.
#[test]
fn the_receipt_refuses_a_stop_of_a_session_this_attempt_never_created() {
    let root = journal_root("attack-own-other");
    // The receipt this attempt really holds names A.
    receipt_for(&root, "provider.invalid", "m-1", "sess-A", 7);

    let mut payload = request(&root, "stop");
    payload["identity"]["session_id"] = json!("sess-B");
    payload["link"] = json!([{ "kind": "link_opened" }]);
    payload["requery"] = json!({ "host": "m-1", "session_id": "sess-B", "generation": 7 });
    let answer = ask(&payload);

    assert_eq!(answer["phase"], "refused", "{answer}");
    assert_eq!(answer["reason"], "not_owned");
    assert_eq!(answer["evidence"]["rule"], "receipt_names_another_session");
    assert!(answer.get("action").is_none(), "no action may be named");
    // The field is named; neither identity is printed back as a value the
    // caller could learn something from.
    let printed = answer.to_string();
    assert!(
        !printed.contains("sess-A"),
        "the refusal must not print the other identity: {printed}"
    );
}

/// **The adapter's §3**: after a crash a fresh process has no stop binding in
/// memory, so `confirm_stop`'s phase 1 must hand it the stop row's own digest.
#[test]
fn sessad1_confirm_stop_phase_one_names_the_stop_rows_binding() {
    let root = journal_root("sessad1-confirm-binding");
    lose_a_stop(&root);

    // A fresh process: nothing is carried from the stop's phase 1 but the
    // request itself.
    let mut payload = request(&root, "confirm_stop");
    payload["requery"] = matching_receipt();
    let answer = ask(&payload);

    assert_eq!(answer["phase"], "action", "{answer}");
    let settles = &answer["settles"];
    assert_eq!(settles["kind"], "stop", "{answer}");
    let stop_binding = settles["binding"].as_str().expect("the stop row's binding");
    assert_eq!(stop_binding.len(), 64, "64 lowercase hex characters");

    // And it is the digest the stop row really carries: settling with it works.
    let mut settle = request(&root, "confirm_stop");
    settle["link"] = json!([
        { "kind": "link_opened" },
        { "kind": "stop_requested" },
        { "kind": "stop_confirmed" }
    ]);
    settle["settle"] = json!({ "binding": answer["binding"], "observed": "stopped" });
    assert_eq!(ask(&settle)["phase"], "settled");
    assert_eq!(stop_row(&root), Stage::Completed);
}

// -------------------------------------------- Wave26b F4: the kind, both ends
//
// The reviewer's integration finding, pinned end to end: once c6g lands,
// `confirmable()` can never satisfy `session_link.rs:994` unless the
// observation readers carry `stop_requested`. **Both readers carry it in this
// cut** — `session_wind_down_op::link_observations:325` and `lib.rs:465` — and
// the case below walks the whole journey rather than asserting either reader
// in isolation: a reader that parses a kind nobody acts on proves nothing.

/// A stop whose answer is lost, confirmed afterwards, **completes its row**.
/// This is the case that would have failed for every `confirm_stop` if only one
/// of the two readers had been taught the kind.
#[test]
fn f4_a_stop_row_completes_after_c6g_end_to_end() {
    let root = journal_root("f4-end-to-end");
    // phase 1 stop, then a phase 2 with no observation: the answer was lost.
    lose_a_stop(&root);
    assert_eq!(stop_row(&root), Stage::Unresolved);

    // phase 1 confirm_stop, then phase 2 with the service's own answer.
    let binding = confirm_phase_one(&root);
    let mut settle = request(&root, "confirm_stop");
    settle["link"] = json!([
        { "kind": "link_opened" },
        { "kind": "stop_requested" },
        { "kind": "stop_confirmed" }
    ]);
    settle["settle"] = json!({ "binding": binding, "observed": "stopped" });
    let answer = ask(&settle);

    assert_eq!(answer["phase"], "settled", "{answer}");
    assert_eq!(
        stop_row(&root),
        Stage::Completed,
        "the stop row completes, which is what F4 says c6g would otherwise block"
    );
    assert_eq!(row(&root, "confirm_stop"), Stage::Completed);
}

/// And the **other** reader, over the same kind, through the route it serves.
///
/// The second reader is `lib.rs`'s own, behind the `session-link` arm — not the
/// plan op, as my first cut of this case assumed; that mistake cost one
/// `invalid_request` and is why the case names the op it actually exercises.
#[test]
fn f4_the_link_routes_reader_also_takes_the_kind() {
    let target = json!({ "host": "m-1", "session_id": "sess-1", "generation": 7 });
    let payload = json!({
        "asker": { "task": TASK, "attempt": ATTEMPT },
        "approved_host": "m-1",
        "current": target,
        // link1: the evidence names the session it was observed for, and the
        // reader requires it — `ownership_identity_is_required` otherwise.
        "ownership": {
            "kind": "owned_by",
            "attempt": { "task": TASK, "attempt": ATTEMPT },
            "identity": target
        },
        "observations": [
            { "kind": "link_opened", "target": target },
            { "kind": "stop_requested", "target": target }
        ],
        "intent": { "kind": "confirm_stop", "target": target }
    });
    let answer = aigentry_runtime::route("session-link", &payload).expect("the link route answers");
    assert_eq!(
        answer["stop_requested"], true,
        "the link route's reader must take `stop_requested` too: {answer}"
    );
}

/// **Wave28b F7, the reviewer's input run verbatim.** An honest adapter reports
/// `observed: "stopped"` with `link: [{"kind":"stop_confirmed"}]` and **no**
/// `stop_requested` — because the adapter never requested the stop; this engine
/// did, in phase 1, and recorded it in a row of its own.
///
/// Run on joinlib18 + sessionops4 **before** any change, to answer the question
/// as asked: it was **still Red** — `refused` / `stop_not_requested`, the stop
/// row left `Unresolved`, a correct stop settling as a refusal
/// (`joinlib19-logs/010-f7-red.log`). SessionOps4 did not close it; JoinLib17's
/// fix was in `host.rs::stop`, the in-process path, and the split-phase op had
/// no equivalent.
#[test]
fn f7_a_confirmation_from_an_adapter_that_did_not_itself_request_the_stop() {
    let root = journal_root("f7-adapter-honest");
    lose_a_stop(&root);
    let binding = confirm_phase_one(&root);

    let mut settle = request(&root, "confirm_stop");
    // Exactly the reviewer's link array: the service's answer and nothing else.
    settle["link"] = json!([{ "kind": "stop_confirmed" }]);
    settle["settle"] = json!({ "binding": binding, "observed": "stopped" });
    let answer = ask(&settle);

    assert_eq!(answer["phase"], "settled", "{answer}");
    assert_eq!(
        stop_row(&root),
        Stage::Completed,
        "the engine reserved the stop, so it supplies that fact itself"
    );
}

/// And the fact is the **journal's**, not the caller's: stating
/// `stop_requested` with no row of this attempt's own earns nothing.
#[test]
fn f7_a_caller_stating_the_request_without_a_row_is_still_refused() {
    let root = journal_root("f7-caller-claim");
    own_the_session(&root);

    // No phase 1 for this target, so no stop row — only the caller's word.
    let mut payload = request(&root, "confirm_stop");
    payload["link"] = json!([
        { "kind": "link_opened" },
        { "kind": "stop_requested" },
        { "kind": "stop_confirmed" }
    ]);
    let answer = ask(&payload);
    assert_eq!(answer["phase"], "refused", "{answer}");
    assert_eq!(answer["reason"], "no_stop_to_confirm");
}

// ------------------------------------------------- ownership, from the receipt
//
// The three cases `out/host17-store-request.md` left waiting. Each needed a
// durable record of **which** session this attempt created; store12's receipt
// carries host, machine, session and generation, so each can now be written.
//
// Call names: the store publishes `write_receipt` / `receipt`
// (`attempt_store.rs:1030`, `:1064`) where my request asked for
// `put_create_receipt` / `create_receipt`, and the identity field is `session`
// where I wrote `session_id`; there are no `task` / `attempt` fields, because
// those are the key. The store's names are the ones used here.

/// (1) **No receipt at all is not owned.** A completed `create` row on its own
/// is not a receipt: it says this attempt created *a* session, never which.
#[test]
fn a_create_row_without_a_receipt_owns_nothing() {
    let root = journal_root("own-row-only");
    let journal = journal(&root);
    journal.reserve(TASK, ATTEMPT, "create").expect("reserved");
    journal
        .complete(TASK, ATTEMPT, "create")
        .expect("completed");

    let mut payload = request(&root, "stop");
    payload["requery"] = matching_receipt();
    let answer = ask(&payload);
    assert_eq!(answer["phase"], "refused");
    assert_eq!(answer["reason"], "not_owned");
    assert_eq!(answer["evidence"]["rule"], "no_create_receipt");
    assert_eq!(stop_row(&root), Stage::Absent, "nothing was reserved");
}

/// (2) **A receipt naming another session owns nothing.** This is the case the
/// row alone could never see: the attempt really did create something, and the
/// session it is now winding down is not it.
#[test]
fn a_receipt_for_another_session_owns_nothing() {
    let root = journal_root("own-other-session");
    receipt_for(&root, "provider.invalid", "m-1", "sess-other", 7);

    let mut payload = request(&root, "stop");
    payload["requery"] = matching_receipt();
    let answer = ask(&payload);
    assert_eq!(answer["reason"], "not_owned", "{answer}");
    assert_eq!(answer["evidence"]["rule"], "receipt_names_another_session");
    // The field is named; the value it holds is not printed back.
    assert_eq!(answer["evidence"]["field"], "session");
    assert!(!answer.to_string().contains("sess-other"));
    assert!(answer.get("action").is_none());
    assert_eq!(stop_row(&root), Stage::Absent);
}

/// (3) **A receipt naming another machine owns nothing**, even for the right
/// session id and generation. A session id is not unique across machines, and
/// an allowance for this machine does not reach another one's processes.
#[test]
fn a_receipt_from_another_machine_owns_nothing() {
    let root = journal_root("own-other-machine");
    receipt_for(&root, "provider.invalid", "m-elsewhere", "sess-1", 7);

    let mut payload = request(&root, "stop");
    payload["requery"] = matching_receipt();
    let answer = ask(&payload);
    assert_eq!(answer["reason"], "not_owned", "{answer}");
    assert_eq!(answer["evidence"]["rule"], "receipt_names_another_machine");
    assert_eq!(answer["evidence"]["field"], "machine");
    assert!(!answer.to_string().contains("m-elsewhere"));
    assert_eq!(stop_row(&root), Stage::Absent);
}

/// A receipt for another **generation** is caught by the same comparison: an id
/// reused by a later session is not the one this attempt created.
#[test]
fn a_receipt_for_another_generation_owns_nothing() {
    let root = journal_root("own-other-generation");
    receipt_for(&root, "provider.invalid", "m-1", "sess-1", 6);

    let mut payload = request(&root, "stop");
    payload["requery"] = matching_receipt();
    let answer = ask(&payload);
    assert_eq!(answer["reason"], "not_owned", "{answer}");
    assert_eq!(answer["evidence"]["field"], "generation");
    assert_eq!(stop_row(&root), Stage::Absent);
}

/// **link1 narrows this, and the case records the narrowing rather than
/// hiding it.** Until link1 a detach was not gated on the receipt at all: it
/// closes this entry's own viewer and destroys nothing on the other side, and
/// this boundary still exempts `Detach` from its own ownership gate
/// (`ownership_gate`, first line). The *kernel* does not: `decide_intent`
/// refuses `Ownership::NotOwned` before it looks at the intent
/// (`session_link.rs:950`), so `Intent::Close` is refused too, and the
/// boundary may not invent ownership to get past it.
///
/// **Open with the policy owner** (named in `JoinLib20.md`): whether `Close`
/// should be reachable without a create receipt, so a viewer can let go of a
/// session it never made. Nothing here is weakened in the meantime — the
/// answer is a refusal either way, and this is which refusal.
#[test]
fn a_detach_without_a_receipt_is_refused_by_the_kernel() {
    let root = journal_root("own-detach");
    let answer = ask(&request(&root, "detach"));
    assert_eq!(answer["phase"], "refused", "{answer}");
    assert_eq!(answer["reason"], "session_not_owned", "{answer}");
}

// ----------------------------------------------------------- the Condition
//
// A stop on a released link carries `ConfirmHostAndGeneration`, enforced
// **before the action is named** and discharged only by the re-query receipt.

/// No receipt: the answer is **not-observed with no action**, not a refusal.
/// Nobody has told this op what is in front of it, and a missing observation
/// is never promoted into a satisfied condition.
#[test]
fn a_stop_on_a_released_link_without_a_receipt_is_not_observed_and_names_nothing() {
    let root = journal_root("condition-absent");
    own_the_session(&root);
    let mut payload = request(&root, "stop");
    released(&mut payload);
    // No "requery" key at all.

    let answer = ask(&payload);
    assert_eq!(answer["phase"], "not_observed");
    assert_eq!(answer["not_observed"]["fact"], "target_identity");
    assert_eq!(answer["not_observed"]["reason"], "no_requery_receipt");
    assert_eq!(
        answer["not_observed"]["condition"], "confirm_host_and_generation",
        "the kernel's own condition is named, not a reason invented here"
    );
    assert!(answer.get("action").is_none());
    assert_eq!(
        stop_row(&root),
        aigentry_runtime::attempt_store::Stage::Absent,
        "the condition is enforced before the reservation, not after"
    );
}

/// An explicit `null` receipt is the same thing as none: the adapter saying it
/// has no answer is not an answer.
#[test]
fn a_null_receipt_is_no_receipt() {
    let root = journal_root("condition-null");
    own_the_session(&root);
    let mut payload = request(&root, "stop");
    released(&mut payload);
    payload["requery"] = Value::Null;

    assert_eq!(ask(&payload)["phase"], "not_observed");
    assert_eq!(
        stop_row(&root),
        aigentry_runtime::attempt_store::Stage::Absent
    );
}

/// With a receipt that names the target, the condition is discharged and the
/// action is named — carrying the expected identity for the adapter's own
/// re-query immediately before its write (amendment 7).
#[test]
fn a_discharged_condition_names_the_action_with_the_expected_identity() {
    let root = journal_root("condition-discharged");
    own_the_session(&root);
    let mut payload = request(&root, "stop");
    released(&mut payload);
    payload["requery"] = matching_receipt();

    let answer = ask(&payload);
    assert_eq!(answer["phase"], "action");
    assert_eq!(answer["action"]["verb"], "stop");
    assert_eq!(answer["action"]["expected"]["host"], "provider.invalid");
    assert_eq!(answer["action"]["expected"]["machine"], "m-1");
    assert_eq!(answer["action"]["expected"]["session_id"], "sess-1");
    assert_eq!(answer["action"]["expected"]["generation"], 7);
    assert_eq!(answer["settlement"], "awaits_service");
    assert_eq!(
        stop_row(&root),
        aigentry_runtime::attempt_store::Stage::Pending,
        "and only now is a row written"
    );
}

// ------------------------------------------------------------------ D04-R
//
// A stop whose answer was lost is **never re-sent** and can only be confirmed.
// Amendment 8 generalises it: no row stays Pending by design.

/// Phase 2 with no observation settles the row as **unresolved**, not Pending,
/// and says which verb can move it.
#[test]
fn d04r_a_phase_two_with_no_observation_leaves_an_unresolved_row() {
    let root = journal_root("d04r-lost");
    own_the_session(&root);
    let mut payload = request(&root, "stop");
    payload["requery"] = matching_receipt();
    let named = ask(&payload);
    assert_eq!(named["phase"], "action");
    let binding = named["binding"].as_str().expect("the binding is returned");

    // The adapter came back with nothing: absent, or timed out.
    let mut settle = request(&root, "stop");
    settle["settle"] = json!({ "binding": binding });
    let answer = ask(&settle);
    assert_eq!(answer["phase"], "not_observed");
    assert_eq!(answer["gate"], "unresolved");
    assert_eq!(answer["next_verb"], "confirm_stop");
    assert_eq!(
        stop_row(&root),
        aigentry_runtime::attempt_store::Stage::Unresolved,
        "no row stays Pending by design (amendment 8)"
    );
}

/// And the next phase 1 for a stop **names no action at all**: the answer says
/// confirm, and nothing is re-sent.
#[test]
fn d04r_a_stop_after_a_lost_answer_is_confirm_only_and_sends_nothing() {
    let root = journal_root("d04r-confirm-only");
    own_the_session(&root);
    let mut payload = request(&root, "stop");
    payload["requery"] = matching_receipt();
    let binding = ask(&payload)["binding"]
        .as_str()
        .expect("binding")
        .to_string();
    let mut settle = request(&root, "stop");
    settle["settle"] = json!({ "binding": binding });
    ask(&settle);

    // A second stop, with everything else in order.
    let mut again = request(&root, "stop");
    again["requery"] = matching_receipt();
    let answer = ask(&again);
    assert_eq!(answer["phase"], "confirm_only");
    assert_eq!(answer["reason"], "stop_answer_unknown");
    assert_eq!(answer["next_verb"], "confirm_stop");
    assert!(
        answer.get("action").is_none(),
        "a stop whose answer was lost is never re-sent"
    );
}

/// A row found **Pending** by a later phase 1 — the product crashed between
/// the two phases — is treated exactly as unresolved, not as a fresh start.
#[test]
fn d04r_a_pending_row_from_a_crash_is_treated_as_unresolved() {
    let root = journal_root("d04r-crash");
    own_the_session(&root);
    let mut payload = request(&root, "stop");
    payload["requery"] = matching_receipt();
    assert_eq!(ask(&payload)["phase"], "action");
    // No phase 2 at all: the product died holding the answer.
    assert_eq!(
        stop_row(&root),
        aigentry_runtime::attempt_store::Stage::Pending
    );

    let mut again = request(&root, "stop");
    again["requery"] = matching_receipt();
    let answer = ask(&again);
    assert_eq!(answer["phase"], "confirm_only");
    assert_eq!(answer["gate"], "pending");
    assert!(answer.get("action").is_none());
}

// ---------------------------------------------------- confirm_stop is a verb
//
// Not a retry, not a mode of stop. It asks the service what became of a stop
// already sent, and it can never send one.

fn lose_a_stop(root: &std::path::Path) {
    own_the_session(root);
    let mut payload = request(root, "stop");
    payload["requery"] = matching_receipt();
    let binding = ask(&payload)["binding"]
        .as_str()
        .expect("binding")
        .to_string();
    let mut settle = request(root, "stop");
    settle["settle"] = json!({ "binding": binding });
    ask(&settle);
}

/// Confirming an unresolved stop names a **question**, takes a row of its own
/// for having asked it, and settles the stop's row with the answer.
#[test]
fn confirm_stop_asks_a_question_and_takes_a_row_for_having_asked() {
    let root = journal_root("confirm-verb");
    lose_a_stop(&root);

    let mut payload = request(&root, "confirm_stop");
    payload["requery"] = matching_receipt();
    let answer = ask(&payload);
    assert_eq!(answer["phase"], "action", "{answer}");
    assert_eq!(answer["verb"], "confirm_stop");
    assert_eq!(answer["action"]["verb"], "confirm_stop");
    // **Changed in JoinLib17.** This used to assert `reserved: false`, because
    // store10 had no `confirm_stop` kind to reserve under. store12 adds one,
    // and the question being asked is a fact worth a row: without it a second
    // process cannot tell a confirmation in flight from one never sent. The
    // reservation is its own, under its own kind — it does not re-take the
    // stop's row, which stays `Unresolved` until the answer arrives.
    assert_eq!(answer["gate"]["reserved"], true);
    assert_eq!(answer["gate"]["kind"], "confirm_stop");
    assert_eq!(row(&root, "confirm_stop"), Stage::Pending);
    assert_eq!(answer["gate"]["settles"], "stop");
    assert_eq!(
        stop_row(&root),
        aigentry_runtime::attempt_store::Stage::Unresolved,
        "and the stop row is still the one that matters"
    );
}

/// A settle that claims "stopped" with **nothing observed** to say so is
/// refused with the kernel's own name, and the row does not complete. This is
/// the guard against a caller settling a destructive act by assertion.
#[test]
fn a_claimed_stop_with_no_observation_behind_it_is_refused() {
    let root = journal_root("confirm-unwitnessed");
    lose_a_stop(&root);

    let mut settle = request(&root, "confirm_stop");
    // `link` stays [link_opened]: nothing says the session stopped.
    settle["settle"] = json!({ "binding": confirm_phase_one(&root), "observed": "stopped" });

    let answer = ask(&settle);
    assert_eq!(answer["phase"], "refused");
    assert_eq!(answer["reason"], "stop_not_confirmed");
    assert_eq!(
        stop_row(&root),
        aigentry_runtime::attempt_store::Stage::Unresolved,
        "the row did not complete on the strength of a bare string"
    );
}

/// Confirming a stop this attempt never sent is refused. Confirming something
/// that was never sent would be inventing the fact.
#[test]
fn confirm_stop_without_a_stop_is_refused() {
    let root = journal_root("confirm-nothing");
    own_the_session(&root);
    let mut payload = request(&root, "confirm_stop");
    payload["requery"] = matching_receipt();

    let answer = ask(&payload);
    assert_eq!(answer["phase"], "refused");
    assert_eq!(answer["reason"], "no_stop_to_confirm");
    assert!(answer.get("action").is_none());
}

/// The service confirmed the stop: the row completes, and a later stop sees a
/// completed gate rather than a fresh one.
///
/// The settle must carry the adapter's own `stop_confirmed` observation. The
/// bare string `"stopped"` is not enough on its own — the kernel decides that
/// a stop is confirmable, and it needs the observation it was missing in
/// phase 1.
#[test]
fn a_confirmed_stop_completes_the_row() {
    let root = journal_root("confirm-settles");
    lose_a_stop(&root);

    let mut settle = request(&root, "confirm_stop");
    settle["link"] = json!([
        { "kind": "link_opened" },
        // **c6g**: the stop must be stated as asked-for, not only as confirmed.
        { "kind": "stop_requested" },
        { "kind": "stop_confirmed" }
    ]);
    settle["settle"] = json!({
        "binding": confirm_phase_one(&root),
        "observed": "stopped"
    });
    let answer = ask(&settle);
    assert_eq!(answer["phase"], "settled");
    assert_eq!(answer["observed"], "stopped");
    assert_eq!(
        stop_row(&root),
        aigentry_runtime::attempt_store::Stage::Completed
    );

    let mut again = request(&root, "stop");
    again["requery"] = matching_receipt();
    assert_eq!(ask(&again)["phase"], "already_completed");
}

/// The binding a `stop` reservation carries. It is derived from the identity,
/// the verb that owns the row and the reservation key — not from the journal
/// root — so a probe against a fresh root yields the same digest the row under
/// test carries, which is exactly amendment 9's claim about what the digest
/// covers.
/// **Changed in JoinLib17**: this used to take the *stop's* binding and hand it
/// to a confirmation, because a confirmation had no row and restated the
/// stop's digest. Now that `confirm_stop` reserves under its own kind, a
/// settlement restates its own binding — so the probe is per verb, and a
/// digest from the stop's reservation is correctly refused for a confirmation.
fn confirm_phase_one(root: &std::path::Path) -> String {
    let mut payload = request(root, "confirm_stop");
    payload["requery"] = matching_receipt();
    let answer = ask(&payload);
    assert_eq!(answer["phase"], "action", "{answer}");
    answer["binding"].as_str().expect("binding").to_string()
}

/// The binding phase 1 of `verb` writes, taken from a fresh identical journal.
/// Used only where the point is that a digest from *another* reservation
/// settles nothing.
fn hex_binding_for(verb: &str) -> String {
    let fresh = journal_root(&format!("binding-probe-{verb}"));
    if verb == "confirm_stop" {
        lose_a_stop(&fresh);
    } else {
        own_the_session(&fresh);
    }
    let mut probe = request(&fresh, verb);
    probe["requery"] = matching_receipt();
    ask(&probe)["binding"]
        .as_str()
        .expect("binding")
        .to_string()
}

/// A confirmation restates **its own** binding, not the stop's.
///
/// Before JoinLib17 a confirmation had no row and restated the stop's digest,
/// so the stop's digest was the right answer here. Now it is the wrong one, and
/// being wrong by one reservation is refused like any other mismatch — the
/// digest is never taken from the caller as a value to be trusted.
#[test]
fn the_stops_binding_does_not_settle_a_confirmation() {
    let root = journal_root("confirm-foreign-binding");
    lose_a_stop(&root);
    let _ = confirm_phase_one(&root);

    let mut settle = request(&root, "confirm_stop");
    settle["link"] = json!([
        { "kind": "link_opened" },
        { "kind": "stop_requested" },
        { "kind": "stop_confirmed" }
    ]);
    settle["settle"] = json!({ "binding": hex_binding_for("stop"), "observed": "stopped" });
    let answer = ask(&settle);
    assert_eq!(answer["phase"], "refused");
    assert_eq!(answer["reason"], "binding_mismatch");
    assert_eq!(row(&root, "confirm_stop"), Stage::Pending, "{answer}");
}

// ------------------------------------------------------- detach and release
//
// Both destroy nothing. Neither has a journal kind in store10, so neither can
// be journalled yet — and the answer says that rather than implying a row.

#[test]
fn detach_names_its_action_and_writes_its_own_row() {
    let root = journal_root("detach");
    // link1: the kernel asks ownership of every intent, `Close` included, so
    // the fixture now owns what it detaches from. What this case is about —
    // the action named and the row written — is unchanged.
    own_the_session(&root);
    let answer = ask(&request(&root, "detach"));
    // **Changed in JoinLib17.** This used to assert `unjournalled_action` and a
    // `waiting_for.journal_kind` — store10 had no `detach` kind, so the op said
    // so rather than pretend. store12 adds it, so a detach now names its action
    // *and* leaves a row saying it was named. A detach closes a viewer on this
    // side only, so it does not depart and carries no promise.
    assert_eq!(answer["phase"], "action");
    assert_eq!(answer["action"]["verb"], "detach");
    assert_eq!(answer["action"]["expected"]["session_id"], "sess-1");
    assert_eq!(answer["gate"]["kind"], "detach");
    assert_eq!(answer["gate"]["reserved"], true);
    assert_eq!(answer["gate"]["departed"], false);
    assert_eq!(row(&root, "detach"), Stage::Pending);
}

/// A release gives up a link this attempt owns, so unlike a detach it is
/// gated on owning one.
#[test]
fn release_without_a_durable_create_receipt_is_not_owned() {
    let root = journal_root("release-unowned");
    let answer = ask(&request(&root, "release"));
    assert_eq!(answer["phase"], "refused");
    assert_eq!(answer["reason"], "not_owned");
}

#[test]
fn release_of_an_owned_link_names_its_action_and_departs_under_a_promise() {
    let root = journal_root("release-owned");
    own_the_session(&root);
    let answer = ask(&request(&root, "release"));
    // **Changed in JoinLib17**, as for the detach. A release is the one verb
    // whose action leaves this process, so its row carries store9's write-ahead
    // promise — restored and fixed in store12 — and the departure is marked at
    // the hand-back. A reader who was not there therefore answers `Sent`, which
    // is "possibly performed", never "not sent".
    assert_eq!(answer["phase"], "action");
    assert_eq!(answer["action"]["verb"], "release");
    assert_eq!(answer["gate"]["kind"], "release");
    assert_eq!(answer["gate"]["departed"], true);
    let journal = journal(&root);
    assert_eq!(
        journal
            .dispatch_slot(TASK, ATTEMPT, "release", &slot())
            .expect("readable"),
        aigentry_runtime::attempt_store::Dispatch::Sent
    );
}

/// **Neither verb may reach the destructive one.** A detach or a release never
/// names `stop`, however the request is shaped.
#[test]
fn no_wind_down_verb_other_than_stop_ever_names_a_stop() {
    for verb in ["detach", "release", "confirm_stop"] {
        let root = journal_root(&format!("never-stop-{verb}"));
        own_the_session(&root);
        let mut payload = request(&root, verb);
        payload["requery"] = matching_receipt();
        let answer = ask(&payload);
        let named = answer["action"]["verb"].as_str().unwrap_or("none");
        assert_ne!(named, "stop", "{verb} named a stop: {answer}");
    }
}

// ------------------------------------------------------------- the binding

/// A digest from another reservation settles nothing (amendments 1 and 9).
#[test]
fn a_binding_from_another_attempt_settles_nothing() {
    let root = journal_root("binding-foreign");
    own_the_session(&root);
    let mut payload = request(&root, "stop");
    payload["requery"] = matching_receipt();
    ask(&payload);

    let mut settle = request(&root, "stop");
    settle["settle"] = json!({ "binding": "00".repeat(32), "observed": "stopped" });
    let answer = ask(&settle);
    assert_eq!(answer["phase"], "refused");
    assert_eq!(answer["reason"], "binding_mismatch");
    assert_eq!(
        stop_row(&root),
        aigentry_runtime::attempt_store::Stage::Pending,
        "and the row is untouched"
    );
}

/// A settle with no binding at all is refused before the row is touched.
#[test]
fn a_settle_without_a_binding_is_refused() {
    let root = journal_root("binding-absent");
    own_the_session(&root);
    let mut payload = request(&root, "stop");
    payload["requery"] = matching_receipt();
    ask(&payload);

    let mut settle = request(&root, "stop");
    settle["settle"] = json!({ "observed": "stopped" });
    assert_eq!(ask(&settle)["reason"], "binding_missing");
    assert_eq!(
        stop_row(&root),
        aigentry_runtime::attempt_store::Stage::Pending
    );
}

/// The binding really is on the row: the journal itself says `Matches`, which
/// is what makes phase 2's check a comparison against what phase 1 recorded
/// rather than against its own arithmetic.
#[test]
fn the_reservation_carries_the_binding_on_the_row() {
    use aigentry_runtime::attempt_store::{Binding, Journal};

    let root = journal_root("binding-on-row");
    own_the_session(&root);
    let mut payload = request(&root, "stop");
    payload["requery"] = matching_receipt();
    let hex = ask(&payload)["binding"]
        .as_str()
        .expect("binding")
        .to_string();

    let mut bytes = [0u8; 32];
    for (slot, pair) in bytes.iter_mut().zip(hex.as_bytes().chunks(2)) {
        *slot = u8::from_str_radix(std::str::from_utf8(pair).expect("hex"), 16).expect("hex");
    }
    let journal = Journal::open(&root).expect("journal opens");
    assert_eq!(
        journal
            .binding_slot(TASK, ATTEMPT, "stop", &slot(), &bytes)
            .expect("readable"),
        Binding::Matches
    );
    // And a neighbouring digest does not.
    bytes[0] ^= 0xff;
    assert_eq!(
        journal
            .binding_slot(TASK, ATTEMPT, "stop", &slot(), &bytes)
            .expect("readable"),
        Binding::Differs
    );
}

/// **c6g, re-pointed by Wave28b F7.** The rule still holds — a confirmation
/// must be about a stop that was actually asked for — but **this attempt's own
/// journalled row is now the proof that it was**. So the case that used to pin
/// it cannot exist any more: its fixture called `lose_a_stop`, which reserves a
/// stop row, and under F7 the engine supplies `StopRequested` from exactly that
/// row. Refusing there was the defect, not the rule.
///
/// Where c6g still bites is where it should: a confirmation about a session
/// **this attempt never asked to stop**. The row is keyed to the target
/// (Wave26b F3), so a stop row for one session says nothing about another, and
/// the refusal arrives in phase 1, before anything is named.
#[test]
fn c6g_a_confirmation_about_a_session_this_attempt_never_stopped_is_refused() {
    let root = journal_root("confirm-unrequested");
    // A stop asked for, and lost, about `sess-1`.
    lose_a_stop(&root);

    // Now a confirmation about a different session entirely.
    let mut payload = request(&root, "confirm_stop");
    payload["identity"]["session_id"] = json!("sess-B");
    payload["link"] = json!([{ "kind": "link_opened" }, { "kind": "stop_confirmed" }]);
    let answer = ask(&payload);

    assert_eq!(answer["phase"], "refused", "{answer}");
    assert_eq!(answer["reason"], "no_stop_to_confirm");
    assert_eq!(
        stop_row(&root),
        Stage::Unresolved,
        "and `sess-1`'s own row is untouched by a question about another session"
    );
}

// ------------------------------------------------------- Wave30b (b)
//
// **The departure mark was written as `let _ =` at both phase-2 sites.** A
// store that refuses the mark left the row settled anyway, and the journal
// then answered about a departure that was never recorded. Both cases arrange
// the failure out of real store state — nothing is faked and no double is
// installed; the store itself is asked to refuse, and the op must refuse too.

/// The write-ahead promise of this attempt's own stop row, for the default
/// target. Removing it is how a partial copy or tampering reaches the store:
/// `mark_dispatched_slot` answers `PromiseMissing`, while
/// `record_unresolved_slot` is still happy to settle the row.
fn promise_record(root: &std::path::Path) -> std::path::PathBuf {
    root.join(format!("{TASK}%{ATTEMPT}%stop%{}.writeahead", slot()))
}

fn departure(root: &std::path::Path) -> aigentry_runtime::attempt_store::Dispatch {
    journal(root)
        .dispatch_slot(TASK, ATTEMPT, "stop", &slot())
        .expect("readable")
}

/// **Red 1 — the `stopped` arm (`session_wind_down_op.rs:992`).** The row was
/// marked unresolved by a reconciler between the two phases, so the store
/// refuses the departure mark (`AlreadyUnresolved`). The old code discarded
/// that error and completed the row, and the journal then read **NotSent** for
/// a stop the service itself confirmed — exactly what the comment above the
/// mark says must never happen.
#[test]
fn wave30b_a_confirmed_stop_whose_departure_mark_fails_refuses_and_does_not_settle() {
    let root = journal_root("w30b-mark-fails-stopped");
    own_the_session(&root);
    let mut payload = request(&root, "stop");
    payload["requery"] = matching_receipt();
    let named = ask(&payload);
    assert_eq!(named["phase"], "action", "{named}");
    let binding = named["binding"].as_str().expect("the binding is returned");

    // A reconciler adjudicated the row as undeterminable. It is a label, not
    // an exit — but the departure mark can no longer be written over it.
    journal(&root)
        .record_unresolved_slot(TASK, ATTEMPT, "stop", &slot())
        .expect("the reconciler's label is recorded");

    let mut settle = request(&root, "stop");
    settle["link"] = json!([
        { "kind": "link_opened" },
        { "kind": "stop_requested" },
        { "kind": "stop_confirmed" }
    ]);
    settle["settle"] = json!({ "binding": binding, "observed": "stopped" });
    let answer = ask(&settle);

    assert_eq!(
        answer["phase"], "refused",
        "a departure that could not be recorded must refuse, not settle: {answer}"
    );
    assert_eq!(answer["reason"], "departure_not_recorded", "{answer}");
    // The invariant is a pair, and this is the half the store can keep: **no
    // row reads `Completed` while its departure reads `NotSent`.** The row
    // here still reads `NotSent`, because the store has no mark to show and
    // will not invent one — but it is not completed, so nothing claims a
    // confirmed stop that never left. Refusing is the only honest answer left
    // once the mark is refused.
    assert_ne!(
        stop_row(&root),
        Stage::Completed,
        "a phase that refused completes nothing"
    );
    assert_eq!(
        departure(&root),
        aigentry_runtime::attempt_store::Dispatch::NotSent,
        "and the unmarked row keeps saying so rather than being dressed up"
    );
}

/// **Red 2 — the no-observation arm (`session_wind_down_op.rs:1037`).** Here
/// the promise record is gone, so the mark answers `PromiseMissing` while the
/// unresolved record still writes. The old code settled the row and answered
/// `not_observed`; "we do not know" may not be recorded by a row whose
/// departure mark failed.
#[test]
fn wave30b_a_lost_answer_whose_departure_mark_fails_refuses_and_does_not_settle() {
    let root = journal_root("w30b-mark-fails-lost");
    own_the_session(&root);
    let mut payload = request(&root, "stop");
    payload["requery"] = matching_receipt();
    let named = ask(&payload);
    assert_eq!(named["phase"], "action", "{named}");
    let binding = named["binding"].as_str().expect("the binding is returned");

    std::fs::remove_file(promise_record(&root)).expect("the promise record is removed");

    let mut settle = request(&root, "stop");
    settle["settle"] = json!({ "binding": binding });
    let answer = ask(&settle);

    assert_eq!(
        answer["phase"], "refused",
        "a lost answer may not be settled when its departure mark failed: {answer}"
    );
    assert_eq!(answer["reason"], "departure_not_recorded", "{answer}");
    assert_ne!(
        stop_row(&root),
        Stage::Unresolved,
        "nothing is settled by a phase that refused"
    );
}

// ------------------------------------------------- Wave32b, the owed case
//
// **What the reviewer asked for, and what is reachable.** Wave32b: the
// re-pointed c6g case is refused in phase 1 by `row_gate`
// (`no_stop_to_confirm`) and never reaches the kernel, so `StopNotRequested`
// is unreachable from this boundary and a **mis-keyed injection** would fail
// no case here. The literal form — one attempt reserving A's row and settling
// about B — cannot be built: the create receipt is write-once, so a single
// attempt is refused `not_owned` for any second target before the injection is
// reached (`a_stop_of_another_session_is_refused_not_owned`). What is
// reachable, and is the same defect one layer out, is below: the row the
// injection reads must be keyed to **this** task, attempt, kind and slot, and
// nobody else's reserved stop may vouch for a confirmation.

/// A second attempt of the same task, owning session **B** by its own receipt.
fn own_session_b(root: &std::path::Path) {
    let journal = journal(root);
    journal.reserve(TASK, "a-2", "create").expect("reserved");
    journal.complete(TASK, "a-2", "create").expect("completed");
    journal
        .write_receipt(
            TASK,
            "a-2",
            &aigentry_runtime::attempt_store::Receipt {
                host: "provider.invalid".to_string(),
                machine: "m-1".to_string(),
                session: "sess-B".to_string(),
                generation: 7,
            },
        )
        .expect("receipt written");
}

/// **Wave32b's owed case.** `(t-1, a-1)` reserves a real stop row for session
/// A. `(t-1, a-2)` then asks to *confirm* a stop of session **B**, which it
/// owns and has never stopped. A's reserved row must vouch for nothing here:
/// the answer is `no_stop_to_confirm` and **no row is written for B**.
///
/// This is the pin the F7 injection needs. `observed_with_the_engines_own_request`
/// reads `status_slot(task, attempt, "stop", slot)`; drop any one of those four
/// keys and A's row answers for B's confirmation, which is how an engine ends
/// up confirming a stop nobody asked for — c6g's own refusal, read from the
/// wrong row.
#[test]
fn wave32b_another_attempts_stop_row_vouches_for_no_confirmation() {
    let root = journal_root("w32b-foreign-row");
    own_the_session(&root);
    own_session_b(&root);

    // A's stop is named and its row is reserved, for real.
    let mut stop_a = request(&root, "stop");
    stop_a["requery"] = matching_receipt();
    assert_eq!(ask(&stop_a)["phase"], "action");
    assert_eq!(stop_row(&root), Stage::Pending);

    // B's confirmation, asked by the attempt that owns B and stopped nothing.
    let mut confirm_b = request(&root, "confirm_stop");
    confirm_b["identity"]["attempt"] = json!("a-2");
    confirm_b["identity"]["session_id"] = json!("sess-B");
    confirm_b["link"] = json!([
        { "kind": "link_opened" },
        { "kind": "stop_confirmed" }
    ]);
    let answer = ask(&confirm_b);

    assert_eq!(answer["phase"], "refused", "{answer}");
    assert_eq!(answer["reason"], "no_stop_to_confirm", "{answer}");

    // And nothing was written for B, under either kind.
    let slot_b = aigentry_runtime::session_wind_down_op::wind_down_slot(
        "provider.invalid",
        "m-1",
        "sess-B",
        7,
    );
    for kind in ["stop", "confirm_stop"] {
        assert_eq!(
            journal(&root)
                .status_slot(TASK, "a-2", kind, &slot_b)
                .expect("readable"),
            Stage::Absent,
            "a refused confirmation writes no {kind} row"
        );
    }
    // A's own row is untouched by a question about B.
    assert_eq!(stop_row(&root), Stage::Pending);
}
