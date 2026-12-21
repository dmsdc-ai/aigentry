//! `session-wind-down` — the second slice of the session seam: **detach,
//! release, stop, confirm_stop**.
//!
//! Decided in `../in/SessionOps-decision.md` and its addendum 2 (amendments 7
//! to 12). Stop comes before delivery in this seam for one reason: **a wrong
//! target does the most harm here.** A delivery to the wrong session is noise;
//! a stop to the wrong session destroys somebody else's work.
//!
//! ## What this op is not
//!
//! * **It stops nothing.** The backend is
//!   [`crate::session_plan_op::PlanningBackend`], which performs no IO and says
//!   so. Phase 1 names the one action; the product's session adapter performs
//!   it; phase 2 hands back the raw observation or says it has none.
//! * **It decides nothing.** Every gate stays in `policy.rs`,
//!   `session_client.rs` and `session_link.rs`. A refusal is the kernel's own
//!   code, verbatim.
//! * **Its answer is a report, never a permission.** No permit, receipt or
//!   token crosses the boundary, so a second caller has nothing to replay. The
//!   gate that matters is the journal row.
//!
//! ## The invariants this slice must hold
//!
//! * **D04-X** — a stop for another owner or another generation performs
//!   **zero** actions. Not "is refused after acting": nothing is ever named.
//! * **D04-R** — a stop whose answer was lost is **never re-sent**, and can
//!   only be confirmed. Amendment 8 generalises it: no row stays Pending by
//!   design, and a Pending stop found by a later phase 1 is treated exactly as
//!   unresolved.
//! * **`confirm_stop` is its own verb** — it is never a retry of the stop and
//!   never names the destructive action.
//! * **The `Condition`** C06 attaches to a stop on a released link is enforced
//!   **before the action is named**, discharged by a re-query receipt of host,
//!   id and generation. **No receipt, no action**: the answer is
//!   `not_observed`.
//! * **Amendment 7** — the named action carries the expected identity, for the
//!   adapter to re-query immediately before its write.
//! * **Amendment 9** — the binding digest covers the reservation key itself.

use std::path::Path;

use serde_json::{json, Value};

use crate::session_plan_op::{
    attempt_json, decision_for, exact_object, number, observations, text, Identity, Observations,
    INVALID,
};

/// The request's own keys. Nothing else is accepted: an unknown key is a
/// caller mistake, never something this op quietly ignores.
const REQUEST_FIELDS: &[&str] = &[
    "identity",
    "verb",
    "approvals",
    "observations",
    "journal_root",
    "requery",
    "link",
    "settle",
];

/// The four verbs of the wind-down. Each is its own act with its own gate;
/// none is a mode of another.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Verb {
    /// Let go of this entry's own viewer. The session keeps running.
    Detach,
    /// Give up the link this attempt owns. Still destroys nothing.
    Release,
    /// End the session. The one destructive verb here.
    Stop,
    /// Settle a stop whose answer was lost. **Never re-sends it.**
    ConfirmStop,
}

impl Verb {
    fn parse(value: Option<&Value>) -> Result<Self, &'static str> {
        match value.and_then(Value::as_str) {
            Some("detach") => Ok(Verb::Detach),
            Some("release") => Ok(Verb::Release),
            Some("stop") => Ok(Verb::Stop),
            Some("confirm_stop") => Ok(Verb::ConfirmStop),
            _ => Err(INVALID),
        }
    }

    /// The stable name this verb crosses the wire under.
    pub(crate) fn name(self) -> &'static str {
        match self {
            Verb::Detach => "detach",
            Verb::Release => "release",
            Verb::Stop => "stop",
            Verb::ConfirmStop => "confirm_stop",
        }
    }

    /// The row a settlement of this verb **also** settles, besides its own.
    ///
    /// `confirm_stop` has its own row from store12 on — it records that the
    /// question was asked — but the answer it brings back is what finally
    /// settles the **stop's** row, which phase 2 of the stop left `Unresolved`
    /// (amendment 8). So a confirmation settles two rows, each under its own
    /// kind and its own binding; neither borrows the other's digest.
    fn also_settles(self) -> Option<Self> {
        match self {
            Verb::ConfirmStop => Some(Verb::Stop),
            _ => None,
        }
    }

    /// Does this verb's action leave this process at the hand-back?
    ///
    /// A **release** does: it tells the service to give up the link, and the
    /// action leaves this op's hands the moment phase 1 answers. A **stop**
    /// does not — its departure is the adapter's, and phase 2 is where this op
    /// learns whether it happened, which is exactly what F2 turns on. A detach
    /// closes a viewer on this side only.
    fn departs_at_handback(self) -> bool {
        matches!(self, Verb::Release)
    }

    /// The journal kind this verb's row is written under.
    ///
    /// **store12 adds `confirm_stop`, `detach` and `release`** to the
    /// allow-list (`attempt_store.rs:381`), which is what JoinLib16 asked for
    /// in `out/host17-store-request.md`. Every verb has its own row now; none
    /// borrows another's name, and `Verb::kind` no longer answers `None`.
    fn kind(self) -> &'static str {
        match self {
            Verb::Detach => "detach",
            Verb::Release => "release",
            Verb::Stop => "stop",
            Verb::ConfirmStop => "confirm_stop",
        }
    }
}

