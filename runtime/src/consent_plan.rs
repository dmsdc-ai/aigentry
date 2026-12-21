//! F03 — help, and consent to external requirements.
//!
//! A pure decision kernel. It performs no installation, asks nobody, reads no
//! environment, spawns nothing and resolves no tool: it is handed what was
//! observed about each step and answers, per requirement, whether that step may
//! proceed. Nothing here can install anything, so nothing here can install
//! something unasked.
//!
//! Three rules the types enforce rather than document:
//!
//! * **Not-observed is its own value** and never reads as "nobody asked", as
//!   "not shown" or as agreement. It produces [`Verdict::Undetermined`].
//! * **An answer belongs to the requirement it was given for.** The answer
//!   carries what it was about — name *and* version — and the kernel compares
//!   it itself rather than taking a caller's word that it matches. An approval
//!   for one requirement is never an approval for another, nor for another
//!   version of the same one.
//! * **A cancelled question is not an answer** (F03-R): the step needs a new
//!   choice, and nothing re-runs by itself.

use std::collections::{BTreeMap, BTreeSet};

/// One external requirement, named and versioned. Both are opaque labels: the
/// kernel compares them and never parses, orders or resolves them.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Requirement {
    pub name: String,
    /// The exact version the step needs, as stated. An answer given for
    /// another version is not an answer for this one.
    pub version: String,
}

impl Requirement {
    #[must_use]
    pub fn new(name: impl Into<String>, version: impl Into<String>) -> Self {
        Requirement {
            name: name.into(),
            version: version.into(),
        }
    }
}

/// Whether the requirement was put in front of the user.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Shown {
    /// Nobody recorded whether it was shown. Not "it was not shown".
    #[default]
    NotObserved,
    /// Observed: the user never saw this requirement.
    NotShown,
    /// Observed: the user was shown this requirement, with its target and
    /// its effect.
    Shown,
}

/// What the user said, when they said anything.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reply {
    Approved,
    Refused,
    /// The question was dismissed without an answer.
    Cancelled,
}

/// One answer, and what it was about.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Answer {
    pub reply: Reply,
    /// The requirement this answer was given for. Compared by the kernel.
    pub about: Requirement,
}

/// Whether an answer exists at all.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Answered {
    /// Nobody recorded whether the user was asked. Not "nobody asked".
    #[default]
    NotObserved,
    /// Observed: the user was never asked.
    NobodyAsked,
    /// Observed: this is what came back.
    Answered(Answer),
}

/// The stated facts about one step of a plan.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StepFacts {
    /// The step's own name. A label, echoed and never interpreted.
    pub step: String,
    /// The one external requirement this step needs.
    pub requires: Requirement,
    pub shown: Shown,
    pub answered: Answered,
}

/// Why a step must ask before it may proceed. Closed, and never carries a
/// user's words — only which of the stated facts is the cause.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum AskReason {
    /// Observed: nobody put the question.
    NobodyAsked,
    /// An answer exists, but the requirement was never shown. Agreement to
    /// something unseen is not consent to it.
    NotShown,
    /// The answer was given for another requirement entirely.
    AnotherRequirement,
    /// The answer was given for this requirement at another version.
    AnotherVersion,
    /// The question was cancelled, so a new choice is needed (F03-R).
    Cancelled,
}

/// Which fact is missing, when the answer is "not yet known".
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Unobserved {
    /// Nobody recorded whether the requirement was shown.
    Presentation,
    /// Nobody recorded whether the user was asked.
    Answer,
}

/// The kernel's answer for one requirement.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    /// Shown, asked, and approved for exactly this requirement and version.
    MayProceed,
    /// Ask first. Never a silent proceed, and never a refusal either.
    MustAsk(AskReason),
    /// Observed: the user said no.
    Refused,
    /// A fact the answer depends on was not observed.
    Undetermined(Unobserved),
}

impl Verdict {
    /// Whether this verdict permits the step to run. Positive match: a verdict
    /// added later does not inherit permission from a wildcard arm.
    #[must_use]
    pub fn may_proceed(self) -> bool {
        match self {
            Verdict::MayProceed => true,
            Verdict::MustAsk(_) | Verdict::Refused | Verdict::Undetermined(_) => false,
        }
    }

    /// How strongly this verdict blocks, for combining two statements about one
    /// requirement. A refusal is an observed no and outranks everything; an
    /// unobserved fact outranks a question that is merely unanswered; the only
    /// verdict anything else can displace is `MayProceed`.
    fn severity(self) -> u8 {
        match self {
            Verdict::MayProceed => 0,
            Verdict::MustAsk(_) => 1,
            Verdict::Undetermined(_) => 2,
            Verdict::Refused => 3,
        }
    }
}

/// The verdict for one step, from its own stated facts.
///
/// Order matters and is stated here once: not-observed first, then whether
/// anybody asked, then whether the user could see what they were answering,
/// then whether the answer is about *this* requirement, and only then the reply
/// itself. Every branch is reached from a closed match — there is no wildcard
/// arm and no default verdict.
#[must_use]
pub fn decide(step: &StepFacts) -> Verdict {
    // 1. Silence, before anything else. An unrecorded presentation cannot be
    //    read as "not shown" and an unrecorded question cannot be read as
    //    "nobody asked": both are things somebody failed to write down.
    if step.shown == Shown::NotObserved {
        return Verdict::Undetermined(Unobserved::Presentation);
    }
    let answer = match &step.answered {
        Answered::NotObserved => return Verdict::Undetermined(Unobserved::Answer),
        Answered::NobodyAsked => return Verdict::MustAsk(AskReason::NobodyAsked),
        Answered::Answered(answer) => answer,
    };
    // 2. An answer to a question the user never saw is not consent to it.
    if step.shown == Shown::NotShown {
        return Verdict::MustAsk(AskReason::NotShown);
    }
    // 3. The answer must be about this exact requirement. Checked here, from
    //    what the answer carries, rather than believed from a caller's flag.
    if answer.about.name != step.requires.name {
        return Verdict::MustAsk(AskReason::AnotherRequirement);
    }
    if answer.about.version != step.requires.version {
        return Verdict::MustAsk(AskReason::AnotherVersion);
    }
    match answer.reply {
        Reply::Approved => Verdict::MayProceed,
        Reply::Refused => Verdict::Refused,
        // A cancelled question leaves the plan where it was: the step is not
        // refused, and it certainly does not run (F03-R).
        Reply::Cancelled => Verdict::MustAsk(AskReason::Cancelled),
    }
}

