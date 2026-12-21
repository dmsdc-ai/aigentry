//! G07, first half — a downgrade that keeps the records written after the
//! point it returns to.
//!
//! The spec (`G.md` §G07) withholds the executable verdict: the capability data
//! of older readers and the reverse-conversion rule **are not in the inputs**.
//! It names the minimum that can be decided without them, and that minimum is
//! this cut: check the target's stated capability, verify the preserved copy,
//! and block a reverse conversion that cannot be shown to be lossless. No
//! conversion is performed and the active store is never switched — the spec
//! says the switch device is undecided and must not run without an atomic
//! switch and a resume contract, so there is nothing here to run it with.
//!
//! Pure: no filesystem, no path, no clock, no store. Every fact arrives from
//! the adapter, and every fact arrives as one of three things — observed and
//! present, observed and absent, or **not observed at all**. A fact nobody
//! looked up is never read as a fact that came back empty: that conflation is
//! how "the tail is the whole of the later records" becomes plausible.

use serde_json::{json, Map, Value};

/// A fact, with "nobody looked" kept apart from "looked, and there is none".
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Observed<T> {
    Present(T),
    Absent,
    NotObserved,
}

impl<T> Observed<T> {
    pub fn present(&self) -> Option<&T> {
        match self {
            Observed::Present(value) => Some(value),
            _ => None,
        }
    }

    pub fn looked(&self) -> bool {
        !matches!(self, Observed::NotObserved)
    }
}

/// What the target reader has *stated* it can do. Never inferred from a version
/// number: the spec is explicit that this data does not exist in the inputs, so
/// it is supplied as a list or it is not supplied at all.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Capabilities {
    /// The layout numbers it says it reads. An empty list means it stated none.
    pub layouts: Vec<u64>,
    pub reads_checkpoints: bool,
    pub reads_delta: bool,
    pub reads_unknown_fields: bool,
    /// Whether a reverse conversion from the current format has been *proven*
    /// lossless. Unproven is the default and the only safe one — a checkpoint
    /// does not hold every past body byte, so compacted data cannot be claimed
    /// to regenerate the dense old slots it replaced.
    pub reverse_conversion_proven: bool,
}

/// A preserved copy of the whole current state, as the backup kernel reports
/// it (`backup.rs`: only `Verified` or `Completed` counts, and the digest is
/// what makes it checkable).
/// The closed set of verdicts the backup kernel produces (`backup.rs`'s
/// `State::label`), and nothing else.
///
/// Wave16 Fix 1. This was a `String` compared to two literals, so a payload
/// could simply *say* `"verified"` — a verdict the caller typed and one the
/// backup kernel produced were the same thing to this module. A value outside
/// this set is now a malformed request, not a quiet "unverified": a typo, a
/// forgery and an honest failure must not arrive at the same answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Verified,
    Completed,
    Refused,
    Cancelled,
    ConfirmationNeeded,
}