/// The slot a verb's row lives in: **the target it is about**.
///
/// Wave26b F3. The row used to be keyed `(task, attempt, kind)` with no target,
/// so one attempt's completed stop of session A answered `already_completed`
/// for session B — a session nobody had stopped. Amendment 9's binding already
/// separated the two requests; nothing keyed by it was ever read. The slot is
/// sixteen hex characters of a length-prefixed digest over the same four
/// identity fields the receipt holds, so it is always a valid identifier
/// whatever the caller's session id contains.
fn target_slot(identity: &Identity) -> String {
    wind_down_slot(
        &identity.host,
        &identity.machine,
        &identity.session_id,
        identity.generation,
    )
}

/// The same slot, for a caller that holds the four identity fields.
///
/// Public because a **recovering adapter needs it**: after a crash it has the
/// identity but no answer from phase 1, and reading the row for a target is how
/// it finds out whether the action left. It is a key, not a permission — it
/// authorises nothing, and the row it names is still gated by the binding.
pub fn wind_down_slot(host: &str, machine: &str, session_id: &str, generation: u64) -> String {
    let generation = generation.to_string();
    fnv_chain(&[host, machine, session_id, &generation])[..16].to_string()
}

/// A plain FNV-1a chain over length-prefixed fields, widened to 32 bytes by
/// four independently-seeded passes, as 64 lowercase hex characters. Length
/// prefixes matter: without them `("ab","c")` and `("a","bc")` would collide,
/// and session ids are caller data.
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

// ===========================================================================
// The re-query receipt
// ===========================================================================

/// What the product's session adapter **observed** when it asked the backend
/// to identify the target, after the kernel's plan and before anything is
/// named.
///
/// **`host` here is the kernel's `host`: the machine the session runs on**,
/// not `identity.host`, which names the provider endpoint and is not where a
/// session lives. That is the same distinction `host.rs::link_target` makes,
/// and the named action carries both fields so the adapter never has to guess
/// which one it was asked to re-query.
///
/// This is an observation and nothing else. **Amendment 5 is absolute here:**
/// no CLI flag and no user-typed field may supply one, and the engine cannot
/// verify it — it can only refuse to act when it is absent. The three fields
/// are exactly what the `Condition::ConfirmHostAndGeneration` names, so a
/// receipt that answers two of the three discharges nothing.
#[derive(Clone, Debug)]
pub(crate) struct Receipt {
    host: String,
    session_id: String,
    generation: u64,
}

impl Receipt {
    fn parse(value: Option<&Value>) -> Result<Option<Self>, &'static str> {
        let Some(value) = value else {
            return Ok(None);
        };
        if value.is_null() {
            return Ok(None);
        }
        let object = exact_object(value, &["host", "session_id", "generation"])?;
        if object.len() != 3 {
            return Err(INVALID);
        }
        Ok(Some(Receipt {
            host: text(object, "host")?.to_string(),
            session_id: text(object, "session_id")?.to_string(),
            generation: number(object, "generation")?,
        }))
    }

    /// Does this receipt name the very target the request is about?
    ///
    /// All three must match. A generation that moved means the session this
    /// attempt knew is gone and a different one wears its id — which is the
    /// D04-X case, not a near miss to be tolerated.
    fn names(&self, identity: &Identity) -> bool {
        self.host == identity.machine
            && self.session_id == identity.session_id
            && self.generation == identity.generation
    }
}

/// The identity the named action carries, so the adapter re-queries for the
/// same thing immediately before its write (**amendment 7**). It is the
/// request's own identity restated, never a value this op derived: the whole
/// point is that the adapter and the engine are talking about one target.
fn expected_json(identity: &Identity) -> Value {
    json!({
        "host": identity.host,
        "machine": identity.machine,
        "session_id": identity.session_id,
        "generation": identity.generation,
    })
}

// ===========================================================================
// The binding (amendments 1 and 9)
// ===========================================================================

/// The binding digest for one reservation.
///
/// **Amendment 1** binds host, machine, session id, generation and the action.
/// **Amendment 9** adds the reservation key itself — task, attempt, kind and
/// slot — so the same verb against one session at one generation from two
/// different attempts gives two different bindings, and a digest cannot be
/// carried from one row to another.
///
/// Phase 2 recomputes this from the same inputs and the journal refuses a
/// mismatch (`attempt_store.rs`, `reserve_bound`/`binding`, write-once). The
/// digest is never parsed and nothing is read out of it: the only operation is
/// equality.
fn binding_for(identity: &Identity, verb: Verb, kind: &str, slot: Option<&str>) -> [u8; 32] {
    // A plain FNV-1a chain over length-prefixed fields, widened to 32 bytes by
    // chaining four independently-seeded passes. Length prefixes matter: without
    // them `("ab","c")` and `("a","bc")` would collide, and session ids are
    // caller data.
    let mut parts: Vec<&str> = vec![
        &identity.host,
        &identity.machine,
        &identity.session_id,
        verb.name(),
        &identity.task,
        &identity.attempt,
        kind,
    ];
    let generation = identity.generation.to_string();
    parts.push(&generation);
    if let Some(slot) = slot {
        parts.push(slot);
    }

    let mut out = [0u8; 32];
    for (block, seed) in out.chunks_mut(8).zip([
        0xcbf2_9ce4_8422_2325_u64,
        0x9e37_79b9_7f4a_7c15,
        0x517c_c1b7_2722_0a95,
        0xff51_afd7_ed55_8ccd,
    ]) {
        let mut hash = seed;
        for part in &parts {
            for byte in part.len().to_le_bytes().iter().chain(part.as_bytes()) {
                hash ^= u64::from(*byte);
                hash = hash.wrapping_mul(0x1000_0000_01b3);
            }
        }
        block.copy_from_slice(&hash.to_be_bytes());
    }
    out
}