/// The answer for a whole plan: one verdict per requirement, and one per step.
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct ConsentPlan {
    requirements: BTreeMap<Requirement, Verdict>,
    steps: BTreeMap<String, Verdict>,
}

impl ConsentPlan {
    /// The verdict for one requirement, or `None` when no step needs it. An
    /// unknown requirement is absent, never permitted.
    #[must_use]
    pub fn requirement(&self, requirement: &Requirement) -> Option<Verdict> {
        self.requirements.get(requirement).copied()
    }

    /// The verdict for one step by name, or `None` when no such step was
    /// stated. Absent is not permission.
    #[must_use]
    pub fn step(&self, step: &str) -> Option<Verdict> {
        self.steps.get(step).copied()
    }

    /// Whether a step may run. A step nobody stated may not.
    #[must_use]
    pub fn step_may_proceed(&self, step: &str) -> bool {
        self.steps
            .get(step)
            .copied()
            .is_some_and(Verdict::may_proceed)
    }

    /// Every requirement, in a stable order.
    #[must_use]
    pub fn requirements(&self) -> Vec<(Requirement, Verdict)> {
        self.requirements
            .iter()
            .map(|(req, verdict)| (req.clone(), *verdict))
            .collect()
    }

    /// The steps that may not run, in a stable order.
    #[must_use]
    pub fn blocked_steps(&self) -> Vec<String> {
        self.steps
            .iter()
            .filter(|(_, verdict)| !verdict.may_proceed())
            .map(|(step, _)| step.clone())
            .collect()
    }

    /// Whether the whole plan may run: every step may proceed, **and there is
    /// a step**.
    ///
    /// f3op3 (Wave23Review): an empty plan used to answer `true` here, on the
    /// reasoning that nothing is blocked when there is nothing to block. That
    /// reasoning is sound about `blocked_steps` and wrong about this: a plan
    /// nobody put a step in is one nobody was asked about, and the most
    /// permissive sentence this type can say is not the right answer to a
    /// question that was never posed. `all` over an empty collection is `true`
    /// by convention, which is a fact about `all`, not about consent.
    ///
    /// Callers that want "nothing is blocked" ask [`Plan::blocked_steps`];
    /// callers that want "is there work" ask [`Plan::is_empty`].
    #[must_use]
    pub fn all_may_proceed(&self) -> bool {
        !self.is_empty() && self.steps.values().all(|v| v.may_proceed())
    }

    /// Whether this plan has no steps at all. Distinct from "nothing blocked".
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.steps.is_empty()
    }
}

/// Plans consent for a set of steps.
///
/// Two steps may need the same requirement, and may state different facts about
/// it. They are combined conservatively: the more blocking statement wins, and
/// a requirement is only `MayProceed` when *every* step that needs it says so.
/// A step's own verdict is its own facts — it is never relaxed by what another
/// step observed, only tightened to the requirement's verdict.
///
/// Duplicate step names are combined the same way, so a repeated name cannot
/// have the permissive copy win.
#[must_use]
pub fn plan(steps: &[StepFacts]) -> ConsentPlan {
    let mut requirements: BTreeMap<Requirement, Verdict> = BTreeMap::new();
    let mut by_step: BTreeMap<String, Verdict> = BTreeMap::new();
    for facts in steps {
        let verdict = decide(facts);
        merge(&mut requirements, facts.requires.clone(), verdict);
        merge(&mut by_step, facts.step.clone(), verdict);
    }
    // A step may not proceed unless its requirement may: another step's
    // refusal of the same requirement is a refusal of that requirement.
    let steps = by_step
        .into_iter()
        .map(|(name, verdict)| {
            let strictest = steps
                .iter()
                .filter(|f| f.step == name)
                .filter_map(|f| requirements.get(&f.requires).copied())
                .fold(verdict, stricter);
            (name, strictest)
        })
        .collect();
    ConsentPlan {
        requirements,
        steps,
    }
}

fn merge<K: Ord>(map: &mut BTreeMap<K, Verdict>, key: K, verdict: Verdict) {
    let combined = match map.get(&key) {
        Some(seen) => stricter(*seen, verdict),
        None => verdict,
    };
    map.insert(key, combined);
}

/// The more blocking of two verdicts. Ties keep the first, so the result does
/// not depend on input order beyond which reason is reported.
fn stricter(a: Verdict, b: Verdict) -> Verdict {
    if b.severity() > a.severity() {
        b
    } else {
        a
    }
}

/// The distinct requirements a plan names, in a stable order. Useful to a
/// caller that wants to present them; the kernel presents nothing itself.
#[must_use]
pub fn required(steps: &[StepFacts]) -> BTreeSet<Requirement> {
    steps.iter().map(|f| f.requires.clone()).collect()
}
