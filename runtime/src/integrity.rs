//! U14 (G09) — the integrity verdict kernel.
//!
//! It opens nothing, reads no path and writes nothing, exactly like
//! [`crate::records`]. Every fact here is declared by the caller: an adapter
//! read the bytes, this module only classifies what that adapter says it
//! observed.
//!
//! A verdict is **the observation of one target**, never a certificate
//! (`G.md:195`): it does not claim the bytes were read correctly, that nothing
//! changed afterwards, or that the original is legitimate. The ordering
//! discipline and "unobserved stays unobserved" come from
//! [`crate::downgrade_plan`].

#![forbid(unsafe_code)]

use crate::integrity_scope::{permits_not_applicable, ScopeRow, NOT_PERMITTED};

/// The seven steps, in the `G.md:199` transition order. The order is part of
/// the contract, not a presentation choice, and it lives here only.
pub const STEP_ORDER: [Step; 7] = [
    Step::Path,
    Step::SizeLimit,
    Step::BytesAndFormat,
    Step::RecordDigest,
    Step::Replay,
    Step::CheckpointLedger,
    Step::ManifestCompleteness,
];

/// One checked step of the seven.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Step {
    Path,
    SizeLimit,
    BytesAndFormat,
    RecordDigest,
    Replay,
    CheckpointLedger,
    ManifestCompleteness,
}

impl Step {
    /// The wire name, in one place.
    #[must_use]
    pub const fn name(self) -> &'static str {
        match self {
            Step::Path => "path",
            Step::SizeLimit => "size_limit",
            Step::BytesAndFormat => "bytes_and_format",
            Step::RecordDigest => "record_digest",
            Step::Replay => "replay",
            Step::CheckpointLedger => "checkpoint_ledger",
            Step::ManifestCompleteness => "manifest_completeness",
        }
    }

    /// Parse a stated step name. An unknown word is not a step.
    #[must_use]
    pub fn parse(word: &str) -> Option<Self> {
        STEP_ORDER.into_iter().find(|step| step.name() == word)
    }

    /// Position in the contract order.
    #[must_use]
    pub fn rank(self) -> usize {
        STEP_ORDER
            .iter()
            .position(|step| *step == self)
            .unwrap_or(usize::MAX)
    }
}

/// What the caller says happened to a step. `NotChecked` is the kernel's own
/// *unobserved*: it is never read as a pass.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    Pass,
    Fail,
    NotApplicable,
    NotChecked,
}

impl State {
    /// The wire name, in one place.
    #[must_use]
    pub const fn name(self) -> &'static str {
        match self {
            State::Pass => "pass",
            State::Fail => "fail",
            State::NotApplicable => "not_applicable",
            State::NotChecked => "not_checked",
        }
    }

    /// Parse a stated state. Absence is handled by the caller of this
    /// function, which treats it as [`State::NotChecked`] — never as a pass.
    #[must_use]
    pub fn parse(word: &str) -> Option<Self> {
        [
            State::Pass,
            State::Fail,
            State::NotApplicable,
            State::NotChecked,
        ]
        .into_iter()
        .find(|state| state.name() == word)
    }
}

/// The kind of target the observation is about.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TargetKind {
    Store,
    Checkpoint,
    Backup,
    Journal,
}

impl TargetKind {
    /// The wire name, in one place.
    #[must_use]
    pub const fn name(self) -> &'static str {
        match self {
            TargetKind::Store => "store",
            TargetKind::Checkpoint => "checkpoint",
            TargetKind::Backup => "backup",
            TargetKind::Journal => "journal",
        }
    }

    /// Parse a stated target kind. An unknown one is a refusal, never a guess.
    #[must_use]
    pub fn parse(word: &str) -> Option<Self> {
        [
            TargetKind::Store,
            TargetKind::Checkpoint,
            TargetKind::Backup,
            TargetKind::Journal,
        ]
        .into_iter()
        .find(|kind| kind.name() == word)
    }
}

/// The four schema versions, reported apart. `G.md:195` keeps store schema,
/// checkpoint schema, manifest version and journal layout **separate** from
/// the verdict and from each other; one "version" field would merge four
/// different statements into one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Versions {
    pub store_schema: String,
    pub checkpoint_schema: String,
    pub manifest: String,
    pub journal_layout: String,
}

/// What the caller observed, in the order it observed it.
#[derive(Clone, Debug)]
pub struct Observation {
    /// The row of the applicability table this target is judged against
    /// (U14b). The kind is load-bearing here, not decoration: it is what says
    /// whether a step the caller called inapplicable really may be.
    pub scope: &'static ScopeRow,
    /// Steps in the order they were performed, as declared.
    pub steps: Vec<(Step, State)>,
    pub versions: Versions,
    /// Whether the check was cancelled, **as observed**. `None` is the
    /// caller's silence: an unread cancel flag is not "not cancelled"
    /// (review U14-3), and `verified` is unreachable while it is `None`.
    pub cancelled: Option<bool>,
    /// Whether the caller's material carried a performed order at all. The
    /// object form of `steps` cannot (review U14-2): an order nobody could see
    /// is not an order that was checked.
    pub order_observed: bool,
}