// ===========================================================================
// What the adapter observed of the link
// ===========================================================================

/// The link observations the adapter states, read into C06's own type. The
/// caller says what it *saw*; the kernel alone decides what that means, and
/// this op never promotes an absent observation into a live link.
pub(crate) fn link_observations(
    value: Option<&Value>,
    identity: &Identity,
) -> Result<Vec<crate::session_link::Observation>, &'static str> {
    use crate::session_link::Observation as O;

    let target = crate::session_link::Target {
        host: identity.machine.clone(),
        session_id: identity.session_id.clone(),
        generation: identity.generation,
    };
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    value
        .as_array()
        .ok_or(INVALID)?
        .iter()
        .map(|row| {
            let object = exact_object(row, &["kind"])?;
            match text(object, "kind")? {
                "link_opened" => Ok(O::LinkOpened {
                    target: target.clone(),
                }),
                "link_closed" => Ok(O::LinkClosed {
                    target: target.clone(),
                }),
                "viewer_closed" => Ok(O::ViewerClosed {
                    target: target.clone(),
                }),
                // **c6g**: this attempt asked the service to stop the session.
                // Stated on the request, not the answer. Without it a caller
                // stating only `stop_confirmed` would settle a stop nobody
                // asked for, and the kernel now refuses that with
                // `StopNotRequested`.
                "stop_requested" => Ok(O::StopRequested {
                    target: target.clone(),
                }),
                // The terminal service confirmed the stop. This is the only
                // observation that says a session ended, and only the adapter
                // can make it.
                "stop_confirmed" => Ok(O::StopConfirmed {
                    target: target.clone(),
                }),
                _ => Err(INVALID),
            }
        })
        .collect()
}

// ===========================================================================
// The op
// ===========================================================================

pub(crate) fn dispatch(payload: &Value) -> Result<Value, &'static str> {
    let root = exact_object(payload, REQUEST_FIELDS)?;
    let identity = Identity::parse(root.get("identity").ok_or(INVALID)?)?;
    let verb = Verb::parse(root.get("verb"))?;
    let _ledger = decision_for(root.get("approvals").ok_or(INVALID)?, &identity)?;
    let observed: Observations = observations(root.get("observations").ok_or(INVALID)?)?;
    let receipt = Receipt::parse(root.get("requery"))?;
    let seen = link_observations(root.get("link"), &identity)?;
    let journal_root = Path::new(text(root, "journal_root")?);

    // The journal is read before anything else happens, and this op never
    // creates one: a typo must not get its own empty journal in which every
    // attempt looks unstarted.
    let Ok(journal) = crate::attempt_store::Journal::open(journal_root) else {
        return Ok(json!({ "phase": "refused", "reason": "journal_unavailable" }));
    };

    if let Some(settle) = root.get("settle") {
        return settle_phase(settle, &identity, verb, &seen, &journal);
    }

    plan_phase(&identity, verb, &observed, receipt, &seen, &journal)
}

/// Phase 1. **Every refusal check below runs before the reservation**
/// (amendment 2), so a `Pending` row always means an action was named.
fn plan_phase(
    identity: &Identity,
    verb: Verb,
    observed: &Observations,
    receipt: Option<Receipt>,
    seen: &[crate::session_link::Observation],
    journal: &crate::attempt_store::Journal,
) -> Result<Value, &'static str> {
    // ---- check 1: the stop row **for this target**, read before anything
    // else (D04-R, am. 8, and Wave26b F3 for the slot).
    let slot = target_slot(identity);
    let stop_stage = journal
        .status_slot(&identity.task, &identity.attempt, "stop", &slot)
        .map_err(|_| INVALID)?;
    if let Some(answer) = row_gate(identity, verb, stop_stage) {
        return Ok(answer);
    }

    // ---- check 2: ownership, from a durable record and never the caller's
    // word (amendment 10). See `ownership_today` for what this can and cannot
    // yet prove.
    if let Some(answer) = ownership_gate(identity, verb, journal)? {
        return Ok(answer);
    }

    // ---- check 3: the kernel's plan, and the Condition it attaches.
    let condition = match link_plan(identity, verb, seen, journal) {
        Ok(condition) => condition,
        Err(refusal) => {
            return Ok(json!({
                "phase": "refused",
                "verb": verb.name(),
                "reason": refusal,
                "attempt": attempt_json(identity),
            }));
        }
    };

    // ---- check 4: discharge that Condition with the re-query receipt. **No
    // receipt, no action** — the answer is not-observed, not a refusal, because
    // nobody has told this op what is in front of it.
    if let Some(answer) = discharge(identity, verb, condition, receipt.as_ref()) {
        return Ok(answer);
    }

    // ---- nothing left to refuse: reserve, bound, and name the one action.
    reserve_and_name(identity, verb, observed, journal)
}