impl Verdict {
    pub fn parse(raw: &str) -> Option<Verdict> {
        match raw {
            "verified" => Some(Verdict::Verified),
            "completed" => Some(Verdict::Completed),
            "refused" => Some(Verdict::Refused),
            "cancelled" => Some(Verdict::Cancelled),
            "confirmation-needed" => Some(Verdict::ConfirmationNeeded),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Preserved {
    /// The backup kernel's own verdict, from its closed set.
    pub verdict: Verdict,
    /// The digest the backup kernel reported for **the copy**, and nothing
    /// else. Wave20 g7d: the other half of the comparison used to sit in this
    /// same object (`expected_digest`), so one caller-written value could be
    /// set equal to another and the two-half rule became one half again. The
    /// other half is now [`Facts::store_digest`], a separately sourced
    /// observation, and a payload that still states `expectedDigest` here is
    /// malformed rather than believed (see `read_preserved`).
    pub digest: String,
    pub slots: u64,
}

impl Preserved {
    /// Whether the kernel that made the copy accepted it. This is one half of
    /// the rule; the other is the digest comparison in [`decide`], which this
    /// type cannot perform because it holds only its own side of it.
    pub fn accepted(&self) -> bool {
        !self.digest.is_empty() && matches!(self.verdict, Verdict::Verified | Verdict::Completed)
    }
}

/// The current store's format, as the existing module reports it through
/// `snapshot()`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Format {
    pub layout: Observed<u64>,
    /// The slot the checkpoint covers *through*, or `Absent` when the store has
    /// no checkpoint. `NotObserved` is the dangerous one and is never guessed.
    pub checkpoint_through: Observed<u64>,
    /// The highest slot the store holds.
    pub slots: Observed<u64>,
    pub delta_present: Observed<bool>,
    pub unknown_fields_present: Observed<bool>,
}

/// Everything the kernel is allowed to know.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Facts {
    pub format: Format,
    pub target: Observed<Capabilities>,
    /// The slot the user wants to go back to.
    pub reference_point: Observed<u64>,
    pub preserved: Observed<Preserved>,
    /// The digest the **current store** implies, derived from the store and not
    /// from the copy. Wave20 g7d: this is the second half of the preserved-copy
    /// rule, and it is a fact of its own so that the two halves have different
    /// names and different producers. Within a one-shot request every byte
    /// still arrives from one caller — what the kernel can enforce is that the
    /// self-asserted form is refused and that a missing half is undetermined,
    /// never a match.
    pub store_digest: Observed<String>,
    pub writers_stopped: Observed<bool>,
    /// Whether the user has explicitly chosen to return to a past point with
    /// the later records kept apart. Silence is not that choice.
    pub explicit_choice: Observed<bool>,
    /// Whether a cancel was recorded before the switch.
    pub cancelled: Observed<bool>,
}

/// Why a downgrade cannot be shown to be lossless.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Impossible {
    /// The target stated it does not read this layout.
    LayoutNotRead,
    /// There is a checkpoint, the target does not read checkpoints, and no
    /// reverse conversion has been proven. Renaming or deleting the checkpoint
    /// to look compatible is not an option this kernel can emit.
    CheckpointNotReadable,
    DeltaNotReadable,
    UnknownFieldsNotReadable,
    /// A preserved copy exists but is not verified, or no longer matches.
    /// Nothing may proceed over an unverified copy of the state it would risk.
    PreservedCopyNotVerified,
    /// The reference point names a record the store does not hold.
    ReferencePointBeyondStore,
}

impl Impossible {
    pub fn code(self) -> &'static str {
        match self {
            Impossible::LayoutNotRead => "layout-not-read",
            Impossible::CheckpointNotReadable => "checkpoint-not-readable",
            Impossible::DeltaNotReadable => "delta-not-readable",
            Impossible::UnknownFieldsNotReadable => "unknown-fields-not-readable",
            Impossible::PreservedCopyNotVerified => "preserved-copy-not-verified",
            Impossible::ReferencePointBeyondStore => "reference-point-beyond-store",
        }
    }
}

/// The steps of a plan, in the order the spec's transition gives them
/// (`G.md:153`). There is deliberately **no** variant for deleting,
/// renumbering or merging anything, and none for switching the active store:
/// a plan that cannot say "delete" cannot be read as permission to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    StopWriters,
    PreserveWholeCurrentState,
    VerifyTargetCapability,
    BuildSeparateCandidate,
    ConfirmOldReaderFitness,
    /// Named so the plan is explicit that it ends here, and why. The switch
    /// device is undecided in the spec and is not built in this cut.
    AwaitApprovedSwitchDeviceNotBuilt,
}

impl Step {
    pub fn code(self) -> &'static str {
        match self {
            Step::StopWriters => "stop-writers",
            Step::PreserveWholeCurrentState => "preserve-whole-current-state",
            Step::VerifyTargetCapability => "verify-target-capability",
            Step::BuildSeparateCandidate => "build-separate-candidate",
            Step::ConfirmOldReaderFitness => "confirm-old-reader-fitness",
            Step::AwaitApprovedSwitchDeviceNotBuilt => "await-approved-switch-device-not-built",
        }
    }
}

