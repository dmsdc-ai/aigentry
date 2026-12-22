//! `session-deliver` and `session-observe` — the third slice of the session
//! seam.
//!
//! Decided in `../in/SessionOps-decision.md` and its amendments, under the same
//! rules as the wind-down: this op delivers nothing and reads nothing. Phase 1
//! names one action; the product's session adapter performs it; phase 2 hands
//! back the raw observation or says it has none. Neither op is on the generic
//! route (amendment 12) — no session op is.
//!
//! ## At-most-once per delivery is **this op's** rule
//!
//! Stated in one sentence, because it is the one the tester's finding forces:
//! **one delivery is sent at most once, and this op is what makes that true.**
//!
//! The tester measured that the store accepts a *new slot for the same
//! delivery* — and it is right to: the store cannot know which slot names which
//! delivery, and a store that guessed would be deciding something it cannot
//! observe. So at-most-once cannot be a property of the store. It is a property
//! of how the slot is **named**: the slot is derived from the delivery's own
//! identity ([`slot_for`]), so the same delivery always addresses the same row,
//! and a row that already exists is never reserved again. A caller that invents
//! a fresh id is making a fresh delivery, which is a different fact and not a
//! second send of this one.
//!
//! ## What the two ops are, exactly
//!
//! * **`session-deliver`** writes a row of kind `deliver` on a slot, with
//!   store12's write-ahead promise and the binding in **one** call
//!   ([`reserve_write_ahead_slot`](crate::attempt_store::Journal::reserve_write_ahead_slot)),
//!   marks the departure **before** the transport call is handed back, and
//!   decides the typing gate in phase 1.
//! * **`session-observe`** is a read. `read` is **not a kind** and writes no row
//!   of its own: it settles the delivery row it resolves, with `complete_slot`
//!   or `record_unresolved_slot`, and reading twice stays possible because a
//!   read is not an action.

use std::path::Path;

use serde_json::{json, Value};

use crate::session_plan_op::{attempt_json, decision_for, exact_object, text, Identity, INVALID};

/// `session-deliver`'s own keys.
const DELIVER_FIELDS: &[&str] = &[
    "identity",
    "approvals",
    "observations",
    "journal_root",
    "link",
    "delivery",
    "settle",
];

/// `session-observe`'s own keys. It takes no `delivery`: a read names the slot
/// it resolves, never a new one.
const OBSERVE_FIELDS: &[&str] = &[
    "identity",
    "approvals",
    "observations",
    "journal_root",
    "link",
    "observe",
];

/// The one journal kind this slice writes. A read has none, deliberately.
const KIND: &str = "deliver";

// ===========================================================================
// The delivery, and the slot it names
// ===========================================================================

/// What the caller says it wants delivered. The text is data, never a
/// decision: nothing here is parsed for meaning.
struct Delivery {
    id: String,
    text: String,
}

impl Delivery {
    fn parse(value: Option<&Value>) -> Result<Self, &'static str> {
        let object = exact_object(value.ok_or(INVALID)?, &["id", "text"])?;
        Ok(Delivery {
            id: text(object, "id")?.to_string(),
            text: text(object, "text")?.to_string(),
        })
    }
}

/// The slot this delivery addresses, derived from the attempt and the
/// delivery's own id.
///
/// **This is where at-most-once lives.** The id is caller data and may be any
/// string, so it is not used as a path segment: the slot is sixteen hex
/// characters of a digest over the key, which is always a valid identifier and
/// cannot escape the gate's own namespace. The same delivery therefore always
/// addresses the same row — and two different deliveries collide only if the
/// digest does.
fn slot_for(identity: &Identity, delivery: &Delivery) -> String {
    let digest = fnv_chain(&[
        &identity.task,
        &identity.attempt,
        &identity.session_id,
        &delivery.id,
    ]);
    digest[..16].to_string()
}

/// The binding digest for this delivery's row.
///
/// It covers the **text** as well as the key, which the slot deliberately does
/// not: a second phase 1 for the same id with different text finds the row
/// already there and is told the send already left, and a *settle* carrying
/// that other text cannot restate this row's binding. The first is the
/// at-most-once rule; the second is amendment 9.
fn binding_for(identity: &Identity, delivery: &Delivery, slot: &str) -> [u8; 32] {
    let generation = identity.generation.to_string();
    let hex = fnv_chain(&[
        &identity.host,
        &identity.machine,
        &identity.session_id,
        &generation,
        &identity.task,
        &identity.attempt,
        KIND,
        slot,
        &delivery.id,
        &delivery.text,
    ]);
    let mut out = [0u8; 32];
    for (index, byte) in out.iter_mut().enumerate() {
        let pair = &hex[index * 2..index * 2 + 2];
        *byte = u8::from_str_radix(pair, 16).unwrap_or(0);
    }
    out
}