/// **D04-R and amendment 8**, as one gate over the stop row.
///
/// A `Pending` row found here means the product crashed between phase 1 and
/// phase 2, and amendment 8 says to treat it exactly as `Unresolved`: nothing
/// is re-sent blind and nothing is stranded. For a stop the only way forward
/// is `confirm_stop`; for `confirm_stop` itself an open row is precisely what
/// it is for.
fn row_gate(identity: &Identity, verb: Verb, stage: crate::attempt_store::Stage) -> Option<Value> {
    use crate::attempt_store::Stage;
    // **An open row for this target still answers `confirm_only`, even when the
    // journal says NotSent.** My first cut of F2 exempted NotSent here, on the
    // reasoning that nothing left so naming the action again sends no second
    // stop. Measured, that was wrong twice over: the store cannot re-open a
    // reserved row (`reserve_write_ahead_slot` answers `AlreadyCompleted` /
    // `gate_unavailable`), so the exemption turned an informative
    // `confirm_only` into a bare `gate_unavailable`; and for *this* target
    // nothing has changed, so `confirm_stop` really is the verb that can move
    // it. F2 is answered by the keying and the durable record instead — a
    // not-sent row no longer locks the attempt for **other** targets, and
    // `dispatch_slot` tells not-sent from a lost answer. Re-opening a
    // demonstrably not-sent row needs a store call that does not exist; it is
    // asked for in `out/host19-store-request.md`.
    let open = matches!(stage, Stage::Pending | Stage::Unresolved);
    match verb {
        // A stop that already has an open row is **never re-sent**. The answer
        // names no action and says which verb can move it.
        Verb::Stop if open => Some(json!({
            "phase": "confirm_only",
            "verb": "stop",
            "gate": if stage == Stage::Pending { "pending" } else { "unresolved" },
            "reason": "stop_answer_unknown",
            "next_verb": "confirm_stop",
            "attempt": attempt_json(identity),
        })),
        Verb::Stop if stage == Stage::Completed => Some(json!({
            "phase": "already_completed",
            "verb": "stop",
            "gate": "completed",
            "attempt": attempt_json(identity),
        })),
        // Confirming needs something to confirm. An absent row means this
        // attempt never sent a stop, and confirming one it never sent would be
        // inventing the fact.
        Verb::ConfirmStop if stage == Stage::Absent => Some(json!({
            "phase": "refused",
            "verb": "confirm_stop",
            "reason": "no_stop_to_confirm",
            "attempt": attempt_json(identity),
        })),
        Verb::ConfirmStop if stage == crate::attempt_store::Stage::Completed => Some(json!({
            "phase": "already_completed",
            "verb": "confirm_stop",
            "gate": "completed",
            "attempt": attempt_json(identity),
        })),
        _ => None,
    }
}

/// **Amendment 10, in full.** Ownership is decided from the durable create
/// receipt plus the adapter's current identity answer — never from the
/// caller's word, and **no record means not owned**.
///
/// store12 supplies the receipt (`write_receipt` / `receipt`,
/// `attempt_store.rs:1030`, `:1064`), carrying host, machine, session and
/// generation. That closes the gap JoinLib16 had to state: the journal row
/// alone said *that* this attempt created a session, not *which* one, so an
/// attempt could name an id it never created and a matching re-query would
/// wave it through. The receipt is compared field by field now, and the three
/// cases `out/host17-store-request.md` left waiting are written.
///
/// A detach lets go of this entry's own viewer and destroys nothing, so it is
/// not gated on having created the session.
fn ownership_gate(
    identity: &Identity,
    verb: Verb,
    journal: &crate::attempt_store::Journal,
) -> Result<Option<Value>, &'static str> {
    if verb == Verb::Detach {
        return Ok(None);
    }
    let receipt = journal
        .receipt(&identity.task, &identity.attempt)
        .map_err(|_| INVALID)?;
    let Some(receipt) = receipt else {
        return Ok(Some(not_owned(identity, verb, "no_create_receipt", None)));
    };
    // The receipt names a session. If it is not the one being named here, this
    // attempt is winding down something it did not create — the case the row
    // alone could never see.
    // **The field, never the value (Wave26b).** My JoinLib17 cut printed the
    // receipt back — host, machine, session and generation — which hands a
    // caller asking about a session it does not own the identity of one it
    // does. The store itself is careful about exactly this
    // (`ReceiptDiffers(field)`, `attempt_store.rs:582-598`, naming the field
    // and printing neither value) and this boundary was undoing that care.
    // Measured by `the_receipt_refuses_a_stop_of_a_session_this_attempt_never_created`.
    let differing = if receipt.host != identity.host {
        Some("host")
    } else if receipt.session != identity.session_id {
        Some("session")
    } else if receipt.generation != identity.generation {
        Some("generation")
    } else {
        None
    };
    if let Some(field) = differing {
        return Ok(Some(not_owned(
            identity,
            verb,
            "receipt_names_another_session",
            Some(field),
        )));
    }
    // The machine is checked separately, and reported separately: a receipt for
    // the right session on the wrong machine is still not this allowance's to
    // wind down, and saying *which* field differed is what makes the refusal
    // actionable rather than merely correct.
    if receipt.machine != identity.machine {
        return Ok(Some(not_owned(
            identity,
            verb,
            "receipt_names_another_machine",
            Some("machine"),
        )));
    }
    Ok(None)
}

