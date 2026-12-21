//! backup.rs — the verify-and-decide kernel behind G02 backup and G03 restore.
//!
//! This module performs **no I/O**. It never opens a store, never reads a
//! directory, never writes, copies, publishes, activates or removes anything,
//! and holds no path: every fact it reasons about is supplied by the adapter,
//! which is the only side that touches a filesystem (and only through the
//! existing `modules/recovery/backup.mjs`).
//!
//! It answers exactly two questions:
//!
//! 1. **Is this copy the one the manifest describes?** The expected schema
//!    version follows from the observed shape — a checkpoint means v2, its
//!    absence means v1 — and the manifest must then agree on the slot count,
//!    the byte count, the ordered per-slot digests and its own checksum.
//! 2. **What state is this operation in?** `verified`, `refused`,
//!    `cancelled` (stopped before anything was published) or
//!    `confirmation-needed` (something was published and the two sides do not
//!    agree). A decision is never "retry", never "overwrite" and never
//!    "activate": those are the caller's to choose, and nothing here implies
//!    one happened.
//!
//! Conservative throughout: a fact that is missing or malformed is a refusal,
//! never an assumption, and an operation whose outcome cannot be established
//! is `confirmation-needed` rather than a quiet success.

use serde_json::{json, Map, Value};

use crate::snapshot::sha256;

/// What the adapter observed in one directory of slots.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Observation {
    /// The checkpoint slot number, when the shape carries one.
    pub checkpoint: Option<u64>,
    /// The highest slot number present.
    pub slots: u64,
    /// Total bytes over the copied slot entries.
    pub bytes: u64,
    /// One digest per copied slot, in slot order.
    pub digests: Vec<String>,
}

/// A manifest as it was read, before it is believed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestFacts {
    pub schema_version: u64,
    pub slots: u64,
    pub bytes: u64,
    pub checkpoint: Option<u64>,
    pub digests: Vec<String>,
    pub digest: String,
}

/// Why something was refused or questioned. A stable category, never a path,
/// never a store body, never a caller string.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    ShapeUnreadable,
    SchemaVersionMismatch,
    SlotCountMismatch,
    ByteCountMismatch,
    DigestsMismatch,
    ManifestChecksumMismatch,
    CheckpointMismatch,
    DestinationNotEmpty,
    /// The destination could not be created or written. Not a source problem.
    DestinationUnusable,
    /// A recovery confirmation was asked for where nothing was published.
    NothingToConfirm,
    /// Published, then stopped, with no answer recorded.
    StoppedAfterPublish,
    SourceUnverifiable,
    TargetDiffersFromSource,
    TargetIncomplete,
    /// One of the four adverse facts was never stated, so no answer about this
    /// operation is supported by what is known.
    AdverseFactNotObserved,
}

impl Reason {
    pub fn code(self) -> &'static str {
        match self {
            Reason::ShapeUnreadable => "shape_unreadable",
            Reason::SchemaVersionMismatch => "schema_version_mismatch",
            Reason::SlotCountMismatch => "slot_count_mismatch",
            Reason::ByteCountMismatch => "byte_count_mismatch",
            Reason::DigestsMismatch => "digests_mismatch",
            Reason::ManifestChecksumMismatch => "manifest_checksum_mismatch",
            Reason::CheckpointMismatch => "checkpoint_mismatch",
            Reason::DestinationNotEmpty => "destination_not_empty",
            Reason::DestinationUnusable => "destination_unusable",
            Reason::NothingToConfirm => "nothing_to_confirm",
            Reason::StoppedAfterPublish => "stopped_after_publish",
            Reason::SourceUnverifiable => "source_unverifiable",
            Reason::TargetDiffersFromSource => "target_differs_from_source",
            Reason::TargetIncomplete => "target_incomplete",
            Reason::AdverseFactNotObserved => "adverse_fact_not_observed",
        }
    }
}

/// One **adverse** fact, with "nobody stated it" kept apart from "it did not
/// happen".
///
/// Sweep1 `backup.rs:434`, `:448-451`. These four were read with
/// `map.get(key).and_then(Value::as_bool).unwrap_or(false)`, so a missing key
/// *and* a value that is not a boolean — the string `"true"` above all — both
/// read as "this did not happen", and the refusals they exist to raise could
/// not fire. The sender's agreement to supply them was a convention; now it is
/// structure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fact {
    Yes,
    No,
    /// Nobody stated it. Not the same as `No`, and never read as it.
    NotObserved,
}