/// A plain FNV-1a chain over length-prefixed fields, widened to 32 bytes by
/// four independently-seeded passes, rendered as 64 lowercase hex characters.
///
/// Length prefixes matter: without them `("ab","c")` and `("a","bc")` would
/// collide, and session ids and delivery ids are both caller data.
fn fnv_chain(parts: &[&str]) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(64);
    for seed in [
        0xcbf2_9ce4_8422_2325_u64,
        0x9e37_79b9_7f4a_7c15,
        0x517c_c1b7_2722_0a95,
        0xff51_afd7_ed55_8ccd,
    ] {
        let mut hash = seed;
        for part in parts {
            for byte in part.len().to_le_bytes().iter().chain(part.as_bytes()) {
                hash ^= u64::from(*byte);
                hash = hash.wrapping_mul(0x100_0000_01b3);
            }
        }
        let _ = write!(out, "{hash:016x}");
    }
    out
}

fn hex32(bytes: &[u8; 32]) -> String {
    use std::fmt::Write;
    bytes.iter().fold(String::new(), |mut out, byte| {
        let _ = write!(out, "{byte:02x}");
        out
    })
}

// ===========================================================================
// session-deliver
// ===========================================================================

/// Phase 1 names the delivery; phase 2 hands back what the adapter observed.
pub fn dispatch(payload: &Value) -> Result<Value, &'static str> {
    let root = exact_object(payload, DELIVER_FIELDS)?;
    let identity = Identity::parse(root.get("identity").ok_or(INVALID)?)?;
    let _ledger = decision_for(root.get("approvals").ok_or(INVALID)?, &identity)?;
    let delivery = Delivery::parse(root.get("delivery"))?;
    let seen = crate::session_wind_down_op::link_observations(root.get("link"), &identity)?;
    let journal_root = Path::new(text(root, "journal_root")?);

    // The journal is read before anything else happens, and this op never
    // creates one: a typo must not get its own empty journal in which every
    // delivery looks unsent.
    let Ok(journal) = crate::attempt_store::Journal::open(journal_root) else {
        return Ok(json!({ "phase": "refused", "reason": "journal_unavailable" }));
    };

    let slot = slot_for(&identity, &delivery);
    let binding = binding_for(&identity, &delivery, &slot);

    if let Some(settle) = root.get("settle") {
        return settle_delivery(settle, &identity, &slot, &binding, &journal);
    }

    // ---- check 1: has this delivery already left?
    //
    // **At-most-once, enforced.** Anything other than `Absent` on this slot
    // means this delivery already has a row, and a row means it was named: the
    // answer says so and names no action. `Pending` included — a pending row is
    // a send whose answer was lost, and a lost answer is never a licence to
    // send again (D03-R).
    use crate::attempt_store::Stage;
    // A record this op cannot read is damage, and damage is neither a bad
    // request nor an empty gate: the caller is told what was actually found,
    // because "nothing was sent" about an unreadable row would be a guess.
    let Ok(stage) = journal.status_slot(&identity.task, &identity.attempt, KIND, &slot) else {
        return Ok(json!({
            "phase": "refused",
            // Provisional verb name.
            "verb": "deliver",
            "reason": "row_damaged",
            "gate": { "kind": KIND, "slot": slot },
            "attempt": attempt_json(&identity),
        }));
    };
    if stage != Stage::Absent {
        return Ok(json!({
            "phase": "already_sent",
            "verb": "deliver",
            "gate": { "kind": KIND, "slot": slot, "stage": stage_name(stage) },
            "settlement": match stage {
                Stage::Completed => "settled",
                _ => "awaits_observation",
            },
            "attempt": attempt_json(&identity),
        }));
    }

    // ---- check 1a: does this attempt own the session it is naming? Asked
    // before the typing gate, because a caller that does not own the session
    // has no typing question to put.
    if let Some(refused) = delivery_ownership_gate(&identity, &journal)? {
        return Ok(refused);
    }

    // ---- check 2: the typing gate, **decided here in phase 1** and before any
    // row is taken, so a delivery the kernel will not permit reserves nothing.
    if let Err(refusal) = typing_plan(&identity, &seen, true) {
        return Ok(json!({
            "phase": "refused",
            "verb": "deliver",
            "reason": refusal,
            "attempt": attempt_json(&identity),
        }));
    }

    // ---- the reservation: the promise, the binding and the row in **one**
    // call (store12 fix (d)), then the departure mark immediately before the
    // action is handed back. That order is what makes `NotSent` mean what it
    // says for a fresh reader (see `attempt_store::Dispatch`).
    // **The mark is not written here.** It is the record that an action was
    // performed, and at this moment none has been: the adapter has not yet
    // been handed the action. Written now, every later reader of a row nobody
    // acted on is told the delivery may have left. Phase 2's `delivered` arm
    // writes it, immediately before the row is completed, and a promise with
    // no mark is what makes `dispatch_slot` answer `NotSent` with evidence.
    if journal
        .reserve_write_ahead_slot(
            &identity.task,
            &identity.attempt,
            KIND,
            &slot,
            Some(&binding),
        )
        .is_err()
    {
        return Ok(json!({
            "phase": "refused",
            "verb": "deliver",
            "reason": "gate_unavailable",
            "attempt": attempt_json(&identity),
        }));
    }

    Ok(json!({
        "phase": "action",
        "verb": "deliver",
        "action": {
            "verb": "deliver",
            // Amendment 7: the named action carries the expected identity, for
            // the adapter to re-query immediately before its write.
            "expected": {
                "host": identity.machine,
                "session_id": identity.session_id,
                "generation": identity.generation,
            },
            "delivery": { "id": delivery.id, "text": delivery.text },
        },
        "settlement": "awaits_service",
        "gate": { "kind": KIND, "slot": slot, "reserved": true },
        "binding": hex32(&binding),
        "attempt": attempt_json(&identity),
    }))
}