/// One shape for every not-owned answer: a reason, and the record that says so.
/// One shape for every not-owned answer: a reason, the field that differed, and
/// **no value from the receipt**. Which field is enough to act on; what it holds
/// is not this caller's to learn.
fn not_owned(identity: &Identity, verb: Verb, reason: &str, field: Option<&str>) -> Value {
    let mut out = json!({
        "phase": "refused",
        "verb": verb.name(),
        "reason": "not_owned",
        "evidence": { "rule": reason },
        "attempt": attempt_json(identity),
    });
    if let Some(field) = field {
        out["evidence"]["field"] = json!(field);
    }
    out
}

/// Ask C06 what this verb would plan, and return **the Condition it attached**
/// rather than merely its yes or no. A plan whose condition is thrown away is
/// a condition nobody enforces — the defect Host16 (f) fixed in the entry, and
/// this slice does not reintroduce it.
/// The ownership evidence the kernel is given, read from the store's create
/// receipt (store12) and from nothing else.
///
/// **link1.** Both sites used to state `OwnedBy` whenever the caller's `link`
/// array was non-empty, so C06's ownership question was answered by the
/// caller: a completed `create` row for session A let an honest adapter get
/// `stop B` named and reserved. The three distinctions the unit asks for are
/// all here, and the third is the one that is easy to lose: **"could not
/// look" is `Unstated`, not `NotOwned`** — both refuse, and they refuse for
/// different reasons.
fn ownership_from_receipt(
    identity: &Identity,
    journal: &crate::attempt_store::Journal,
    asker: &crate::session_link::AttemptRef,
    target: &crate::session_link::Target,
) -> crate::session_link::Ownership {
    use crate::session_link::Ownership;
    match journal.receipt(&identity.task, &identity.attempt) {
        Ok(Some(receipt))
            if receipt.host == identity.host
                && receipt.machine == identity.machine
                && receipt.session == identity.session_id
                && receipt.generation == identity.generation =>
        {
            Ownership::OwnedBy {
                attempt: asker.clone(),
                // Equal to the receipt's identity by the arm above, field for
                // field: the kernel is handed what was proven, not what was
                // asked.
                identity: target.clone(),
            }
        }
        // A receipt, for another session — looked, and this is not it.
        Ok(Some(_)) => Ownership::NotOwned,
        // Looked, nothing there.
        Ok(None) => Ownership::NotOwned,
        // Could not look: hold, never assume.
        Err(_) => Ownership::Unstated,
    }
}

fn link_plan(
    identity: &Identity,
    verb: Verb,
    seen: &[crate::session_link::Observation],
    journal: &crate::attempt_store::Journal,
) -> Result<Option<crate::session_link::Condition>, &'static str> {
    use crate::session_link::{AttemptRef, Intent, LinkRequest, Planned, Target};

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
        // **link1: from the store's create receipt, never from `link`.** The
        // caller's observations do not reach this expression at all; what the
        // kernel is given is the identity the receipt was written for, so the
        // two can never drift.
        ownership: ownership_from_receipt(identity, journal, &asker, &target),
        observations: seen.to_vec(),
    };
    let intent = match verb {
        Verb::Detach | Verb::Release => Intent::Close { target },
        Verb::Stop => Intent::Cancel { target },
        Verb::ConfirmStop => Intent::ConfirmStop { target },
    };
    match crate::session_link::decide_intent(&request, &intent) {
        Ok(Planned::RequestStop { condition, .. }) => Ok(Some(condition)),
        Ok(_) => Ok(None),
        // **`StopNotConfirmed` on a `confirm_stop` phase 1 is the premise, not
        // a refusal.** The kernel's `ConfirmStop` intent means "record that
        // this stop is confirmed", and it rightly refuses while nothing
        // observed says the session stopped. That is exactly the state in
        // which asking the service is the correct verb — the observation this
        // phase goes to fetch is the one the kernel is missing. Every other
        // refusal of the kernel's is reported unchanged.
        Err(crate::session_link::Refusal::StopNotConfirmed) if verb == Verb::ConfirmStop => {
            Ok(None)
        }
        Err(refusal) => Err(link_refusal_name(refusal)),
    }
}

/// The kernel's own refusal name, reported unchanged.
fn link_refusal_name(refusal: crate::session_link::Refusal) -> &'static str {
    refusal.name()
}

/// Is this stop **confirmable** on what the adapter observed?
///
/// Asked in phase 2 only, and deliberately **not** through [`link_plan`]:
/// that function exempts `StopNotConfirmed` because in phase 1 it is the
/// premise of asking. Here it is the answer, and the whole point of the check
/// — a row must not complete on the strength of a bare string when nothing
/// observed says the session stopped.
/// **Wave28b F7: the engine supplies `StopRequested` itself.**
///
/// `confirmable` used to pass only the caller's `seen`, so an honest adapter
/// reporting `observed: "stopped"` with `link: [{"kind": "stop_confirmed"}]` was
/// refused `stop_not_requested` and a **correct stop settled as a refusal**.
/// Measured on joinlib18 + sessionops4 before this change
/// (`joinlib19-logs/010-f7-red.log`): the fix in JoinLib17 taught
/// `host.rs::stop` to record the request, which is the in-process path; the
/// split-phase op had no equivalent, because here the *adapter* never requests
/// anything — **this engine did**, in phase 1.
///
/// So the fact comes from the engine's own journalled row and from nowhere
/// else: a `stop` row for this target exists only because this attempt's phase
/// 1 reserved it. It is **not** taken from the caller — a caller stating
/// `stop_requested` with no row still gets nothing from this function, and a
/// row with no caller statement is enough. That is the difference between a
/// fact the engine can vouch for and a claim it cannot.
fn confirmable(
    identity: &Identity,
    seen: &[crate::session_link::Observation],
    journal: &crate::attempt_store::Journal,
) -> Result<(), &'static str> {
    use crate::session_link::{AttemptRef, Intent, LinkRequest, Target};

    let target = Target {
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
        // link1, as above: the receipt is the evidence, not the `link` array.
        ownership: ownership_from_receipt(identity, journal, &asker, &target),
        observations: observed_with_the_engines_own_request(identity, seen, journal, &target),
    };
    crate::session_link::decide_intent(&request, &Intent::ConfirmStop { target })
        .map(|_| ())
        .map_err(link_refusal_name)
}