/// How many records sit after the reference point, and **where** they sit.
///
/// G07-B is this type's reason for existing. The records written after the
/// reference point are everything written since, whether they are still in the
/// physical tail or were folded into a checkpoint when the store compacted. The
/// tail alone is never the whole of them, so the two are counted separately and
/// reported separately, and `total` is their sum rather than either one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AfterReference {
    pub total: u64,
    pub in_checkpoint: u64,
    pub in_tail: u64,
}

/// What the kernel answers. Nothing here is an action; it is what the caller is
/// permitted to do next, decided before anything is written.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    Plan {
        steps: Vec<Step>,
        after_reference: AfterReference,
        /// The reference the preserved copy is held under, and the separate
        /// candidate store the plan would build. Both are names the caller
        /// supplies meaning to; neither is the current store.
        candidate: &'static str,
        preserved_reference: &'static str,
    },
    BlockedLosslessImpossible {
        reason: Impossible,
    },
    /// Blocked because a fact nobody has is needed. The missing fact is named
    /// so the block is actionable rather than a shrug.
    BlockedUndetermined {
        missing: &'static str,
    },
    BlockedNeedsExplicitChoice,
    /// A cancel was recorded before the switch. The active reference and the
    /// preserved copy stay exactly as they are, and nothing switches by itself.
    ///
    /// This is a fifth answer beyond the four the task names. G07-R requires an
    /// answer for a cancel, and the alternatives were worse: folding it into
    /// `BlockedUndetermined` would name a missing fact that is not missing, and
    /// answering nothing at all would make "it was cancelled" and "it was never
    /// asked" the same state — which is the conflation this whole module exists
    /// to avoid.
    Cancelled,
}

const CANDIDATE: &str = "candidate-store";
const PRESERVED: &str = "preserved-current-state";

fn blocked(reason: Impossible) -> Decision {
    Decision::BlockedLosslessImpossible { reason }
}

fn undetermined(missing: &'static str) -> Decision {
    Decision::BlockedUndetermined { missing }
}

/// Count the records after `reference`, separating the ones the checkpoint
/// swallowed from the ones still in the tail.
///
/// `checkpoint_through` is `None` for a store with no checkpoint, in which case
/// every later record is in the tail — and that is a *read* fact, not an
/// assumption, because the caller observed its absence.
fn after_reference(reference: u64, slots: u64, checkpoint_through: Option<u64>) -> AfterReference {
    let covered = checkpoint_through.unwrap_or(0).min(slots);
    let in_checkpoint = covered.saturating_sub(reference);
    let in_tail = slots.saturating_sub(covered.max(reference));
    AfterReference {
        total: in_checkpoint + in_tail,
        in_checkpoint,
        in_tail,
    }
}