impl Fact {
    /// `None` when nobody stated it.
    pub fn stated(self) -> Option<bool> {
        match self {
            Fact::Yes => Some(true),
            Fact::No => Some(false),
            Fact::NotObserved => None,
        }
    }
}

/// The state of one backup or restore operation. Four answers, and no fifth:
/// an operation is verified, refused, stopped before it published anything, or
/// it published something whose outcome a person must confirm.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum State {
    /// The copy is exactly what the manifest describes.
    Verified { digest: String },
    /// Nothing was published and nothing may proceed.
    Refused { reason: Reason },
    /// Stopped before publication. Not a backup, and not a failure.
    Cancelled,
    /// Something was published and the answer was never recorded; the two
    /// sides do not agree, so a person decides. Never an automatic retry.
    ConfirmationNeeded { reason: Reason },
    /// Published, and verified after the fact by comparing the two sides.
    Completed { digest: String },
}

impl State {
    pub fn label(&self) -> &'static str {
        match self {
            State::Verified { .. } => "verified",
            State::Refused { .. } => "refused",
            State::Cancelled => "cancelled",
            State::ConfirmationNeeded { .. } => "confirmation-needed",
            State::Completed { .. } => "completed",
        }
    }

    /// Only a verified or completed operation is a result a caller may rely on.
    pub fn verified(&self) -> bool {
        matches!(self, State::Verified { .. } | State::Completed { .. })
    }
}

/// The manifest the observed shape must carry, derived the same way the
/// existing module derives it: v1 when there is no checkpoint, v2 when there
/// is, and the two compose their checksum over **different** inputs — v1 over
/// `[1, slots, digests]`, v2 over `[2, slots, bytes, checkpoint, digests]`.
/// Reproduced here, not re-invented: a verifier that cannot re-derive the
/// checksum cannot check it.
pub fn expected(observed: &Observation) -> ManifestFacts {
    let digests = Value::Array(
        observed
            .digests
            .iter()
            .map(|d| Value::String(d.clone()))
            .collect(),
    );
    match observed.checkpoint {
        None => {
            let body = json!([1, observed.slots, digests]);
            ManifestFacts {
                schema_version: 1,
                slots: observed.slots,
                bytes: observed.bytes,
                checkpoint: None,
                digests: observed.digests.clone(),
                digest: sha256(body.to_string().as_bytes()),
            }
        }
        Some(checkpoint) => {
            let body = json!([2, observed.slots, observed.bytes, checkpoint, digests]);
            ManifestFacts {
                schema_version: 2,
                slots: observed.slots,
                bytes: observed.bytes,
                checkpoint: Some(checkpoint),
                digests: observed.digests.clone(),
                digest: sha256(body.to_string().as_bytes()),
            }
        }
    }
}

/// Is this copy the one the manifest describes? Every disagreement is its own
/// reason, checked in a fixed order so one input always gets one answer.
pub fn verify(observed: &Observation, manifest: &ManifestFacts) -> State {
    let want = expected(observed);
    let reason = if manifest.schema_version != want.schema_version {
        Some(Reason::SchemaVersionMismatch)
    } else if manifest.checkpoint != want.checkpoint {
        Some(Reason::CheckpointMismatch)
    } else if manifest.slots != want.slots {
        Some(Reason::SlotCountMismatch)
    } else if manifest.bytes != want.bytes {
        Some(Reason::ByteCountMismatch)
    } else if manifest.digests != want.digests {
        Some(Reason::DigestsMismatch)
    } else if manifest.digest != want.digest {
        Some(Reason::ManifestChecksumMismatch)
    } else {
        None
    };
    match reason {
        Some(reason) => State::Refused { reason },
        None => State::Verified {
            digest: want.digest,
        },
    }
}

/// Everything the adapter established about one operation, as facts.
/// Which operation is being decided. The two differ in exactly one place: a
/// backup destination must be fresh, so anything already there is a refusal;
/// a restore target may legitimately be the store a previous interrupted run
/// published, so something there that cannot be matched is a question for a
/// person — never an overwrite.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Operation {
    Backup,
    Restore,
}