/// The caller's observations, plus `StopRequested` **if this attempt's own stop
/// row says so** — read from the journal, never from the request.
fn observed_with_the_engines_own_request(
    identity: &Identity,
    seen: &[crate::session_link::Observation],
    journal: &crate::attempt_store::Journal,
    target: &crate::session_link::Target,
) -> Vec<crate::session_link::Observation> {
    use crate::attempt_store::Stage;
    use crate::session_link::Observation;

    let mut observations = seen.to_vec();
    let already = observations
        .iter()
        .any(|o| matches!(o, Observation::StopRequested { .. }));
    if already {
        return observations;
    }
    let reserved = journal
        .status_slot(
            &identity.task,
            &identity.attempt,
            Verb::Stop.kind(),
            &target_slot(identity),
        )
        .map(|stage| stage != Stage::Absent)
        .unwrap_or(false);
    if reserved {
        // **At the front, not the end.** The request precedes the answer in
        // fact, and the kernel reads the sequence as a sequence: appended after
        // a `stop_confirmed` that has already ended the link, the observation
        // is quarantined as arriving on an ended link and `view.stop_requested`
        // stays false. Measured — the first cut of this fix pushed and the
        // reviewer's input was still refused `stop_not_requested`.
        observations.insert(
            0,
            Observation::StopRequested {
                target: target.clone(),
            },
        );
    }
    observations
}

/// Discharge the `Condition` the kernel attached, **before any action is
/// named**.
///
/// `ConfirmHostAndGeneration` is the condition a stop on a released link
/// carries: the caller must re-identify host, id and generation immediately
/// before acting. The only admissible evidence is the adapter's re-query
/// receipt.
///
/// Three outcomes, and the difference between the last two matters:
///
/// * the receipt names the target → the condition is discharged, nothing is
///   returned here and the action is named below;
/// * the receipt names something else → **refused**, zero actions. This is
///   D04-X: another generation wearing the same id is not a near miss;
/// * there is no receipt → **not-observed**, zero actions. Nobody has told
///   this op what is in front of it, and a missing observation is never
///   promoted into a satisfied condition.
fn discharge(
    identity: &Identity,
    verb: Verb,
    condition: Option<crate::session_link::Condition>,
    receipt: Option<&Receipt>,
) -> Option<Value> {
    use crate::session_link::Condition as C;

    match condition {
        None | Some(C::LinkIsLive) => None,
        Some(C::SessionAlreadyStopped) => Some(json!({
            "phase": "refused",
            "verb": verb.name(),
            "reason": "already_ended",
            "attempt": attempt_json(identity),
        })),
        Some(C::ConfirmHostAndGeneration) => match receipt {
            Some(receipt) if receipt.names(identity) => None,
            Some(receipt) => Some(json!({
                "phase": "refused",
                "verb": verb.name(),
                "reason": "identity_differs",
                "expected": expected_json(identity),
                "observed": {
                    "host": receipt.host,
                    "session_id": receipt.session_id,
                    "generation": receipt.generation,
                },
                "attempt": attempt_json(identity),
            })),
            None => Some(json!({
                "phase": "not_observed",
                "verb": verb.name(),
                "not_observed": {
                    "fact": "target_identity",
                    "reason": "no_requery_receipt",
                    "condition": "confirm_host_and_generation",
                },
                "attempt": attempt_json(identity),
            })),
        },
    }
}