/// Decide, from facts alone, what may happen next.
///
/// The order matters and is not arbitrary:
///
/// 1. A **cancel** ends it. Asked first so that nothing else — not even a
///    block — is reported for a downgrade the user already called off.
/// 2. Facts nobody looked up are **undetermined**, named one at a time. Taken
///    before any judgement, because a judgement over a fact nobody has is a
///    guess wearing a verdict's clothes.
/// 3. The **preserved copy** is next: it is what every later step risks. An
///    unverified copy blocks before any capability is even considered.
/// 4. **Capability** then decides losslessness, and a checkpoint the target
///    cannot read with no proven reverse conversion is where this usually ends.
/// 5. The user's **explicit choice** is required last and only when there is
///    something to choose about — records after the reference point.
pub fn decide(facts: &Facts) -> Decision {
    // Wave20 g7d. A boolean fact has two answers and a third state; a stated
    // null is none of the three, so it is undetermined and never a `false`.
    // `looked()` used to pass it here and the plan proceeded as "not
    // cancelled" for a payload that said nothing of the kind.
    let Observed::Present(cancelled) = facts.cancelled else {
        return undetermined("whether the downgrade was cancelled");
    };
    if cancelled {
        return Decision::Cancelled;
    }

    let Some(&layout) = facts.format.layout.present() else {
        return undetermined("the current store's layout");
    };
    let Some(&slots) = facts.format.slots.present() else {
        return undetermined("how many slots the current store holds");
    };
    // G07-B. "No checkpoint" is a fact; "nobody checked" is not, and treating
    // the second as the first is exactly how the physical tail gets reported as
    // the whole of the later records.
    let checkpoint_through = match facts.format.checkpoint_through {
        Observed::Present(through) => Some(through),
        Observed::Absent => None,
        Observed::NotObserved => {
            return undetermined("whether a checkpoint exists and what it covers")
        }
    };
    let Some(&delta) = facts.format.delta_present.present() else {
        return undetermined("whether delta records are present");
    };
    let Some(&unknown) = facts.format.unknown_fields_present.present() else {
        return undetermined("whether unknown fields are present");
    };
    let Some(&reference) = facts.reference_point.present() else {
        return undetermined("the reference point to return to");
    };
    // Wave16 Fix 2. A reference point past the last slot used to make the count
    // after it zero (both subtractions saturate), which looked exactly like
    // "already there": nothing to choose about, so the explicit-choice gate was
    // skipped and a plan came back for a record the store does not hold. There
    // is no state to return to, so there is no plan; say which fact is wrong
    // rather than planning for a point that does not exist.
    if reference > slots {
        return blocked(Impossible::ReferencePointBeyondStore);
    }
    // Same rule for the other two booleans (Wave20 g7d).
    if facts.writers_stopped.present().is_none() {
        return undetermined("whether writers are stopped");
    }
    if facts.explicit_choice.present().is_none() {
        return undetermined("whether the user explicitly chose to go back");
    }

    // The preserved copy, before anything that would rely on it.
    let preserved = match &facts.preserved {
        Observed::Present(copy) => copy,
        Observed::Absent => return blocked(Impossible::PreservedCopyNotVerified),
        Observed::NotObserved => {
            return undetermined("whether a verified preserved copy of the current state exists")
        }
    };
    if !preserved.accepted() {
        return blocked(Impossible::PreservedCopyNotVerified);
    }
    // The second half, from the other side: the digest the current store
    // implies. Nobody looked is undetermined; a disagreement blocks.
    match &facts.store_digest {
        Observed::Present(implied) if *implied == preserved.digest => {}
        Observed::Present(_) | Observed::Absent => {
            return blocked(Impossible::PreservedCopyNotVerified)
        }
        Observed::NotObserved => return undetermined("the digest the current store implies"),
    }
    // A copy that does not cover the whole current state is not a copy of it.
    if preserved.slots < slots {
        return blocked(Impossible::PreservedCopyNotVerified);
    }

    // The target's stated capability. Not supplied is undetermined, never
    // "probably fine": the spec says this data does not exist in the inputs.
    let Some(target) = facts.target.present() else {
        return undetermined("the target reader's stated capabilities");
    };
    if !target.layouts.contains(&layout) {
        return blocked(Impossible::LayoutNotRead);
    }
    // G07-X. A checkpoint the target cannot read, with no proven reverse
    // conversion, is where a lossless downgrade stops. The checkpoint does not
    // hold every past body byte, so it cannot be regenerated into the dense old
    // slots it replaced, and renaming or deleting it to look compatible is not
    // a plan this kernel is able to express.
    if checkpoint_through.is_some()
        && !target.reads_checkpoints
        && !target.reverse_conversion_proven
    {
        return blocked(Impossible::CheckpointNotReadable);
    }
    if delta && !target.reads_delta && !target.reverse_conversion_proven {
        return blocked(Impossible::DeltaNotReadable);
    }
    if unknown && !target.reads_unknown_fields && !target.reverse_conversion_proven {
        return blocked(Impossible::UnknownFieldsNotReadable);
    }

    let after = after_reference(reference, slots, checkpoint_through);

    // Going back past records that exist is the user's call, and only theirs.
    // A past backup is never activated without that explicit choice.
    if after.total > 0 && facts.explicit_choice != Observed::Present(true) {
        return Decision::BlockedNeedsExplicitChoice;
    }

    let mut steps = Vec::new();
    if facts.writers_stopped != Observed::Present(true) {
        steps.push(Step::StopWriters);
    }
    steps.extend([
        Step::PreserveWholeCurrentState,
        Step::VerifyTargetCapability,
        Step::BuildSeparateCandidate,
        Step::ConfirmOldReaderFitness,
        Step::AwaitApprovedSwitchDeviceNotBuilt,
    ]);
    Decision::Plan {
        steps,
        after_reference: after,
        candidate: CANDIDATE,
        preserved_reference: PRESERVED,
    }
}