fn stage_name(stage: crate::attempt_store::Stage) -> &'static str {
    use crate::attempt_store::Stage;
    match stage {
        Stage::Absent => "absent",
        Stage::Pending => "pending",
        Stage::Completed => "completed",
        Stage::Unresolved => "unresolved",
    }
}

/// Whether this attempt owns the session it is naming, answered from the one
/// record it cannot write about somebody else: the durable create receipt.
///
/// Modelled line for line on the wind-down op's `ownership_gate`
/// (`session_wind_down_op.rs:526-581`), and run **before** the typing gate, so
/// a caller that does not own the session never reaches it. No receipt is a
/// refusal, not a pass: a session nobody recorded creating is not this
/// attempt's to type into. A receipt that differs names **the field only and
/// neither value**, the care `attempt_store::ReceiptDiffers` already takes.
fn delivery_ownership_gate(
    identity: &Identity,
    journal: &crate::attempt_store::Journal,
) -> Result<Option<Value>, &'static str> {
    let refused = |reason: &str, field: Option<&str>| {
        let mut answer = json!({
            "phase": "refused",
            // Provisional verb name.
            "verb": "deliver",
            "reason": reason,
            "attempt": attempt_json(identity),
        });
        if let Some(field) = field {
            answer["field"] = json!(field);
        }
        Some(answer)
    };
    let receipt = journal
        .receipt(&identity.task, &identity.attempt)
        .map_err(|_| INVALID)?;
    let Some(receipt) = receipt else {
        return Ok(refused("no_create_receipt", None));
    };
    let differing = if receipt.host != identity.host {
        Some("host")
    } else if receipt.machine != identity.machine {
        Some("machine")
    } else if receipt.session != identity.session_id {
        Some("session")
    } else if receipt.generation != identity.generation {
        Some("generation")
    } else {
        None
    };
    if let Some(field) = differing {
        return Ok(refused("receipt_differs", Some(field)));
    }
    Ok(None)
}