/// Reserve the row — **bound** — and name the one action.
///
/// The reservation comes last, after every refusal check above, so a `Pending`
/// row always means an action was named (amendment 2). The binding is written
/// with the reservation and is what phase 2 must restate (amendments 1 and 9).
fn reserve_and_name(
    identity: &Identity,
    verb: Verb,
    observed: &Observations,
    journal: &crate::attempt_store::Journal,
) -> Result<Value, &'static str> {
    // **Every verb reserves, on the slot of the target it is about.** store10
    // had no kind for detach, release or confirm_stop, so those three answered
    // `unjournalled_action`; store12 adds all three (`attempt_store.rs:381`),
    // so those branches are gone, not left as dead paths. A confirmation
    // reserves too: the question being asked is a fact worth a row, and without
    // one a second process cannot tell a confirmation in flight from one never
    // sent.
    //
    // **Every** row carries store12's write-ahead promise now, which is what
    // makes `NotSent` readable at all (`attempt_store.rs:490-497`: a row
    // without it answers Unknown, never NotSent). JoinLib17 gave the promise
    // only to the release, reasoning that the engine has no departure moment
    // for a stop — true, but it is the *adapter's* departure the row records,
    // and phase 2 is where this op learns of it. That reasoning cost F2: a
    // known not-sent had nowhere durable to be written. The promise is written
    // **with** the reservation in one call (Wave26b F2) — it is what makes `NotSent` readable later. The
    // departure is marked here only for a verb whose action leaves at the
    // hand-back; a stop's departure is the adapter's, and phase 2 marks it on
    // the evidence.
    let kind = verb.kind();
    let slot = target_slot(identity);
    let binding = binding_for(identity, verb, kind, Some(&slot));
    let reserved = journal
        .reserve_write_ahead_slot(
            &identity.task,
            &identity.attempt,
            kind,
            &slot,
            Some(&binding),
        )
        .and_then(|()| {
            if verb.departs_at_handback() {
                journal.mark_dispatched_slot(&identity.task, &identity.attempt, kind, &slot)
            } else {
                Ok(())
            }
        });
    if reserved.is_err() {
        return Ok(json!({
            "phase": "refused",
            "verb": verb.name(),
            "reason": "gate_unavailable",
            "attempt": attempt_json(identity),
        }));
    }
    let _ = observed;
    let mut out = json!({
        "phase": "action",
        // The question, never the deed: confirming asks the service what became
        // of a stop already sent. It cannot send one.
        "verb": verb.name(),
        "action": { "verb": verb.name(), "expected": expected_json(identity) },
        "settlement": "awaits_service",
        "gate": {
            "kind": kind,
            "slot": slot,
            "reserved": true,
            "departed": verb.departs_at_handback(),
        },
        "binding": hex32(&binding),
        "attempt": attempt_json(identity),
    });
    if let Some(also) = verb.also_settles() {
        // **The adapter's §3.** A confirmation names the stop row it will
        // settle **and that row's own digest**, derived here from the
        // journalled target — never from a caller-stated identity, and never
        // from something the adapter had to keep across the crash that is the
        // whole reason `confirm_stop` exists. Before this a fresh process had
        // no way to state it and carried `binding_missing` through.
        out["settles"] = json!({
            "kind": also.kind(),
            "slot": slot,
            "binding": hex32(&binding_for(identity, also, also.kind(), Some(&slot))),
        });
        out["gate"]["settles"] = json!(also.kind());
    }
    Ok(out)
}

/// Read what binding this verb's row carries, on the target's slot.
fn row_binding(
    journal: &crate::attempt_store::Journal,
    identity: &Identity,
    verb: Verb,
    expected: &[u8; 32],
) -> Result<crate::attempt_store::Binding, crate::attempt_store::JournalError> {
    journal.binding_slot(
        &identity.task,
        &identity.attempt,
        verb.kind(),
        &target_slot(identity),
        expected,
    )
}

/// Settle this verb's own row, and the row its answer also settles.
///
/// A confirmation settles two: its own `confirm_stop` row — the question was
/// asked and answered — and the `stop` row phase 2 of the stop left
/// `Unresolved`. The stop's row is settled under the stop's kind, never under
/// the confirmation's.
fn settle_rows(
    journal: &crate::attempt_store::Journal,
    identity: &Identity,
    verb: Verb,
    completed: bool,
) -> Result<(), crate::attempt_store::JournalError> {
    let slot = target_slot(identity);
    let mut verbs = vec![verb];
    verbs.extend(verb.also_settles());
    for each in verbs {
        let kind = each.kind();
        if completed {
            journal.complete_slot(&identity.task, &identity.attempt, kind, &slot)?;
        } else {
            journal.record_unresolved_slot(&identity.task, &identity.attempt, kind, &slot)?;
        }
    }
    Ok(())
}

/// Record the departure of this verb's action on its own row.
///
/// **Wave30b (b).** Both phase-2 sites used to discard this error with
/// `let _ =`. A refused mark is not a detail: the row would then settle with a
/// promise and no mark, which the journal reads as `NotSent` — "it never left"
/// stated about an action that may well have left, which is the one reading
/// amendment 7's distinction exists to prevent. There is no honest settlement
/// available once the mark is refused, so the phase refuses instead and
/// changes nothing. `Err` carries the refusal the caller returns as-is.
///
/// The refusal names the rule, never the store's error: what went wrong with
/// the record is the store's business and not a caller's to read.
fn mark_departure(
    journal: &crate::attempt_store::Journal,
    identity: &Identity,
    verb: Verb,
) -> Result<(), Value> {
    journal
        .mark_dispatched_slot(
            &identity.task,
            &identity.attempt,
            verb.kind(),
            &target_slot(identity),
        )
        .map_err(|_| {
            json!({
                "phase": "refused",
                "verb": verb.name(),
                "reason": "departure_not_recorded",
                "attempt": attempt_json(identity),
            })
        })
}

/// The binding as the 64 lowercase hex characters the journal speaks.
fn hex32(bytes: &[u8; 32]) -> String {
    use std::fmt::Write;
    bytes.iter().fold(String::new(), |mut out, byte| {
        let _ = write!(out, "{byte:02x}");
        out
    })
}

// ===========================================================================
// Phase 2
// ===========================================================================

