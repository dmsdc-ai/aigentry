//! F06 — diagnosing the orchestrator init path.
//!
//! A pure decision kernel. It stats nothing, creates nothing, changes no mode
//! and moves no path: it is handed what was observed about the canonical root's
//! ancestors and answers which step of the init path fails first, and under
//! what condition that step would pass.
//!
//! Three rules the types enforce:
//!
//! * **Observed-missing and not-observed are different values.** A directory
//!   somebody looked for and did not find is [`Kind::Missing`]; a directory
//!   nobody looked at is [`Kind::NotObserved`], and it blocks the diagnosis
//!   rather than passing it.
//! * **Healthy is never reported over silence.** [`Diagnosis::Ready`] requires
//!   every fact every step depends on to have been observed. A single
//!   unobserved fact yields [`Diagnosis::Undetermined`].
//! * **The remedy is a condition, not a command.** This kernel never proposes a
//!   `chmod` or a move: F06 forbids both. It names what must be true, and the
//!   safe answer for somebody else's directory is to choose another root.

/// What an ancestor is. `NotObserved` is the default, so a fact nobody filled
/// in holds instead of reading as a plain directory.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Kind {
    /// Nobody looked. Not "absent".
    #[default]
    NotObserved,
    /// Looked, and there is nothing there.
    Missing,
    /// A real directory.
    Directory,
    /// A symbolic link. Not resolved here: a link on the init path is a
    /// question for the caller, and one link never settles the cause on its
    /// own (F06-CH).
    Symlink,
    /// Something that is not a directory.
    NotADirectory,
}

/// Who owns an ancestor, as observed.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Owner {
    /// Nobody looked.
    #[default]
    NotObserved,
    /// Looked: owned by somebody else.
    Foreign,
    /// Looked: owned by the user this init path belongs to.
    Own,
}

/// A three-valued bit. `NotObserved` never reads as `No`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Bit {
    #[default]
    NotObserved,
    No,
    Yes,
}

/// What was observed about one ancestor of the canonical root.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AncestorFacts {
    /// How this ancestor is named in output. The caller decides how much of
    /// the path to show (F06: only the part that is needed); the kernel echoes
    /// this label and never builds, joins or parses a path.
    pub label: String,
    pub kind: Kind,
    pub owner: Owner,
    /// Whether anybody other than the owner may write here.
    pub other_writable: Bit,
}

/// What was observed about the private root itself, below the ancestors.
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct PrivateRootFacts {
    pub label: String,
    pub kind: Kind,
    pub owner: Owner,
    /// Whether the mode is exactly 0700, as observed. Never relaxed here.
    pub mode_0700: Bit,
}

/// The whole stated picture of one init path.
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct PathFacts {
    /// The ancestors of the canonical root, outermost first. Order is the
    /// caller's; the kernel walks it as given and does not sort it.
    pub ancestors: Vec<AncestorFacts>,
    pub private_root: PrivateRootFacts,
    /// Whether the path still resolves to what the check saw. `No` means it
    /// changed between checking and applying, which stops the init (F06-X).
    pub same_target_as_checked: Bit,
}

/// Which step of the init path an answer is about.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Step {
    /// One ancestor, by its position in the chain and its own label.
    Ancestor { index: usize, label: String },
    /// The private root's own kind, owner and mode.
    PrivateRoot { label: String },
    /// The path still resolving to what was checked, immediately before
    /// anything is written.
    SameTarget,
}

/// What is wrong at that step. Closed, and never carries a mode, a uid or a
/// path beyond the label already in [`Step`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Problem {
    /// Observed: nothing is there.
    Missing,
    /// A link on the init path. Not followed and not judged beyond saying so.
    IsSymlink,
    /// Present, and not a directory.
    NotADirectory,
    /// Owned by somebody else.
    ForeignOwner,
    /// Writable by somebody other than the owner.
    OtherWritable,
    /// The private root's mode is not 0700.
    ModeTooOpen,
    /// The path no longer resolves to what the check saw.
    TargetChanged,
}

/// The condition that would clear the problem. A condition, never a command:
/// F06 forbids automatic `chmod` and automatic moves, so nothing here is a
/// thing this tool would do.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Remedy {
    /// This ancestor has to exist before anything below it can.
    CreateThisAncestor,
    /// Not this tool's directory to repair: prepare a new root somewhere this
    /// user owns, and point the init at it.
    PrepareAnotherRoot,
    /// Restrict the permissions outside this tool, then check again.
    RestrictPermissionsElsewhere,
    /// Nothing is wrong with the path; the check is stale. Check again from
    /// the outermost ancestor before writing.
    RecheckFromTheStart,
}

/// Which fact was not observed, when that is the answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MissingFact {
    Kind,
    Owner,
    OtherWritable,
    Mode,
    SameTarget,
}

/// The kernel's answer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Diagnosis {
    /// Every step's facts were observed and every step passes.
    Ready,
    /// The first step that fails, what is wrong, and the condition that clears
    /// it.
    Blocked {
        step: Step,
        problem: Problem,
        remedy: Remedy,
    },
    /// The first step whose facts are not all observed. Never "ready", and
    /// never a problem either: nobody looked.
    Undetermined { step: Step, missing: MissingFact },
}

