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
//! * **The chain is checked, not declared.** f6b took the caller's word for
//!   completeness ([`Bit`]-valued `chain_complete`), which made it a fact
//!   nobody checked: one sound unrelated directory plus "yes, that's all of
//!   it" read as ready while the path's middle was never looked at. The
//!   caller now states the root path's own components in order
//!   ([`PathFacts::root_components`]) and every ancestor entry says **which**
//!   component it is ([`AncestorFacts::component`]). Completeness is then
//!   derived here: every component, exactly once, in order, each with its
//!   facts. The kernel still parses no path — a component is an opaque label
//!   it never splits, joins or interprets.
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
    /// Which component of [`PathFacts::root_components`] this entry is about,
    /// by position in that list. Stated by the caller, who is the only one
    /// that knows: the kernel parses no path and cannot match a label to a
    /// component itself. An index outside the list is a named refusal, never
    /// a silently ignored entry.
    pub component: usize,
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
    /// Whether anybody other than the owner may write here. Judged on its own,
    /// exactly as for an ancestor: mode 0700 covers this in effect, but "0700
    /// was observed" and "nobody else may write" are two observations, and an
    /// ACL or a group grant can make the second false while the first holds.
    pub other_writable: Bit,
    /// Whether the mode is exactly 0700, as observed. Never relaxed here.
    pub mode_0700: Bit,
    /// How many components the path this root was observed at has — stated by
    /// whoever observed the root, not counted from
    /// [`PathFacts::root_components`].
    ///
    /// This is what ties the list to the root. Without it, a caller that
    /// states one component, one ancestor for it and a sound root is internally
    /// consistent and reaches `Ready` for a chain that is not this root's: the
    /// kernel parses no path and cannot see that the real path is deeper
    /// (Wave24 review, the noted gap at `init_diagnosis.rs:491`). `None` is
    /// nobody having stated it, and holds the diagnosis.
    pub root_components_observed: Option<usize>,
}

/// The whole stated picture of one init path.
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct PathFacts {
    /// The ancestors of the canonical root, outermost first. Order is the
    /// caller's; the kernel walks it as given and does not sort it.
    pub ancestors: Vec<AncestorFacts>,
    /// The canonical root's own path components, outermost first, the last of
    /// them being the private root's parent. Opaque labels: the kernel
    /// compares positions, never the strings, and splits nothing.
    ///
    /// This is what makes completeness checkable instead of claimed. An empty
    /// list is not "a path with no components" — the root has a parent — it is
    /// nobody having stated the path, and it holds the diagnosis
    /// ([`MissingFact::RootComponents`]) rather than failing it.
    pub root_components: Vec<String>,
    pub private_root: PrivateRootFacts,
    /// Whether the path still resolves to what the check saw. `No` means it
    /// changed between checking and applying, which stops the init (F06-X).
    pub same_target_as_checked: Bit,
}

/// Which step of the init path an answer is about.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Step {
    /// The chain of ancestors as a whole, before any single one of them is
    /// judged: is this the complete list, ending at the root's parent?
    AncestorChain,
    /// One component of the root's own path, by position and by the label the
    /// caller gave it in [`PathFacts::root_components`]. Reported when the
    /// chain does not cover that component exactly once.
    Component { index: usize, label: String },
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
    /// A component of the root's path has no ancestor entry: that part of the
    /// init path was never looked at.
    ChainIncomplete,
    /// Two entries claim the same component. Which of them describes it is not
    /// for the kernel to pick, and picking either would judge one directory
    /// twice and another not at all.
    ChainDuplicated,
    /// An entry names a component the root's path does not have. Not ignored:
    /// a caller that states a directory off the path has stated the wrong
    /// path, the wrong root, or both.
    ChainEntryUnknown,
    /// The stated component list does not have as many components as the
    /// private root was observed at. The list, its entries and the root are
    /// then not about the same path, and no walk of them says anything about
    /// the root that will be written.
    RootComponentsDisagree,
    /// Every component is covered exactly once, but not in the path's own
    /// order. The walk reports "the first step that fails", which means
    /// nothing if the steps are not in order.
    ChainOutOfOrder,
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
    /// Observe the whole chain — every ancestor from the outermost one down to
    /// the private root's parent — and diagnose again. Nothing is said to be
    /// wrong with the path: part of it was not looked at.
    CheckTheWholeChain,
    /// Nothing is wrong with the path; the check is stale. Check again from
    /// the outermost ancestor before writing.
    RecheckFromTheStart,
}