/// Phase 2: hand back the adapter's raw observation, or say there is none.
///
/// **Amendment 5**: the observation is the product adapter's word and this op
/// cannot verify it. **Amendment 8**: a phase 2 carrying no observation writes
/// the unresolved record for its row — no row stays Pending by design.
/// **Amendments 1 and 9**: the binding is restated here and a mismatch is
/// refused; the digest is recomputed from the same inputs, never taken from
/// the caller as a value to be trusted.
fn settle_phase(
    settle: &Value,
    identity: &Identity,
    verb: Verb,
    seen: &[crate::session_link::Observation],
    journal: &crate::attempt_store::Journal,
) -> Result<Value, &'static str> {
    let object = exact_object(settle, &["observed", "binding"])?;
    // store12 gives every verb a kind, so `unjournalled_settle` is gone with
    // its phase 1 counterpart: a settlement always has a row of its own to
    // settle.
    let kind = verb.kind();

    // The binding is checked **before** the row is touched, and it is checked
    // against **what phase 1 recorded on the row** — not merely against this
    // phase's own recomputation, which would prove nothing (amendment 1). A
    // caller holding a digest from another reservation settles nothing here.
    // The slot is part of the key, so it is part of the digest (amendment 9).
    let expected = binding_for(identity, verb, kind, Some(&target_slot(identity)));
    match text(object, "binding") {
        Ok(stated) if stated == hex32(&expected) => {
            use crate::attempt_store::Binding;
            match row_binding(journal, identity, verb, &expected) {
                Ok(Binding::Matches) => {}
                Ok(other) => {
                    return Ok(json!({
                        "phase": "refused",
                        "verb": verb.name(),
                        "reason": match other {
                            Binding::Differs => "binding_differs_on_the_row",
                            // `Unbound` never matches anything: a row taken
                            // before bindings existed cannot be settled by one.
                            _ => "row_carries_no_binding",
                        },
                        "attempt": attempt_json(identity),
                    }));
                }
                Err(_) => return Err(INVALID),
            }
        }
        Ok(_) => {
            return Ok(json!({
                "phase": "refused",
                "verb": verb.name(),
                "reason": "binding_mismatch",
                "attempt": attempt_json(identity),
            }));
        }
        Err(_) => {
            return Ok(json!({
                "phase": "refused",
                "verb": verb.name(),
                "reason": "binding_missing",
                "attempt": attempt_json(identity),
            }));
        }
    }

    match object.get("observed").map(Value::as_str) {
        // The service confirmed the session stopped. The only observation that
        // completes a stop row, and only the adapter can make it.
        Some(Some("stopped")) => {
            // **The kernel decides that a stop is confirmable, not this op.**
            // Phase 1 could not ask `Intent::ConfirmStop` — nothing had been
            // observed to stop yet — and this is where it can: the adapter's
            // own `stop_confirmed` observation is what the kernel was missing.
            // Without it in `link`, the row is not completed on the strength
            // of a bare string.
            if let Err(refusal) = confirmable(identity, seen, journal) {
                return Ok(json!({
                    "phase": "refused",
                    "verb": verb.name(),
                    "reason": refusal,
                    "attempt": attempt_json(identity),
                }));
            }
            // It was performed: mark the departure before completing, so a
            // reader of this row never sees a completed stop that reads
            // `NotSent`. **Wave30b (b): the mark is checked.** It used to be
            // `let _ =`, and a refused mark then completed the row anyway —
            // leaving exactly the reading the sentence above forbids.
            if let Err(refusal) = mark_departure(journal, identity, verb) {
                return Ok(refusal);
            }
            settle_rows(journal, identity, verb, true).map_err(|_| INVALID)?;
            Ok(json!({
                "phase": "settled",
                "verb": verb.name(),
                "gate": "completed",
                "observed": "stopped",
                "attempt": attempt_json(identity),
            }))
        }
        // Amendment 7's one known not-sent: the adapter's re-query differed, so
        // it performed nothing. The row is settled as not sent and the answer
        // names what it saw instead.
        Some(Some("identity_differs")) => {
            // **Wave26b F2: a KNOWN not-sent, recorded as one.** The adapter
            // re-queried, saw another identity and performed nothing. The
            // departure is therefore **not** marked, and because phase 1 wrote
            // the promise the journal now answers `NotSent` for this row — a
            // durable fact a fresh process can read, not a JSON string. Before
            // this the row took the same `record_unresolved` as the
            // no-observation case, and every later stop for the attempt was
            // answered `confirm_only` for good, including the correct one.
            settle_rows(journal, identity, verb, false).map_err(|_| INVALID)?;
            Ok(json!({
                "phase": "settled",
                "verb": verb.name(),
                "gate": "not_sent",
                "observed": "not_performed_identity_differs",
                "attempt": attempt_json(identity),
            }))
        }
        // No observation at all: adapter absent, or a timeout. The row becomes
        // unresolved rather than staying Pending (amendment 8), and a stop can
        // then only be confirmed.
        _ => {
            // No observation at all: adapter absent, or a timeout. **The
            // departure is marked here**, before the row is settled, because
            // "we do not know" must read as *possibly sent* and never as not
            // sent — the opposite of the case above, and the distinction F2
            // exists to make durable. **Wave30b (b): the mark is checked**, for
            // the same reason and with more force here — settling an
            // unmarked row makes "we do not know" read as "it never left".
            if let Err(refusal) = mark_departure(journal, identity, verb) {
                return Ok(refusal);
            }
            settle_rows(journal, identity, verb, false).map_err(|_| INVALID)?;
            Ok(json!({
                "phase": "not_observed",
                "verb": verb.name(),
                "gate": "unresolved",
                "not_observed": { "fact": "stop_outcome", "reason": "no_observation" },
                "next_verb": "confirm_stop",
                "attempt": attempt_json(identity),
            }))
        }
    }
}
