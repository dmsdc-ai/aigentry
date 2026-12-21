//! I07 — the release candidate verdict.
//!
//! A pure decision kernel. It publishes nothing, installs nothing, signs
//! nothing and reads no file: it is handed an evidence table and answers
//! whether the revision is a candidate. It has no authority to release and
//! cannot acquire one, because there is no verdict here that says a release
//! happened or that anything is complete.
//!
//! What the types enforce:
//!
//! * **Four outcomes, not two.** Passed, failed, not run and not observed are
//!   different values. "Not run" is somebody's observation that the check never
//!   ran; "not observed" is nobody having written anything down. Neither reads
//!   as a pass.
//! * **Evidence belongs to a revision.** Every row carries the revision it ran
//!   on, and the kernel compares it with the candidate itself. Evidence from
//!   another revision of the same version is evidence about that other
//!   revision (I07: same version, other bytes is a separate candidate).
//! * **No verdict of "complete".** [`Verdict`] has three variants and none of
//!   them says the release is done, verified or approved. A caller cannot read
//!   completion out of this type whatever the input.

use std::collections::{BTreeMap, BTreeSet};

/// What one check's evidence says. `NotObserved` is the default, so a row
/// nobody filled in holds instead of counting.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Outcome {
    /// Nobody recorded anything about this check.
    #[default]
    NotObserved,
    /// Observed: the check never ran.
    NotRun,
    /// Observed: the check ran and failed.
    Failed,
    /// Observed: the check ran and passed. Still only counts for the revision
    /// it ran on — see [`RanOn`].
    Passed,
}

/// Which revision a row's evidence was produced on.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum RanOn {
    /// Nobody recorded which revision this evidence came from. A pass whose
    /// revision is unknown is not a pass for this candidate.
    #[default]
    NotObserved,
    /// Observed: it ran on exactly this revision. An opaque label, compared and
    /// never parsed, ordered or resolved.
    Revision(String),
}

/// One row of the evidence table.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CheckRow {
    /// The required check this row is about.
    pub check: String,
    pub outcome: Outcome,
    pub ran_on: RanOn,
}

/// The whole stated picture of one candidate.
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct Evidence {
    /// The candidate revision being judged.
    pub candidate: String,
    /// Every check that must pass. A check named here with no row is not a
    /// pass: it is a check nobody reported on.
    pub required: BTreeSet<String>,
    /// The rows that were reported, in any order.
    pub rows: Vec<CheckRow>,
}

/// Why one row does not count as a pass for this candidate. Closed, and never
/// carries a digest, a signature or a log line.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Reason {
    /// Observed: the check ran and failed.
    Failed,
    /// Observed: the check never ran.
    NotRun,
    /// It passed, but on another revision. Not offset by anything.
    AnotherRevision,
    /// Nobody recorded which revision it ran on.
    RevisionNotObserved,
    /// A row exists and reports no outcome. Somebody filed it; it says nothing.
    OutcomeNotObserved,
    /// A required check with **no row at all** in the table. Distinct from
    /// [`Reason::OutcomeNotObserved`]: nobody filed anything, rather than
    /// filing something that says nothing. The two are different states of the
    /// record and a caller chasing them chases different people.
    NoRowReported,
    /// The row says it ran on a revision whose label is blank. A blank label
    /// names no revision, so it cannot be *this* one; it is a gap in the
    /// record, not evidence that the check ran elsewhere.
    RevisionNotNamed,
    /// The candidate itself has no revision label. Nothing can have passed "on
    /// this exact revision" when no revision was named.
    CandidateNotNamed,
}

impl Reason {
    /// Whether this is an observed negative rather than a gap in the record.
    /// An observed negative decides the verdict; a gap only withholds it.
    #[must_use]
    pub fn is_observed(self) -> bool {
        match self {
            Reason::Failed | Reason::NotRun | Reason::AnotherRevision => true,
            Reason::RevisionNotObserved
            | Reason::OutcomeNotObserved
            | Reason::NoRowReported
            | Reason::RevisionNotNamed
            | Reason::CandidateNotNamed => false,
        }
    }
}

/// One check that stands in the way, with its reason.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Blocker {
    pub check: String,
    pub reason: Reason,
}

/// The verdict. Three answers, and none of them is "complete", "released" or
/// "approved": this kernel cannot express those, so no input can produce one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Verdict {
    /// Every required check passed, on this exact revision. Being a candidate
    /// is not being released: it is the state in which a release may be
    /// *considered* by somebody with the authority this kernel does not have.
    Candidate,
    /// At least one observed negative. Carries **every** row that stands in the
    /// way, gaps included, so a caller sees the whole scope and not just the
    /// first cause.
    NotCandidate { blocking: Vec<Blocker> },
    /// No observed negative, but the record is incomplete. Carries every gap.
    Undetermined { pending: Vec<Blocker> },
}