/// The kernel's own answer on whether this attempt may type into this link.
///
/// The gate is the kernel's, asked under `Typing::Deliver`, and a refusal is
/// reported with the kernel's own code verbatim. **Ownership is stated only
/// from observations this attempt actually made**: with none the kernel holds,
/// and holding is correct.
fn typing_plan(
    identity: &Identity,
    seen: &[crate::session_link::Observation],
    receipt_vouched: bool,
) -> Result<(), &'static str> {
    use crate::session_link::{AttemptRef, Intent, LinkRequest, Ownership, Target, Typing};

    let target = Target {
        // The machine, not the provider endpoint: see `host.rs::link_target`.
        host: identity.machine.clone(),
        session_id: identity.session_id.clone(),
        generation: identity.generation,
    };
    let asker = AttemptRef {
        task: identity.task.clone(),
        attempt: identity.attempt.clone(),
    };
    let request = LinkRequest {
        asker: asker.clone(),
        approved_host: identity.machine.clone(),
        current: target.clone(),
        // **Never from the `link` array.** A caller-supplied entry is the
        // caller's own word, and stating ownership from it made the kernel's
        // own check true by construction. `OwnedBy` is stated here only
        // because `receipt_vouched` says the durable create receipt named
        // this exact session, machine, host and generation — which is the
        // record `session_link` requires this variant to rest on. Without it
        // the kernel holds, and holding is correct.
        ownership: if receipt_vouched {
            Ownership::OwnedBy {
                attempt: asker,
                identity: target.clone(),
            }
        } else {
            Ownership::Unstated
        },
        observations: seen.to_vec(),
    };
    let intent = Intent::Type {
        target,
        part: Typing::Deliver,
    };
    match crate::session_link::decide_intent(&request, &intent) {
        Ok(_) => Ok(()),
        // The kernel's own refusal name, reported unchanged.
        Err(refusal) => Err(refusal.name()),
    }
}

/// Phase 2 of a delivery: the adapter's observation, and the row settled by it.
///
/// **Amendment 5**: the observation is the adapter's word and this op cannot
/// verify it. **Amendment 8**: a phase 2 carrying no observation writes the
/// unresolved record for its slot — no row stays Pending by design.
/// **Amendment 9**: the binding is restated here and checked against what the
/// row carries, never merely recomputed.
fn settle_delivery(
    settle: &Value,
    identity: &Identity,
    slot: &str,
    binding: &[u8; 32],
    journal: &crate::attempt_store::Journal,
) -> Result<Value, &'static str> {
    let object = exact_object(settle, &["observed", "binding"])?;
    if let Some(refused) = binding_refusal(object, identity, slot, binding, journal)? {
        return Ok(refused);
    }

    match object.get("observed").map(Value::as_str) {
        // The adapter saw the text land. The only observation that completes a
        // delivery row, and only the adapter can make it.
        Some(Some("delivered")) => {
            // **The departure mark first, and checked on its own.** It records
            // that the adapter went ahead; the completion records what came of
            // it. A completed row whose departure was never written would say
            // an action happened that nothing attests to, so a mark that does
            // not land refuses and settles nothing — never `let _ =`.
            if journal
                .mark_dispatched_slot(&identity.task, &identity.attempt, KIND, slot)
                .is_err()
            {
                return Ok(json!({
                    "phase": "refused",
                    // Provisional verb name.
                    "verb": "deliver",
                    "reason": "mark_not_written",
                    "gate": { "kind": KIND, "slot": slot, "stage": "pending" },
                    "attempt": attempt_json(identity),
                }));
            }
            journal
                .complete_slot(&identity.task, &identity.attempt, KIND, slot)
                .map_err(|_| INVALID)?;
            Ok(json!({
                "phase": "settled",
                "verb": "deliver",
                "gate": { "kind": KIND, "slot": slot, "stage": "completed" },
                "observed": "delivered",
                "attempt": attempt_json(identity),
            }))
        }
        // **The adapter re-queried and declined.** It was handed the expected
        // identity, asked the backend immediately before writing, found the
        // session was not the one named, and sent nothing. That is an
        // observation, not a silence: the delivery provably never left. No
        // departure mark is written, so the row keeps its promise without one
        // and `dispatch_slot` answers `NotSent` to every later reader.
        Some(Some("identity_differs")) => {
            journal
                .record_unresolved_slot(&identity.task, &identity.attempt, KIND, slot)
                .map_err(|_| INVALID)?;
            Ok(json!({
                "phase": "not_sent",
                // Provisional verb name.
                "verb": "deliver",
                "gate": { "kind": KIND, "slot": slot, "stage": "unresolved" },
                "not_sent": { "reason": "identity_differs", "durable": true },
                // **Re-sending is a store question, not a verb question.** The
                // row is adjudicated here, and the store's re-open refuses an
                // adjudicated row, so this delivery cannot be re-opened from
                // this op today. Said plainly rather than by naming a verb
                // (`restart_not_sent`, a provisional name) that would refuse.
                "re_send": {
                    "available": false,
                    "verb": "restart_not_sent",
                    "verb_is_provisional": true,
                    "reason": "row_recorded_unresolved",
                },
                "attempt": attempt_json(identity),
            }))
        }
        // No observation at all: adapter absent, or a timeout. The row becomes
        // unresolved rather than staying Pending, and the delivery is **not**
        // re-sendable — `session-observe` is how it is resolved.
        _ => {
            // **The departure is recorded first here too.** The action was
            // handed over and nothing came back, so whether the text landed is
            // unknown — and unknown is not "nothing happened". A promise with
            // no mark is read as a durable not-sent, which about this row
            // would be a statement nobody is entitled to make. Marking first
            // keeps the two readings apart, and a mark that cannot be written
            // refuses rather than adjudicating on a record that is not there.
            if journal
                .mark_dispatched_slot(&identity.task, &identity.attempt, KIND, slot)
                .is_err()
            {
                return Ok(json!({
                    "phase": "refused",
                    // Provisional verb name.
                    "verb": "deliver",
                    "reason": "mark_not_written",
                    "gate": { "kind": KIND, "slot": slot, "stage": "pending" },
                    "attempt": attempt_json(identity),
                }));
            }
            journal
                .record_unresolved_slot(&identity.task, &identity.attempt, KIND, slot)
                .map_err(|_| INVALID)?;
            Ok(json!({
                "phase": "not_observed",
                "verb": "deliver",
                "gate": { "kind": KIND, "slot": slot, "stage": "unresolved" },
                "not_observed": { "fact": "delivery_outcome", "reason": "no_observation" },
                "next_op": "session-observe",
                "attempt": attempt_json(identity),
            }))
        }
    }
}