/// Which fact was not observed, when that is the answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MissingFact {
    /// Nobody stated the root's path components, so there is nothing to check
    /// the chain against. Silence, not an empty path.
    RootComponents,
    /// Nobody stated how many components the private root was observed at, so
    /// the stated list cannot be checked against the root it describes.
    RootComponentsObserved,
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
    // Step 0: is this the whole chain? Derived from the components the caller
    // stated, never claimed by a flag.
    if let Some(answer) = judge_chain(facts) {
        return answer;
    }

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
        // The root's own writability by others, stated and judged rather than
        // inferred from the mode below it.
        match root.other_writable {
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

/// Checks the ancestor chain against the root's own components, or `None`
/// when it covers every one of them exactly once and in order.
///
/// Four causes, each named separately, in the order that lets the answer say
/// the most: an entry that is not on this path at all, then a component
/// claimed twice, then a component nobody looked at, then an order the path
/// does not have. A **count mismatch** is not a fifth cause and gets no
/// variant of its own: with no unknown entry, no duplicate and no gap, the
/// entries stand one-to-one with the components, so a differing count is
/// always already one of the three — and is reported as the specific one it
/// is rather than as "the numbers differ".
fn judge_chain(facts: &PathFacts) -> Option<Diagnosis> {
    let components = &facts.root_components;
    let chain = Step::AncestorChain;
    if components.is_empty() {
        return Some(Diagnosis::Undetermined {
            step: chain,
            missing: MissingFact::RootComponents,
        });
    }
    // The list is checked against the root it claims to describe before it is
    // walked at all. Checked first because a list of the wrong path makes
    // every answer below it an answer about something else, and because `Ready`
    // must not be reachable by stating fewer components than were observed.
    let Some(observed) = facts.private_root.root_components_observed else {
        return Some(Diagnosis::Undetermined {
            step: chain,
            missing: MissingFact::RootComponentsObserved,
        });
    };
    if observed != components.len() {
        return Some(Diagnosis::Blocked {
            step: chain,
            problem: Problem::RootComponentsDisagree,
            remedy: Remedy::CheckTheWholeChain,
        });
    }
    let blocked = |step: Step, problem: Problem| {
        Some(Diagnosis::Blocked {
            step,
            problem,
            remedy: Remedy::CheckTheWholeChain,
        })
    };
    let component_step = |index: usize| Step::Component {
        index,
        label: components[index].clone(),
    };

    let mut covered_by: Vec<Option<usize>> = vec![None; components.len()];
    for (position, ancestor) in facts.ancestors.iter().enumerate() {
        let Some(slot) = covered_by.get_mut(ancestor.component) else {
            return blocked(
                Step::Ancestor {
                    index: position,
                    label: ancestor.label.clone(),
                },
                Problem::ChainEntryUnknown,
            );
        };
        if slot.is_some() {
            return blocked(component_step(ancestor.component), Problem::ChainDuplicated);
        }
        *slot = Some(position);
    }
    if let Some(index) = covered_by.iter().position(Option::is_none) {
        return blocked(component_step(index), Problem::ChainIncomplete);
    }
    // Every component is covered exactly once, so the entries and the
    // components are the same count; the walk below reports "the first step
    // that fails", which requires them to be in the path's own order.
    for (position, ancestor) in facts.ancestors.iter().enumerate() {
        if ancestor.component != position {
            return blocked(
                Step::Ancestor {
                    index: position,
                    label: ancestor.label.clone(),
                },
                Problem::ChainOutOfOrder,
            );
        }
    }
    None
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