/// **Which request the caller is making.** A closed argument with no default:
/// the two are different questions about different situations, and guessing
/// between them is how a request that did nothing comes to answer `completed`.
///
/// * [`Intent::Fresh`] — "copy this now". The destination must be fresh:
///   anything already there is refused, whatever it holds, and nothing is
///   compared, read for comparison, or written.
/// * [`Intent::RecoveryConfirmation`] — "an earlier operation was interrupted
///   and never recorded its answer; tell me where things stand". This compares
///   the source with the target and nothing else. It never copies, overwrites,
///   resumes or activates, and its `completed` means **the target was verified
///   equal to the source now** — not that any particular run published it.
///
/// An absent or unknown intent is `invalid_argument` at the adapter, never a
/// silent default to confirmation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Intent {
    Fresh,
    RecoveryConfirmation,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Request {
    pub operation: Operation,
    pub intent: Intent,
    /// The caller stopped before anything could be published.
    pub stopped_before_publish: Fact,
    /// The caller stopped *after* the existing module published, and before
    /// any answer was recorded. Never a cancellation and never a finish.
    pub stopped_after_publish: Fact,
    /// The existing module failed for a reason that is neither an occupied
    /// destination nor a source problem — it could not create or write the
    /// destination. The source is untouched.
    pub destination_unusable: Fact,
    /// The destination held data that this operation did not put there.
    pub destination_occupied: Fact,
    /// The source, as observed. Absent when the source could not be read or
    /// could not be verified — which is a refusal, never an empty source.
    pub source: Option<Observation>,
    /// The published target, as observed. Absent when nothing is there.
    pub target: Option<Observation>,
}

/// What state is this operation in?
///
/// Order matters and is deliberate. A stop is only a cancellation while
/// nothing has been published; once something is on the disk the answer is
/// decided by **verifying the target against the source**, never by copying
/// over it, and never by assuming the interrupted run finished.
pub fn decide(request: &Request) -> State {
    // Every answer this kernel gives says something about all four adverse
    // facts: a go answer asserts that none of them happened, and a refusal
    // names one of them. An unobserved one therefore leaves *any* answer
    // unsupported, so it is refused by name rather than assumed benign.
    let (stopped_before, stopped_after, unusable, occupied) = match (
        request.stopped_before_publish.stated(),
        request.stopped_after_publish.stated(),
        request.destination_unusable.stated(),
        request.destination_occupied.stated(),
    ) {
        (Some(before), Some(after), Some(unusable), Some(occupied)) => {
            (before, after, unusable, occupied)
        }
        _ => {
            return State::Refused {
                reason: Reason::AdverseFactNotObserved,
            }
        }
    };
    let source = match &request.source {
        Some(source) => source,
        None => {
            return State::Refused {
                reason: Reason::SourceUnverifiable,
            }
        }
    };
    // A fresh request answers one question only: is the destination fresh?
    // Anything there at all is a refusal — whatever it holds, however equal to
    // the source it may be — and nothing is compared to find that out. A
    // request that copied nothing must never come back `completed`.
    if request.intent == Intent::Fresh {
        if occupied || request.target.is_some() {
            return State::Refused {
                reason: Reason::DestinationNotEmpty,
            };
        }
        if stopped_before {
            return State::Cancelled;
        }
        if unusable {
            return State::Refused {
                reason: Reason::DestinationUnusable,
            };
        }
        // Nothing published, nothing in the way: this request's own copy is
        // verified against the manifest by `verify`.
        return State::Verified {
            digest: expected(source).digest,
        };
    }

    // From here on this is a recovery confirmation: it compares, and nothing
    // more. Something is at the destination that cannot be read as a store at
    // all, or that holds no slots while the source holds some — either way the
    // two cannot be matched, and that is a question for a person.
    let unmatched = match &request.target {
        None => occupied || unusable,
        Some(target) => target.slots == 0 && source.slots > 0,
    };
    if unmatched {
        return State::ConfirmationNeeded {
            reason: Reason::TargetIncomplete,
        };
    }
    if request.target.is_none() {
        // Nothing is there at all: there is no interrupted operation to
        // confirm, and this kernel will not invent one.
        return State::Refused {
            reason: Reason::NothingToConfirm,
        };
    }
    // Published, with no recorded answer. Compare the two sides.
    let target = match &request.target {
        Some(target) => target,
        None => {
            return State::ConfirmationNeeded {
                reason: Reason::TargetIncomplete,
            }
        }
    };
    if target.slots != source.slots
        || target.checkpoint != source.checkpoint
        || target.digests.len() != source.digests.len()
    {
        return State::ConfirmationNeeded {
            reason: Reason::TargetIncomplete,
        };
    }
    if target.digests != source.digests || target.bytes != source.bytes {
        return State::ConfirmationNeeded {
            reason: Reason::TargetDiffersFromSource,
        };
    }
    if stopped_after {
        // The two sides agree, but the caller stopped after something was
        // published and before any answer was recorded. That is not a
        // cancellation — something is on the disk — and it is not a finish
        // either: the comparison is reported, and a person decides.
        return State::ConfirmationNeeded {
            reason: Reason::StoppedAfterPublish,
        };
    }
    State::Completed {
        digest: expected(target).digest,
    }
}