impl Diagnosis {
    /// Whether the path is ready to initialise. Positive match: nothing else
    /// counts as ready, and a variant added later does not inherit readiness.
    #[must_use]
    pub fn is_ready(&self) -> bool {
        match self {
            Diagnosis::Ready => true,
            Diagnosis::Blocked { .. } | Diagnosis::Undetermined { .. } => false,
        }
    }
}

/// Diagnoses one init path.
///
/// The steps are walked in their real order — outermost ancestor first, then
/// inwards, then the private root, then "is this still the same target" — and
/// the **first** step that does not pass is the answer. A step whose facts were
/// not all observed is reported as undetermined at that step, and the walk
/// stops there: a later step cannot be called "the first failure" when an
/// earlier one was never looked at.
#[must_use]
pub fn diagnose(facts: &PathFacts) -> Diagnosis {
    for (index, ancestor) in facts.ancestors.iter().enumerate() {
        let step = Step::Ancestor {
            index,
            label: ancestor.label.clone(),
        };
        if let Some(answer) = judge_kind(&step, ancestor.kind, Remedy::CreateThisAncestor) {
            return answer;
        }
        if let Some(answer) = judge_owner(&step, ancestor.owner) {
            return answer;
        }
        match ancestor.other_writable {
            Bit::NotObserved => {
                return Diagnosis::Undetermined {
                    step,
                    missing: MissingFact::OtherWritable,
                }
            }
            Bit::Yes => {
                return Diagnosis::Blocked {
                    step,
                    problem: Problem::OtherWritable,
                    remedy: Remedy::RestrictPermissionsElsewhere,
                }
            }
            Bit::No => {}
        }
    }

    let root = &facts.private_root;
    let step = Step::PrivateRoot {
        label: root.label.clone(),
    };
    // Silence about the private root is still silence.
    if root.kind == Kind::NotObserved {
        return Diagnosis::Undetermined {
            step,
            missing: MissingFact::Kind,
        };
    }
    // A missing private root is the one absence the init itself answers, so it
    // is not reported as a problem the user has to fix first — and its owner
    // and mode cannot be observed because it is not there yet.
    if root.kind != Kind::Missing {
        if let Some(answer) = judge_kind(&step, root.kind, Remedy::PrepareAnotherRoot) {
            return answer;
        }
        if let Some(answer) = judge_owner(&step, root.owner) {
            return answer;
        }
        match root.mode_0700 {
            Bit::NotObserved => {
                return Diagnosis::Undetermined {
                    step,
                    missing: MissingFact::Mode,
                }
            }
            Bit::No => {
                return Diagnosis::Blocked {
                    step,
                    problem: Problem::ModeTooOpen,
                    remedy: Remedy::RestrictPermissionsElsewhere,
                }
            }
            Bit::Yes => {}
        }
    }

    match facts.same_target_as_checked {
        Bit::NotObserved => Diagnosis::Undetermined {
            step: Step::SameTarget,
            missing: MissingFact::SameTarget,
        },
        Bit::No => Diagnosis::Blocked {
            step: Step::SameTarget,
            problem: Problem::TargetChanged,
            remedy: Remedy::RecheckFromTheStart,
        },
        Bit::Yes => Diagnosis::Ready,
    }
}

/// The kind check for one step: silence first, then each observed kind by
/// name. No wildcard arm, so a kind added later must be judged deliberately.
fn judge_kind(step: &Step, kind: Kind, missing_remedy: Remedy) -> Option<Diagnosis> {
    match kind {
        Kind::NotObserved => Some(Diagnosis::Undetermined {
            step: step.clone(),
            missing: MissingFact::Kind,
        }),
        Kind::Missing => Some(Diagnosis::Blocked {
            step: step.clone(),
            problem: Problem::Missing,
            remedy: missing_remedy,
        }),
        Kind::Symlink => Some(Diagnosis::Blocked {
            step: step.clone(),
            problem: Problem::IsSymlink,
            remedy: Remedy::PrepareAnotherRoot,
        }),
        Kind::NotADirectory => Some(Diagnosis::Blocked {
            step: step.clone(),
            problem: Problem::NotADirectory,
            remedy: Remedy::PrepareAnotherRoot,
        }),
        Kind::Directory => None,
    }
}

/// The ownership check. A directory somebody else owns is not this tool's to
/// repair, so the condition is a new root rather than a change of owner.
fn judge_owner(step: &Step, owner: Owner) -> Option<Diagnosis> {
    match owner {
        Owner::NotObserved => Some(Diagnosis::Undetermined {
            step: step.clone(),
            missing: MissingFact::Owner,
        }),
        Owner::Foreign => Some(Diagnosis::Blocked {
            step: step.clone(),
            problem: Problem::ForeignOwner,
            remedy: Remedy::PrepareAnotherRoot,
        }),
        Owner::Own => None,
    }
}
