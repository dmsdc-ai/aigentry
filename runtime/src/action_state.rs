//! Is an action a screen is still offering valid, and is this the same
//! request we already have?
//!
//! A screen offers a button from a world it saw at some moment: a plan, and
//! a generation of the thing the plan is about. By the time the button is
//! pressed that world may have moved. This module decides, offline and with
//! no clock, whether the action may still be taken — and whether the press
//! is one we have already been given.
//!
//! # What this is not
//!
//! Not a renderer and not an authoriser. It answers whether an offered
//! action is **still valid**, which is a different question from whether it
//! would **succeed** and a different question again from whether the caller
//! is **allowed** to take it. A `Still` here is neither a prediction nor a
//! permission.
//!
//! # Three rules, and why each is a rule
//!
//! 1. **An unobserved value is [`Verdict::Unknown`], never [`Verdict::Still`].**
//!    A screen that did not re-query has not learned that nothing changed; it
//!    has learned nothing. Offering a button whose currency nobody checked is
//!    the same defect as reading an absent measurement as a permitting one.
//! 2. **[`Verdict::Duplicate`] is decided by [`RequestId`] and nothing else.**
//!    Two clicks are one request because they carry one id. This module has
//!    no clock, cannot acquire one, and a case asserts that against its own
//!    source — so "not by timing" is a property of the code and not a promise
//!    in this comment.
//! 3. **[`Verdict::Unsupported`] is its own answer.** It is not a staleness
//!    and not an unknown, nothing promotes it, and [`Verdict::is_actionable`]
//!    is false for it — an action this engine does not support must never
//!    reach a caller looking like one that worked.
//!
//! # Pure over its input
//!
//! Nothing is read: no file, no environment, no clock, no network. Both
//! fields of [`Current`] are [`Observed`], so "the screen did not re-query"
//! and "the screen re-queried and the value is unchanged" are different
//! inputs that get different answers. That distinction is the whole of rule 1.

use std::collections::BTreeSet;

/// A value a caller may or may not have looked at.
///
/// Three states and not two, which is the point. `Absent` is "looked, and
/// there is nothing there"; `NotObserved` is "nobody looked". Neither is a
/// value, and neither may be read as one — but they are different facts and
/// an operator is owed the difference.
///
/// Declared here rather than borrowed from another module: this is a new
/// engine-only kernel and may not bind its own interface to a type whose
/// owner has not agreed to it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Default)]
pub enum Observed<T> {
    /// Looked, and this is the value.
    Present(T),
    /// Looked, and there is nothing there.
    Absent,
    /// Nobody looked. The default, because it is the honest starting state.
    #[default]
    NotObserved,
}

impl<T: Copy> Observed<T> {
    /// The value, when there is one. `Absent` and `NotObserved` are `None`
    /// here on purpose: a caller that wants to tell them apart must match.
    #[must_use]
    pub fn value(self) -> Option<T> {
        match self {
            Observed::Present(value) => Some(value),
            Observed::Absent | Observed::NotObserved => None,
        }
    }
}

impl<T> Observed<T> {
    /// The same answer by reference, for a payload that is not `Copy`. The
    /// two withholding states are `None` here for the same reason: a caller
    /// that needs to tell them apart matches.
    #[must_use]
    pub fn borrowed(&self) -> Option<&T> {
        match self {
            Observed::Present(value) => Some(value),
            Observed::Absent | Observed::NotObserved => None,
        }
    }
}

/// The name of an action a screen offers.
///
/// A label and not free text: it is compared against a closed set, and a
/// name carrying punctuation, a path or a newline has no business reaching
/// a comparison, a log or a screen.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ActionId(String);

/// The id one press carries. Two presses with one id are one request.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct RequestId(String);

/// ASCII letters, digits, hyphen and underscore, and not empty or unbounded.
/// The same alphabet the rest of this engine's labels use.
fn is_label(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

impl ActionId {
    /// # Errors
    /// `None` when the name is not a label.
    #[must_use]
    pub fn new(name: &str) -> Option<Self> {
        is_label(name).then(|| Self(name.to_owned()))
    }

    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl RequestId {
    /// # Errors
    /// `None` when the id is not a label.
    #[must_use]
    pub fn new(id: &str) -> Option<Self> {
        is_label(id).then(|| Self(id.to_owned()))
    }

    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// The action a screen offered, and the world it was offered from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Offered {
    /// What the button does.
    pub action: ActionId,
    /// The plan the screen was showing when it offered this.
    pub plan: u64,
    /// The generation of the target the plan is about.
    pub generation: u64,
    /// The id this press carries.
    pub request: RequestId,
}

/// The world as the screen found it when it re-queried — if it did.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Current {
    pub plan: Observed<u64>,
    pub generation: Observed<u64>,
}

/// Which value moved.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum What {
    PlanChanged,
    GenerationChanged,
    /// Both, and said as both: an operator told only one of the two would
    /// go and re-read one thing and miss the other.
    Both,
}