/// The binding check both settlement paths share.
fn binding_refusal(
    object: &serde_json::Map<String, Value>,
    identity: &Identity,
    slot: &str,
    binding: &[u8; 32],
    journal: &crate::attempt_store::Journal,
) -> Result<Option<Value>, &'static str> {
    let refusal = |reason: &str| {
        Some(json!({
            "phase": "refused",
            "verb": "deliver",
            "reason": reason,
            "attempt": attempt_json(identity),
        }))
    };
    match text(object, "binding") {
        Ok(stated) if stated == hex32(binding) => {}
        Ok(_) => return Ok(refusal("binding_mismatch")),
        Err(_) => return Ok(refusal("binding_missing")),
    }
    row_binding_refusal(identity, slot, binding, journal)
}

/// The row half of that check, on its own, because the read path has it too.
///
/// A settlement is the word of the adapter **holding this row's binding**, and
/// that is what this establishes: the digest the row was reserved for, asked
/// of the journal and never recomputed from what the caller stated.
fn row_binding_refusal(
    identity: &Identity,
    slot: &str,
    binding: &[u8; 32],
    journal: &crate::attempt_store::Journal,
) -> Result<Option<Value>, &'static str> {
    use crate::attempt_store::Binding;
    let refusal = |reason: &str| {
        Some(json!({
            "phase": "refused",
            // Provisional verb name.
            "verb": "deliver",
            "reason": reason,
            "attempt": attempt_json(identity),
        }))
    };
    match journal.binding_slot(&identity.task, &identity.attempt, KIND, slot, binding) {
        Ok(Binding::Matches) => Ok(None),
        Ok(Binding::Differs) => Ok(refusal("binding_differs_on_the_row")),
        // `Unbound` never matches anything: a row taken before bindings
        // existed cannot be settled by one.
        Ok(_) => Ok(refusal("row_carries_no_binding")),
        Err(_) => Err(INVALID),
    }
}

/// Thirty-two bytes from sixty-four lowercase hex characters, or nothing.
fn binding_from_hex(stated: &str) -> Option<[u8; 32]> {
    if stated.len() != 64 {
        return None;
    }
    let bytes = stated.as_bytes();
    let mut out = [0u8; 32];
    for (index, slot) in out.iter_mut().enumerate() {
        let pair = std::str::from_utf8(&bytes[index * 2..index * 2 + 2]).ok()?;
        *slot = u8::from_str_radix(pair, 16).ok()?;
    }
    Some(out)
}

// ===========================================================================
// session-observe
// ===========================================================================