// ---------------------------------------------------------------------------
// Wire
// ---------------------------------------------------------------------------
//
// Every three-state fact crosses as `{"observed": false}` for "nobody looked",
// `{"observed": true, "value": null}` for "looked, nothing there", and
// `{"observed": true, "value": …}` otherwise. One shape, so the distinction
// cannot be lost in transit — a missing key is never read as either answer.

fn read_observed<'a>(map: &'a Map<String, Value>, key: &str) -> Result<Observed<&'a Value>, ()> {
    let Some(field) = map.get(key) else {
        return Err(());
    };
    let Some(field) = field.as_object() else {
        return Err(());
    };
    match field.get("observed") {
        Some(Value::Bool(false)) => Ok(Observed::NotObserved),
        // J5QA F4 / G7c. A missing `value` key is **not** a stated null. It
        // used to share this arm with an explicit null and so became a stated
        // absence — "the caller looked, and there is nothing" — which the
        // kernel then answered definitely from. An observation that says it
        // observed something and carries nothing is malformed, exactly as it
        // is in `sync_state`'s reader; only an explicit null is an absence.
        Some(Value::Bool(true)) => match field.get("value") {
            Some(Value::Null) => Ok(Observed::Absent),
            Some(value) => Ok(Observed::Present(value)),
            None => Err(()),
        },
        _ => Err(()),
    }
}

fn read_u64(map: &Map<String, Value>, key: &str) -> Result<Observed<u64>, ()> {
    Ok(match read_observed(map, key)? {
        Observed::Present(value) => Observed::Present(value.as_u64().ok_or(())?),
        Observed::Absent => Observed::Absent,
        Observed::NotObserved => Observed::NotObserved,
    })
}

fn read_bool(map: &Map<String, Value>, key: &str) -> Result<Observed<bool>, ()> {
    Ok(match read_observed(map, key)? {
        Observed::Present(value) => Observed::Present(value.as_bool().ok_or(())?),
        Observed::Absent => Observed::Absent,
        Observed::NotObserved => Observed::NotObserved,
    })
}

fn read_capabilities(map: &Map<String, Value>) -> Result<Observed<Capabilities>, ()> {
    let value = match read_observed(map, "target")? {
        Observed::Present(value) => value,
        Observed::Absent => return Ok(Observed::Absent),
        Observed::NotObserved => return Ok(Observed::NotObserved),
    };
    let object = value.as_object().ok_or(())?;
    let layouts = object
        .get("layouts")
        .and_then(Value::as_array)
        .ok_or(())?
        .iter()
        .map(|entry| entry.as_u64().ok_or(()))
        .collect::<Result<Vec<u64>, ()>>()?;
    let flag = |key: &str| object.get(key).and_then(Value::as_bool).ok_or(());
    Ok(Observed::Present(Capabilities {
        layouts,
        reads_checkpoints: flag("readsCheckpoints")?,
        reads_delta: flag("readsDelta")?,
        reads_unknown_fields: flag("readsUnknownFields")?,
        reverse_conversion_proven: flag("reverseConversionProven")?,
    }))
}

