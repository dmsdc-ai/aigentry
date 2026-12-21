//! G06 — resume after an interruption, as a pure kernel.
//!
//! Scope (task 1384, G06; `../in/G.md:123-142`): given facts an adapter has
//! read — re-acquired ownership (G05), the versioned progress record, the
//! source binding and publication identity as they are *now*, whether the real
//! target is published (G09), and whether the user cancelled — this module
//! answers one of the six states the spec names, and the step a resume may
//! continue from. It performs no I/O, holds nothing between calls, switches
//! nothing and publishes nothing: `G.md:153`'s "no switch without an atomic
//! contract" stands, and this answer is never permission to copy.
//!
//! What the spec fixes and this module implements (`G.md:127-135`):
//!
//! * The record's fields: job kind, source binding, target format, temporary
//!   target identity, publication target identity, last durable step.
//! * The answers: not-started, preparing, publication-confirmation-needed,
//!   complete, cancelled, blocked — plus the resumable step.
//! * The real publication may be **ahead of** the record, so the record alone
//!   never authorises repeating the copy (`:129`).
//! * A missing or unsupported record, a drifted source and a substituted
//!   target all block; an unknown interruption point is never called success
//!   or failure; an old job with no record is never marked auto-resumable
//!   (`:135`).
//!
//! What the spec leaves open, and this module therefore does not decide: where
//! the record is stored and which format number it carries are integration
//! decisions and a write is blocked until they are made (`:127`, `:213`).
//! [`RECORD_FORMAT`] is the one this kernel accepts, declared here so that an
//! unsupported record is refused rather than converted; it is not a claim about
//! the number the integration will choose.
//!
//! Three-valued throughout: a fact nobody read is never a fact that came back
//! empty, and never a guess in either direction.

#![forbid(unsafe_code)]

/// The progress-record format this kernel reads. A record stating any other
/// format is blocked, never converted and never overwritten (`G.md:135`).
pub const RECORD_FORMAT: u32 = 1;

/// Present, absent, or nobody looked. The three are never collapsed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Observed<T> {
    Present(T),
    Absent,
    NotObserved,
}

/// The durable steps of the published transition (`G.md:131`: prepare → input
/// validation → temporary-result validation → publish → durable confirmation →
/// complete). Ordered, because a resume continues at the next one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Step {
    NotStarted,
    InputsValidated,
    TemporaryVerified,
    Published,
    PublicationConfirmed,
}

impl Step {
    /// The step a resume would continue at, or `None` when there is no next.
    pub fn next(self) -> Option<Step> {
        match self {
            Step::NotStarted => Some(Step::InputsValidated),
            Step::InputsValidated => Some(Step::TemporaryVerified),
            Step::TemporaryVerified => Some(Step::Published),
            Step::Published => Some(Step::PublicationConfirmed),
            Step::PublicationConfirmed => None,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Step::NotStarted => "not-started",
            Step::InputsValidated => "inputs-validated",
            Step::TemporaryVerified => "temporary-verified",
            Step::Published => "published",
            Step::PublicationConfirmed => "publication-confirmed",
        }
    }
}

/// The versioned progress record, with exactly the fields `G.md:127` proposes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProgressRecord {
    pub format: u32,
    pub job: String,
    pub source_binding: String,
    pub target_format: String,
    pub temporary_identity: String,
    pub publication_identity: String,
    pub last_durable_step: Step,
}

/// What the adapter read. Every field is three-valued for the same reason.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Facts {
    /// G05 ownership, re-acquired before anything is reused (`G.md:129`).
    pub ownership: Observed<bool>,
    /// The record itself: `Absent` is an old job that never had one.
    pub record: Observed<ProgressRecord>,
    /// The source binding as it is now, for comparison with the record's.
    pub source_binding_now: Observed<String>,
    /// The publication target identity as it is now.
    pub publication_identity_now: Observed<String>,
    /// Whether the real target is published, read through G09 — not inferred
    /// from the record, which may lag behind it.
    pub published_target: Observed<bool>,
    /// Whether the user cancelled this resume.
    pub cancelled: Observed<bool>,
}

/// Why a resume may not continue. Each one is actionable and none is a shrug.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Blocked {
    OwnershipNotReacquired,
    RecordNotRead,
    NoRecordForOldJob,
    RecordFormatUnsupported,
    SourceNotObserved,
    SourceDrifted,
    TargetNotObserved,
    TargetSubstituted,
    CancellationNotObserved,
    InterruptionPointUnknown,
    RecordAheadOfTarget,
}