/// The verdict word. There is no fifth word, and no word here means approved,
/// complete or authorised.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Word {
    Verified,
    Failed,
    Partial,
    Cancelled,
}

impl Word {
    /// The wire name, in one place.
    #[must_use]
    pub const fn name(self) -> &'static str {
        match self {
            Word::Verified => "verified",
            Word::Failed => "failed",
            Word::Partial => "partial",
            Word::Cancelled => "cancelled",
        }
    }
}

/// The verdict: the word plus the scope it is a statement about.
#[derive(Clone, Debug)]
pub struct Verdict {
    pub word: Word,
    /// Steps actually observed to pass or fail — the scope this verdict is
    /// about, and nothing wider.
    pub scope_checked: Vec<Step>,
    pub not_applicable: Vec<Step>,
    pub not_checked: Vec<Step>,
    /// The steps observed to fail, by name. Damaged material is reported, not
    /// replaced and not truncated (`12-recovery.md:23` REC05).
    pub failures: Vec<Step>,
    pub versions: Versions,
    pub cancelled: Option<bool>,
    /// A `verified` that rests on a narrowed scope: some applicable steps were
    /// declared inapplicable by the caller (review U14-4).
    pub scope_narrowed: bool,
    /// The target kind a narrowed scope speaks about, `None` at whole scope.
    pub scope_kind: Option<&'static str>,
    /// Carried through from the observation, so the answer can say it.
    pub order_observed: bool,
}

/// Classify one observation.
///
/// # Errors
/// [`NOT_PERMITTED`] when the caller declared a step inapplicable that this
/// target kind must always check. A scope narrowed past what the table allows
/// is not a weaker answer to be qualified — there is no answer to give.
pub fn verdict(observed: &Observation) -> Result<Verdict, &'static str> {
    let mut scope_checked = Vec::new();
    let mut not_applicable = Vec::new();
    let mut not_checked = Vec::new();
    let mut failures = Vec::new();
    for (step, state) in &observed.steps {
        match state {
            State::Pass => scope_checked.push(*step),
            State::Fail => {
                scope_checked.push(*step);
                failures.push(*step);
            }
            State::NotApplicable => {
                // U14b: steps 1-4 are never inapplicable, and 5-7 only for the
                // kinds the table names.
                if !permits_not_applicable(observed.scope.kind, *step) {
                    return Err(NOT_PERMITTED);
                }
                not_applicable.push(*step);
            }
            State::NotChecked => not_checked.push(*step),
        }
    }
    // A step nobody mentioned was not performed. Silence is the kernel's own
    // *unobserved*, and `verified` is unreachable while one of the seven is
    // unaccounted for (`G.md:199`).
    for step in STEP_ORDER {
        let mentioned = observed.steps.iter().any(|(stated, _)| *stated == step);
        if !mentioned {
            not_checked.push(step);
        }
    }
    not_checked.sort_by_key(|step| step.rank());
    // Order of the words: an observed failure is a fact and outranks
    // everything; `partial` covers anything left unobserved; `verified` is
    // reachable only when every applicable step passed and nothing is
    // unchecked.
    // A cancel never marks verification complete (`G.md:201`): `verified` is
    // unreachable from a cancelled observation however much of it passed. An
    // observed failure still outranks the cancel, because hiding a failure
    // that *was* observed behind "cancelled" would lose a fact the caller
    // already has.
    // Review U14-1: a verdict with **no step performed** is the
    // absent-reads-as-success shape, even when nothing failed and nothing is
    // unchecked. `verified` therefore needs at least one step that passed;
    // all-`not_applicable` is `partial`, and spec case 3 still holds, because
    // one pass among `not_applicable` steps is enough.
    // Review U14-3: `cancelled` is an observed field. Silence is `None`, and a
    // verdict resting on an unread cancel flag is `partial`, never `verified`.
    let cancel_unobserved = observed.cancelled.is_none();
    let passed = scope_checked.len() - failures.len();
    let word = if !failures.is_empty() {
        Word::Failed
    } else if observed.cancelled == Some(true) {
        Word::Cancelled
    } else if !not_checked.is_empty() || passed == 0 || cancel_unobserved {
        Word::Partial
    } else {
        Word::Verified
    };
    // Review U14-4: the word alone cannot tell a whole-target `verified` from
    // one resting on a scope the caller narrowed.
    let scope_narrowed = word == Word::Verified && !not_applicable.is_empty();
    // U14b: the kind a narrowed scope was narrowed *for*. Stated whenever the
    // scope is narrower than the whole target, including when a stronger fact
    // (a failure, a cancel, an unread cancel flag) takes the word: neither
    // fact excuses the other and neither may be swallowed.
    let scope_kind = if not_applicable.is_empty() {
        None
    } else {
        Some(observed.scope.kind)
    };
    Ok(Verdict {
        word,
        scope_narrowed,
        scope_kind,
        scope_checked,
        not_applicable,
        not_checked,
        failures,
        versions: observed.versions.clone(),
        cancelled: observed.cancelled,
        order_observed: observed.order_observed,
    })
}