/// Which value nobody looked at.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Why {
    PlanNotObserved,
    GenerationNotObserved,
    /// Somebody looked at the plan and there is none. Withholds exactly as
    /// `PlanNotObserved` does — neither is a value to compare — but it is a
    /// different fact and a different errand, and the input type carries
    /// the distinction, so the answer keeps it rather than spending it.
    PlanAbsent,
    /// The same, for the generation.
    GenerationAbsent,
    /// Nobody said which requests have already been served. Rule 2 cannot be
    /// answered without that, and a history nobody supplied is not a history
    /// with nothing in it: reading it as empty is the one way a missing fact
    /// produces the actionable answer.
    HistoryNotObserved,
}

/// What may be done with the action that was offered.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    /// The world the action was offered from is the world that is there.
    /// The only verdict an action may be taken on.
    Still,
    /// The world moved. The named value is what moved.
    Stale(What),
    /// This request has already been given, under this id.
    Duplicate(RequestId),
    /// This engine does not support the action. Never a success, and
    /// nothing promotes it.
    Unsupported,
    /// Nobody established whether the world moved. Not the same as "it did
    /// not move", and not actionable.
    Unknown(Why),
}

impl Verdict {
    /// May the caller act on this?
    ///
    /// Answered here, once, rather than by each caller: an `if` written at
    /// four call sites is four chances to write `!= Stale` and let an
    /// `Unknown` or an `Unsupported` through.
    #[must_use]
    pub fn is_actionable(&self) -> bool {
        matches!(self, Verdict::Still)
    }
}

/// The request ids already given.
///
/// A set of ids and not a log of events: it carries no times, no counts and
/// no order, so nothing downstream can start deciding duplication by any of
/// them. Recording one id twice leaves one id.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Seen {
    ids: BTreeSet<RequestId>,
}

impl Seen {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Note that this request has been given.
    pub fn record(&mut self, request: &RequestId) {
        self.ids.insert(request.clone());
    }

    /// Has this exact request been given before?
    #[must_use]
    pub fn contains(&self, request: &RequestId) -> bool {
        self.ids.contains(request)
    }

    /// How many distinct requests are recorded.
    #[must_use]
    pub fn len(&self) -> usize {
        self.ids.len()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.ids.is_empty()
    }
}

/// The actions this engine supports.
///
/// A closed list, because `Unsupported` has to be decidable: an open one
/// would make every unknown name supported by default, which is exactly the
/// "shown as a success" failure. **Provisional names**, in this one place.
pub const SUPPORTED: &[&str] = &["apply-plan", "discard-plan", "refresh-plan"];

/// Does this engine support the action?
#[must_use]
pub fn is_supported(action: &ActionId) -> bool {
    SUPPORTED.contains(&action.as_str())
}

/// May this offered action still be taken?
///
/// # The order the questions are asked, and why it is this order
///
/// 1. **Unsupported first.** An action this engine cannot perform is
///    unsupported in every world, and asking anything else first would
///    create a path on which it comes back as something else. Checking it
///    first is what makes "no branch can render it as a success" true by
///    construction rather than by review.
/// 2. **Duplicate next.** A press already given is already given whatever
///    the world now looks like, and answering `Stale` to it would invite the
///    caller to press again — the opposite of what one-request-per-id is
///    for.
/// 3. **Not observed before changed.** A value nobody looked at cannot be
///    compared, so there is nothing to call stale. `Unknown` is the only
///    honest answer and it is never `Still`.
/// 4. **Changed, with both named together.**
///
/// Nothing below reads a clock, a file or the environment; the answer is a
/// function of the three arguments and nothing else.
#[must_use]
pub fn decide(offered: &Offered, current: &Current, seen: &Observed<Seen>) -> Verdict {
    if !is_supported(&offered.action) {
        return Verdict::Unsupported;
    }
    // Rule 2 is answerable only against a history somebody stated. An
    // unstated one withholds, exactly as an unobserved plan does — the
    // alternative reads silence as "nothing has been served yet", which is
    // the permissive answer and the one that runs a request twice.
    let Some(seen) = seen.borrowed() else {
        return Verdict::Unknown(Why::HistoryNotObserved);
    };
    if seen.contains(&offered.request) {
        return Verdict::Duplicate(offered.request.clone());
    }
    // Neither `Absent` nor `NotObserved` is a value, so neither may be
    // called unchanged — and they are not the same fact: "there is no plan"
    // and "nobody said" send an operator to different places.
    let plan = match current.plan {
        Observed::Present(plan) => plan,
        Observed::Absent => return Verdict::Unknown(Why::PlanAbsent),
        Observed::NotObserved => return Verdict::Unknown(Why::PlanNotObserved),
    };
    let generation = match current.generation {
        Observed::Present(generation) => generation,
        Observed::Absent => return Verdict::Unknown(Why::GenerationAbsent),
        Observed::NotObserved => return Verdict::Unknown(Why::GenerationNotObserved),
    };
    // Any difference is a change. A generation *ahead* of the offer is as
    // much "not the world this was offered from" as one behind it; treating
    // newer as acceptable is how a button for an old world survives.
    match (plan != offered.plan, generation != offered.generation) {
        (false, false) => Verdict::Still,
        (true, false) => Verdict::Stale(What::PlanChanged),
        (false, true) => Verdict::Stale(What::GenerationChanged),
        (true, true) => Verdict::Stale(What::Both),
    }
}