// ----------------------------------------------------------------- the wire

fn natural(value: Option<&Value>) -> Option<u64> {
    value?.as_u64()
}

fn digests(value: Option<&Value>) -> Option<Vec<String>> {
    let list = value?.as_array()?;
    let mut out = Vec::with_capacity(list.len());
    for item in list {
        let text = item.as_str()?;
        if text.len() != 64
            || !text
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return None;
        }
        out.push(text.to_string());
    }
    Some(out)
}

fn observation(value: Option<&Value>) -> Option<Observation> {
    let map = value?.as_object()?;
    let checkpoint = match map.get("checkpoint") {
        None | Some(Value::Null) => None,
        Some(other) => Some(other.as_u64()?),
    };
    Some(Observation {
        checkpoint,
        slots: natural(map.get("slots"))?,
        bytes: natural(map.get("bytes"))?,
        digests: digests(map.get("digests"))?,
    })
}

fn manifest(value: Option<&Value>) -> Option<ManifestFacts> {
    let map = value?.as_object()?;
    let checkpoint = match map.get("checkpoint") {
        None | Some(Value::Null) => None,
        Some(other) => Some(other.as_u64()?),
    };
    Some(ManifestFacts {
        schema_version: natural(map.get("schemaVersion"))?,
        slots: natural(map.get("slots"))?,
        bytes: natural(map.get("bytes"))?,
        checkpoint,
        digests: digests(map.get("digests"))?,
        digest: map.get("digest")?.as_str()?.to_string(),
    })
}

fn rendered(state: &State) -> Value {
    let mut out = Map::new();
    out.insert("state".into(), Value::String(state.label().into()));
    out.insert("verified".into(), Value::Bool(state.verified()));
    match state {
        State::Verified { digest } | State::Completed { digest } => {
            out.insert("digest".into(), Value::String(digest.clone()));
        }
        State::Refused { reason } | State::ConfirmationNeeded { reason } => {
            out.insert("reason".into(), Value::String(reason.code().into()));
        }
        State::Cancelled => {}
    }
    Value::Object(out)
}

/// `backup-state`: verify a copy against its manifest, decide an operation's
/// state, or both. Facts in, one state out. No path is accepted and none is
/// returned — a payload carrying one is simply not read.
pub fn dispatch(payload: &Value) -> Result<Value, &'static str> {
    let map = payload.as_object().ok_or("backup/malformed-request")?;
    let source = observation(map.get("source"));
    if let Some(found) = map.get("manifest") {
        let observed = source.clone().ok_or("backup/source-malformed")?;
        let facts = manifest(Some(found)).ok_or("backup/manifest-malformed")?;
        let state = verify(&observed, &facts);
        if !state.verified() {
            return Ok(rendered(&state));
        }
    }
    // Three outcomes per adverse fact, and no fourth: stated as a boolean,
    // not stated at all, or present as something that is not a boolean — which
    // is a malformed request and is refused rather than coerced. The string
    // `"true"` is the case that matters: truthy to a reader, `None` to
    // `as_bool`, and it used to mean "this did not happen".
    let flag = |key: &str| -> Result<Fact, &'static str> {
        match map.get(key) {
            None => Ok(Fact::NotObserved),
            Some(Value::Bool(true)) => Ok(Fact::Yes),
            Some(Value::Bool(false)) => Ok(Fact::No),
            Some(_) => Err("backup/adverse-fact-malformed"),
        }
    };
    let request = Request {
        operation: if map.get("operation").and_then(Value::as_str) == Some("restore") {
            Operation::Restore
        } else {
            Operation::Backup
        },
        // The intent is closed and required: an unknown or missing one is a
        // malformed request, never a quiet default to confirmation.
        intent: match map.get("intent").and_then(Value::as_str) {
            Some("fresh") => Intent::Fresh,
            Some("recovery-confirmation") => Intent::RecoveryConfirmation,
            _ => return Err("backup/intent-malformed"),
        },
        stopped_before_publish: flag("stoppedBeforePublish")?,
        stopped_after_publish: flag("stoppedAfterPublish")?,
        destination_unusable: flag("destinationUnusable")?,
        destination_occupied: flag("destinationOccupied")?,
        source,
        target: observation(map.get("target")),
    };
    Ok(rendered(&decide(&request)))
}