impl Verdict {
    /// Whether the revision may be considered. Positive match: nothing else
    /// counts, and a variant added later does not inherit candidacy.
    #[must_use]
    pub fn is_candidate(&self) -> bool {
        match self {
            Verdict::Candidate => true,
            Verdict::NotCandidate { .. } | Verdict::Undetermined { .. } => false,
        }
    }
}

/// Judges one row against the candidate. `None` means it counts as a pass.
///
/// Ordered, and closed: the outcome first — a row with no outcome is not
/// examined for a revision it may not have — then the revision it ran on. No
/// wildcard arm anywhere, so an outcome added later must be judged.
#[must_use]
pub fn judge(row: &CheckRow, candidate: &str) -> Option<Reason> {
    match row.outcome {
        Outcome::NotObserved => return Some(Reason::OutcomeNotObserved),
        Outcome::NotRun => return Some(Reason::NotRun),
        Outcome::Failed => return Some(Reason::Failed),
        Outcome::Passed => {}
    }
    match &row.ran_on {
        RanOn::NotObserved => Some(Reason::RevisionNotObserved),
        // A blank label is asked before the comparison: it is not a revision,
        // so it is neither this one nor another one.
        RanOn::Revision(revision) if revision.trim().is_empty() => Some(Reason::RevisionNotNamed),
        RanOn::Revision(revision) if revision != candidate => Some(Reason::AnotherRevision),
        RanOn::Revision(_) => None,
    }
}

/// The verdict for one evidence table.
///
/// A required check with no row is a gap, not a pass. Two rows for the same
/// check are combined by their worst reason, so a second, kinder row cannot
/// overwrite a failure. An empty set of required checks is undetermined: a
/// candidacy with nothing required is nobody's evidence that anything passed.
#[must_use]
pub fn verdict(evidence: &Evidence) -> Verdict {
    // A candidate with no label is not a candidate. Every comparison below asks
    // whether a row ran on *this exact revision*, and a blank label is not a
    // revision: a table of blank-revision passes would otherwise answer
    // `Candidate` for a thing nobody named. It is a gap, not a rejection —
    // nothing was observed to be wrong with the build.
    if evidence.candidate.trim().is_empty() {
        return Verdict::Undetermined {
            pending: evidence
                .required
                .iter()
                .map(|check| Blocker {
                    check: check.clone(),
                    reason: Reason::CandidateNotNamed,
                })
                .collect(),
        };
    }

    let mut worst: BTreeMap<&str, Option<Reason>> = BTreeMap::new();
    for check in &evidence.required {
        // Seen as required, reported by nobody yet.
        worst.insert(check.as_str(), Some(Reason::NoRowReported));
    }
    for row in &evidence.rows {
        // A row for a check nobody required is not evidence about this
        // candidate's requirements, and is neither counted nor held against it.
        let Some(slot) = worst.get_mut(row.check.as_str()) else {
            continue;
        };
        let reason = judge(row, &evidence.candidate);
        *slot = match (*slot, reason) {
            (Some(Reason::NoRowReported), fresh) => fresh,
            (seen, None) => seen,
            (Some(seen), Some(fresh)) => Some(if worse(fresh, seen) { fresh } else { seen }),
            (None, Some(fresh)) => Some(fresh),
        };
    }

    let blockers: Vec<Blocker> = worst
        .into_iter()
        .filter_map(|(check, reason)| {
            reason.map(|reason| Blocker {
                check: check.to_string(),
                reason,
            })
        })
        .collect();
    if blockers.iter().any(|b| b.reason.is_observed()) {
        return Verdict::NotCandidate { blocking: blockers };
    }
    if !blockers.is_empty() {
        return Verdict::Undetermined { pending: blockers };
    }
    if evidence.required.is_empty() {
        return Verdict::Undetermined {
            pending: Vec::new(),
        };
    }
    Verdict::Candidate
}

/// Which of two reasons is the worse to report for one check. An observed
/// negative outranks any gap, and a gap somebody actually filed a row for
/// outranks "no row at all" — once any row exists for a check, the answer must
/// stop saying nobody reported on it. Within one rank the first stands.
fn worse(fresh: Reason, seen: Reason) -> bool {
    rank(fresh) > rank(seen)
}

/// 2 = an observed negative, 1 = a gap in a row that exists, 0 = no row.
fn rank(reason: Reason) -> u8 {
    if reason.is_observed() {
        2
    } else {
        match reason {
            Reason::NoRowReported => 0,
            Reason::OutcomeNotObserved
            | Reason::RevisionNotObserved
            | Reason::RevisionNotNamed
            | Reason::CandidateNotNamed => 1,
            Reason::Failed | Reason::NotRun | Reason::AnotherRevision => 2,
        }
    }
}