impl Blocked {
    pub fn label(self) -> &'static str {
        match self {
            Blocked::OwnershipNotReacquired => "ownership-not-reacquired",
            Blocked::RecordNotRead => "progress-record-not-read",
            Blocked::NoRecordForOldJob => "no-progress-record-for-this-job",
            Blocked::RecordFormatUnsupported => "progress-record-format-unsupported",
            Blocked::SourceNotObserved => "source-binding-not-read",
            Blocked::SourceDrifted => "source-binding-changed",
            Blocked::TargetNotObserved => "publication-identity-not-read",
            Blocked::TargetSubstituted => "publication-identity-changed",
            Blocked::CancellationNotObserved => "cancellation-not-read",
            Blocked::InterruptionPointUnknown => "interruption-point-unknown",
            Blocked::RecordAheadOfTarget => "progress-record-ahead-of-the-target",
        }
    }
}

/// The six answers of `G.md:127`, and no seventh.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    /// Nothing durable happened yet; `resumable` is where a resume starts.
    NotStarted {
        resumable: Step,
    },
    /// Durable progress short of publication.
    Preparing {
        resumable: Step,
    },
    /// Something is published whose completion was never recorded. The copy is
    /// **not** repeated: what is needed is confirmation of what is there.
    PublicationConfirmationNeeded,
    /// Published and confirmed. A repeated resume answers this again, and it
    /// implies no new target and no new slot (G06-B).
    Complete,
    /// Cancelled, with whether anything was published; published material is
    /// preserved and nothing is retried (G06-R).
    Cancelled {
        published: bool,
    },
    Blocked {
        reason: Blocked,
    },
}

fn blocked(reason: Blocked) -> Decision {
    Decision::Blocked { reason }
}

/// Decide, in the order the spec puts the gates in: ownership, then the
/// record, then identity, then the cancel, then the real publication.
pub fn decide(facts: &Facts) -> Decision {
    // `G.md:129`: re-acquire ownership and only then compare the record with
    // the real target. An unread ownership is not an owned one.
    match facts.ownership {
        Observed::Present(true) => {}
        _ => return blocked(Blocked::OwnershipNotReacquired),
    }

    let record = match &facts.record {
        Observed::Present(record) => record,
        // An old job that never had a record is diagnosed through G01/G02/G03
        // and is never marked auto-resumable (`G.md:135`).
        Observed::Absent => return blocked(Blocked::NoRecordForOldJob),
        Observed::NotObserved => return blocked(Blocked::RecordNotRead),
    };
    if record.format != RECORD_FORMAT {
        return blocked(Blocked::RecordFormatUnsupported);
    }

    match &facts.source_binding_now {
        Observed::Present(now) if *now == record.source_binding => {}
        Observed::Present(_) | Observed::Absent => return blocked(Blocked::SourceDrifted),
        Observed::NotObserved => return blocked(Blocked::SourceNotObserved),
    }
    match &facts.publication_identity_now {
        Observed::Present(now) if *now == record.publication_identity => {}
        // A target that is gone or different is never deleted or overwritten:
        // the answer carries no step at all (G06-X).
        Observed::Present(_) | Observed::Absent => return blocked(Blocked::TargetSubstituted),
        Observed::NotObserved => return blocked(Blocked::TargetNotObserved),
    }

    let published = match facts.published_target {
        Observed::Present(published) => published,
        // The interruption point cannot be established: neither success nor
        // failure may be asserted (`G.md:135`).
        Observed::Absent | Observed::NotObserved => {
            return blocked(Blocked::InterruptionPointUnknown)
        }
    };

    match facts.cancelled {
        // Published data is preserved and both facts are reported (G06-R).
        Observed::Present(true) => return Decision::Cancelled { published },
        Observed::Present(false) => {}
        Observed::Absent | Observed::NotObserved => {
            return blocked(Blocked::CancellationNotObserved)
        }
    }

    let step = record.last_durable_step;
    if published {
        // The publication may be ahead of the record (`G.md:129`); the copy is
        // never repeated on the record's word.
        return if step == Step::PublicationConfirmed {
            Decision::Complete
        } else {
            Decision::PublicationConfirmationNeeded
        };
    }
    // The reverse is not sanctioned anywhere: a record claiming a publication
    // the target does not carry is believed in neither direction.
    if step >= Step::Published {
        return blocked(Blocked::RecordAheadOfTarget);
    }
    let resumable = step.next().unwrap_or(Step::PublicationConfirmed);
    if step == Step::NotStarted {
        Decision::NotStarted { resumable }
    } else {
        Decision::Preparing { resumable }
    }
}