fn read_preserved(map: &Map<String, Value>) -> Result<Observed<Preserved>, ()> {
    let value = match read_observed(map, "preserved")? {
        Observed::Present(value) => value,
        Observed::Absent => return Ok(Observed::Absent),
        Observed::NotObserved => return Ok(Observed::NotObserved),
    };
    let object = value.as_object().ok_or(())?;
    // Wave20 g7d. Exactly these three keys. A payload that still carries
    // `expectedDigest` is stating the other half of its own comparison, which
    // is the shape this fix exists to refuse: it is malformed, not a fact, and
    // it must not reach the comparison in any form.
    let allowed = ["verdict", "digest", "slots"];
    if object.len() != allowed.len() || !allowed.iter().all(|key| object.contains_key(*key)) {
        return Err(());
    }
    Ok(Observed::Present(Preserved {
        verdict: Verdict::parse(object.get("verdict").and_then(Value::as_str).ok_or(())?)
            .ok_or(())?,
        digest: object
            .get("digest")
            .and_then(Value::as_str)
            .ok_or(())?
            .to_string(),
        slots: object.get("slots").and_then(Value::as_u64).ok_or(())?,
    }))
}

fn read_text(map: &Map<String, Value>, key: &str) -> Result<Observed<String>, ()> {
    Ok(match read_observed(map, key)? {
        Observed::Present(value) => Observed::Present(value.as_str().ok_or(())?.to_string()),
        Observed::Absent => Observed::Absent,
        Observed::NotObserved => Observed::NotObserved,
    })
}

fn read_facts(payload: &Value) -> Result<Facts, &'static str> {
    let map = payload
        .as_object()
        .ok_or("downgrade/not-an-object")?
        .get("facts")
        .and_then(Value::as_object)
        .ok_or("downgrade/malformed-request")?;
    let format = map
        .get("format")
        .and_then(Value::as_object)
        .ok_or("downgrade/facts-malformed")?;
    let bad = |_| "downgrade/facts-malformed";
    Ok(Facts {
        format: Format {
            layout: read_u64(format, "layout").map_err(bad)?,
            checkpoint_through: read_u64(format, "checkpointThrough").map_err(bad)?,
            slots: read_u64(format, "slots").map_err(bad)?,
            delta_present: read_bool(format, "deltaPresent").map_err(bad)?,
            unknown_fields_present: read_bool(format, "unknownFieldsPresent").map_err(bad)?,
        },
        target: read_capabilities(map).map_err(bad)?,
        reference_point: read_u64(map, "referencePoint").map_err(bad)?,
        preserved: read_preserved(map).map_err(bad)?,
        store_digest: read_text(map, "storeDigest").map_err(bad)?,
        writers_stopped: read_bool(map, "writersStopped").map_err(bad)?,
        explicit_choice: read_bool(map, "explicitChoice").map_err(bad)?,
        cancelled: read_bool(map, "cancelled").map_err(bad)?,
    })
}

/// Render a decision. No path, no body, no identifier, no caller string ever
/// reaches this — a refusal names a category and, where there is one, the fact
/// that is missing.
fn render(decision: &Decision) -> Value {
    match decision {
        Decision::Plan {
            steps,
            after_reference,
            candidate,
            preserved_reference,
        } => json!({
            "decision": "plan",
            "steps": steps.iter().map(|s| s.code()).collect::<Vec<_>>(),
            "afterReference": {
                "total": after_reference.total,
                "inCheckpoint": after_reference.in_checkpoint,
                "inTail": after_reference.in_tail,
            },
            "candidate": candidate,
            "preservedReference": preserved_reference,
            "switchesActiveStore": false,
        }),
        Decision::BlockedLosslessImpossible { reason } => json!({
            "decision": "blocked-lossless-impossible",
            "reason": reason.code(),
            "currentStoreStaysActive": true,
        }),
        Decision::BlockedUndetermined { missing } => json!({
            "decision": "blocked-undetermined",
            "missing": missing,
            "currentStoreStaysActive": true,
        }),
        Decision::BlockedNeedsExplicitChoice => json!({
            "decision": "blocked-needs-explicit-choice",
            "currentStoreStaysActive": true,
        }),
        Decision::Cancelled => json!({
            "decision": "cancelled",
            "currentStoreStaysActive": true,
            "preservedCopyUnchanged": true,
        }),
    }
}

/// The `downgrade-decide` route.
pub fn dispatch(payload: &Value) -> Result<Value, &'static str> {
    let facts = read_facts(payload)?;
    Ok(render(&decide(&facts)))
}