/// Read what became of one delivery.
///
/// **`read` is not a kind and this op writes no row of its own.** There is no
/// `read` gate, under any name: a read performs nothing, so there is nothing
/// for a later process to have to find out about. What it does write is the
/// settlement of the **delivery row it resolves**, which is the row that was
/// left Pending by a send whose answer never came back.
///
/// **Reading twice stays possible.** A read is not an action and is not
/// at-most-once: a second read of a settled row answers the same thing, and a
/// settlement that has already happened is not re-applied as if new. That is
/// why the slot's stage is read first and `complete_slot` is called only on a
/// row that is not already completed.
pub fn observe(payload: &Value) -> Result<Value, &'static str> {
    use crate::attempt_store::Stage;

    let root = exact_object(payload, OBSERVE_FIELDS)?;
    let identity = Identity::parse(root.get("identity").ok_or(INVALID)?)?;
    let _ledger = decision_for(root.get("approvals").ok_or(INVALID)?, &identity)?;
    let observe = exact_object(
        root.get("observe").ok_or(INVALID)?,
        &["slot", "observed", "binding"],
    )?;
    let slot = text(observe, "slot")?.to_string();
    let journal_root = Path::new(text(root, "journal_root")?);

    let Ok(journal) = crate::attempt_store::Journal::open(journal_root) else {
        return Ok(json!({ "phase": "refused", "reason": "journal_unavailable" }));
    };

    // A slot nobody reserved is not a delivery. Nothing is created for it and
    // nothing is invented about it: a read cannot bring a row into being.
    let stage = match journal.status_slot(&identity.task, &identity.attempt, KIND, &slot) {
        Ok(stage) => stage,
        Err(_) => Stage::Absent,
    };
    if stage == Stage::Absent {
        return Ok(json!({
            "phase": "refused",
            "op": "session-observe",
            "reason": "no_such_delivery",
            "attempt": attempt_json(&identity),
        }));
    }

    // **The binding, before any write.** A read settles a row only on the word
    // of whoever holds that row's binding: without it, any caller of this
    // attempt could complete any row of it as delivered, which is the one
    // thing a settlement may never be. The same check the settle path makes,
    // made from the row rather than recomputed — this path has no delivery
    // text to recompute from, and a digest a caller restates is not evidence
    // on its own anyway.
    let refuse = |reason: &str| {
        Ok(json!({
            "phase": "refused",
            "op": "session-observe",
            "reason": reason,
            "settles": { "kind": KIND, "slot": slot },
            "attempt": attempt_json(&identity),
        }))
    };
    let Ok(stated) = text(observe, "binding") else {
        return refuse("binding_missing");
    };
    let Some(stated) = binding_from_hex(stated) else {
        return refuse("binding_malformed");
    };
    if let Some(refused) = row_binding_refusal(&identity, &slot, &stated, &journal)? {
        let reason = refused["reason"].as_str().unwrap_or("binding_refused");
        return refuse(reason);
    }

    let settles = json!({ "kind": KIND, "slot": slot });
    match observe.get("observed").map(Value::as_str) {
        Some(Some("delivered")) => {
            // Idempotent on purpose: reading twice is reading, not acting.
            if stage != Stage::Completed {
                // The departure first, as everywhere a row is settled: a
                // completed row whose departure was never recorded is read
                // as never sent by whoever arrives next.
                if journal
                    .mark_dispatched_slot(&identity.task, &identity.attempt, KIND, &slot)
                    .is_err()
                {
                    return refuse("mark_not_written");
                }
                journal
                    .complete_slot(&identity.task, &identity.attempt, KIND, &slot)
                    .map_err(|_| INVALID)?;
            }
            Ok(json!({
                "phase": "settled",
                "op": "session-observe",
                "settles": settles,
                "observed": "delivered",
                "attempt": attempt_json(&identity),
            }))
        }
        _ => {
            // Nothing resolved. The row is recorded unresolved rather than left
            // Pending (amendment 8) — and a later read may still settle it,
            // which is exactly why a read is repeatable.
            //
            // **The departure is recorded first**, as both settlement arms do.
            // The action was handed over and nothing came back about it, so
            // whether it landed is unknown; a promised row with no mark is
            // read as a durable not-send, which about this row would be a
            // statement nobody is entitled to make. A mark that cannot be
            // written refuses, and nothing is adjudicated on a record that is
            // not there.
            if stage == Stage::Pending {
                if journal
                    .mark_dispatched_slot(&identity.task, &identity.attempt, KIND, &slot)
                    .is_err()
                {
                    return refuse("mark_not_written");
                }
                journal
                    .record_unresolved_slot(&identity.task, &identity.attempt, KIND, &slot)
                    .map_err(|_| INVALID)?;
            }
            Ok(json!({
                "phase": "not_observed",
                "op": "session-observe",
                "settles": settles,
                "not_observed": { "fact": "delivery_outcome", "reason": "no_observation" },
                "attempt": attempt_json(&identity),
            }))
        }
    }
}
