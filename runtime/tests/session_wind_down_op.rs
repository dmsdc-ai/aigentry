//! `session-wind-down` — detach, release, stop, confirm_stop.
//!
//! Nothing here starts a process, opens a socket or touches a live session.
//! Every case goes through `route`, which is the only way a user command
//! reaches this op.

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

/// The stage of one verb's own row.
fn row(root: &std::path::Path, kind: &str) -> Stage {
    journal(root).status(TASK, ATTEMPT, kind).expect("readable")
}

fn stop_row(root: &std::path::Path) -> aigentry_runtime::attempt_store::Stage {
    aigentry_runtime::attempt_store::Journal::open(root)
        .expect("journal opens")
        .status(TASK, ATTEMPT, "stop")
        .expect("readable")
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
    assert_eq!(answer["evidence"]["created"]["session"], "sess-other");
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
    assert_eq!(answer["evidence"]["created"]["machine"], "m-elsewhere");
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
    assert_eq!(answer["evidence"]["created"]["generation"], 6);
    assert_eq!(stop_row(&root), Stage::Absent);
}

/// A detach is **not** gated on the receipt: it closes this entry's own viewer
/// and destroys nothing on the other side.
#[test]
fn a_detach_needs_no_receipt() {
    let root = journal_root("own-detach");
    let answer = ask(&request(&root, "detach"));
    assert_eq!(answer["phase"], "action", "{answer}");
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
            .dispatch_slot(TASK, ATTEMPT, "release", "release")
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
            .binding(TASK, ATTEMPT, "stop", &bytes)
            .expect("readable"),
        Binding::Matches
    );
    // And a neighbouring digest does not.
    bytes[0] ^= 0xff;
    assert_eq!(
        journal
            .binding(TASK, ATTEMPT, "stop", &bytes)
            .expect("readable"),
        Binding::Differs
    );
}

/// **c6g, measured as a Red on this join.** A settle that states only
/// `stop_confirmed` — a confirmation with nothing saying a stop was ever asked
/// for — is refused with the kernel's own `stop_not_requested`, and the row
/// does not complete.
///
/// Before c6g this case *passed*: `a_confirmed_stop_completes_the_row` stated
/// only `stop_confirmed` and settled, which is the confirmation standing in
/// for the act it is supposed to be about. That test now states both, and this
/// one pins the half it used to get away with.
#[test]
fn c6g_a_confirmation_of_a_stop_nobody_asked_for_is_refused() {
    let root = journal_root("confirm-unrequested");
    lose_a_stop(&root);

    let mut settle = request(&root, "confirm_stop");
    settle["link"] = json!([{ "kind": "link_opened" }, { "kind": "stop_confirmed" }]);
    settle["settle"] = json!({ "binding": confirm_phase_one(&root), "observed": "stopped" });

    let answer = ask(&settle);
    assert_eq!(answer["phase"], "refused");
    assert_eq!(answer["reason"], "stop_not_requested");
    assert_eq!(
        stop_row(&root),
        aigentry_runtime::attempt_store::Stage::Unresolved,
        "and the row is left for a confirmation that can show the request"
    );
}
