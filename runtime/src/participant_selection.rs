//! U26 — E08's participant *selection* half: candidates → confirm → start,
//! and the zero-call rules that hang off it.
//!
//! A pure decision kernel. It calls no provider, runs no deliberation,
//! aggregates no speech, reads nothing and holds no state between calls. It
//! does not re-judge a candidate — that is `candidate_verdict` — and it does
//! not record a result; that is the deliberation record (U26 and the record
//! unit share no field but `result_ref`).
//!
//! What the types enforce:
//!
//! * **The call list is closed.** [`Answer::call_list`] is non-empty in one
//!   state only, [`State::Started`]. Every other state carries an empty list
//!   by construction, so "no external call" is not a convention a caller has
//!   to honour.
//! * **The kernel neither mints nor verifies a confirmation.** It is *given*
//!   one of the facts in [`crate::participant_confirmation::Confirmation`],
//!   which the op reads from the attempt journal. There is no token here, no
//!   digest, and nothing a caller could compute and present: a pure kernel
//!   cannot both mint and verify a credential (U26-1).
//! * **A browser participant is never implicit.** Being in `browser` is not
//!   being available: a browser id reaches the call list through no path at
//!   all (`E.md:141`).
//! * **Starting is not an approval.** There is no variant or field here that
//!   says approved, released or deployed (`E.md:141`).

#![forbid(unsafe_code)]

use crate::participant_confirmation::{Confirmation, MemberFault};

/// Every provisional public name of this unit, in **one** place: the op name,
/// the state words, the refusals and the minimum. Public names are the user's
/// decision before any release.
pub mod provisional {
    /// The op name. Provisional.
    pub const OP: &str = "participant-select";

    /// The smallest deliberation. One participant is not a deliberation
    /// (E08-B), and the answer *names* this rather than implying it.
    pub const MINIMUM_PARTICIPANTS: usize = 2;

    /// The answer states. Provisional.
    pub const CANDIDATES: &str = "candidates";
    pub const CONFIRMED: &str = "confirmed";
    pub const STARTED: &str = "started";
    pub const PARTIAL: &str = "partial";

    /// The refusals. Provisional.
    pub const BELOW_MINIMUM: &str = "participant_selection/below_minimum";
    pub const NOT_CONFIRMED: &str = "participant_selection/not_confirmed";
    /// A row this start found already `Completed`. **Never** `/not_confirmed`:
    /// telling "somebody already started" apart from "nobody ever confirmed"
    /// is the whole value of single use
    /// (`U26b-confirmation-record.md` line 51).
    pub const ALREADY_STARTED: &str = "participant_selection/already_started";
    pub const CONFIRMATION_EXPIRED: &str = "participant_selection/confirmation_expired";
    /// A `confirm` that states no lifetime for the row it reserves. A refusal
    /// at confirm time, **not a default**: a confirmation that never expires
    /// is a decision nobody made (`U26b-confirmation-record.md` line 61).
    pub const LIFETIME_ABSENT: &str = "participant_selection/lifetime_absent";
    /// A member id with no canonical form: empty once trimmed, carrying the
    /// canonical separator, or outside printable ASCII. Named for what it is
    /// rather than reported as a count.
    pub const MEMBER_NOT_NAMEABLE: &str = "participant_selection/member_not_nameable";
    /// The journal refused, was unreadable, or stopped on damage. Its own
    /// refusal, because an unreadable record must not read as an empty one —
    /// and never as an admission (line 53).
    pub const CONFIRMATION_NOT_OBSERVED: &str = "participant_selection/confirmation_not_observed";
    /// A request that states its own confirmation, as amendment 13.5 forbids
    /// for observations. The caller does not get to tell the engine what the
    /// journal holds.
    pub const CONFIRMATION_IN_REQUEST: &str = "participant_selection/confirmation_in_request";
    pub const PARTICIPANTS_CHANGED: &str = "participant_selection/participants_changed";
    pub const NOT_AUTHENTICATED: &str = "participant_selection/not_authenticated";
    pub const BROWSER_NOT_IMPLICIT: &str = "participant_selection/browser_not_implicit";

    pub const PAYLOAD_MUST_BE_OBJECT: &str = "participant_selection/payload_must_be_object";
    pub const INVALID_REQUEST: &str = "participant_selection/invalid_request";
    pub const UNSUPPORTED_OP: &str = "participant_selection/unsupported-op";
}

/// What the caller is asking for. `Cancel` is provisional and is the one
/// action the spec's interface sentence does not list, required by the
/// cancel-to-`partial` case (E08-R).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Candidates,
    Confirm,
    Start,
    Cancel,
}

/// One participant the caller observed as available, with the grounds that
/// make them a candidate. Grounds are the caller's own words about *why*; a
/// candidate with none is dropped rather than defaulted (`E.md:137`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Available {
    pub id: String,
    pub grounds: Option<String>,
}

/// Everything the caller observed. Three separate lists, because being
/// reachable, being authenticated and being a browser participant are three
/// different facts.
#[derive(Clone, Debug, Default)]
pub struct Observed {
    pub available: Vec<Available>,
    pub authenticated: Vec<String>,
    /// Browser participants. Never implicitly included (`E.md:141`).
    pub browser: Vec<String>,
    /// For a cancel: the speech already received, which is preserved as
    /// partial and never re-requested (`E.md:139`).
    pub received: Vec<String>,
}

/// The caller's selection.
#[derive(Clone, Debug, Default)]
pub struct Selection {
    /// In the caller's order, which is the confirmation's order.
    pub chosen: Vec<String>,
}

/// One whole request.
#[derive(Clone, Debug)]
pub struct Request {
    pub action: Action,
    /// The task and attempt the confirmation row is keyed by, with the topic
    /// and the ordered members. A confirmation for one task admits nothing
    /// under another.
    pub task: String,
    pub attempt: String,
    pub observed: Observed,
    pub selection: Selection,
    pub topic: String,
    /// Read from the journal **by the engine**, never from the request.
    pub confirmation: Confirmation,
    /// How long the row this `confirm` reserves stays good, in milliseconds,
    /// stated by the caller of the confirm step. `None` is refused rather than
    /// defaulted.
    pub lifetime_ms: Option<u64>,
}

/// Which answer this is. No variant says approved, released or deployed:
/// starting a deliberation is not a product change (`E.md:141`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    /// The candidate list and the grounds for each.
    Candidates,
    /// The selection is confirmed: the answer names the row to reserve.
    Confirmed,
    /// The one state with a non-empty call list.
    Started,
    /// Cancelled: what was received is preserved, and no consensus exists.
    Partial,
}

impl State {
    /// The provisional word this state is reported as.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Candidates => provisional::CANDIDATES,
            Self::Confirmed => provisional::CONFIRMED,
            Self::Started => provisional::STARTED,
            Self::Partial => provisional::PARTIAL,
        }
    }
}

/// One grounds row: a candidate and why they are one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Grounds {
    pub participant: String,
    pub grounds: String,
}

/// The answer. `call_list` is the **closed** set an external caller may
/// contact; it is empty in every state but [`State::Started`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Answer {
    pub state: State,
    pub candidates: Vec<String>,
    pub grounds: Vec<Grounds>,
    pub confirmed: Vec<String>,
    pub call_list: Vec<String>,
    /// Resources and requirements — never a caller label.
    pub reasons: Vec<String>,
    /// What the engine must **reserve** (on a confirm) or **consume** (on a
    /// start) in the attempt journal. The kernel writes nothing itself; this
    /// is an instruction, and it is not a credential: holding it proves
    /// nothing, because only the journal row admits a start.
    pub row: Option<RowKey>,
    /// For a cancel only: the speech already received.
    pub received: Vec<String>,
}

/// The key of one confirmation row: task, attempt, topic and the **ordered
/// member list**. The members stay a list all the way down — the store
/// request asks for each element's own length, never a delimiter.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RowKey {
    pub task: String,
    pub attempt: String,
    pub topic: String,
    pub members: Vec<String>,
}

impl Answer {
    /// An answer in a state that contacts nobody. The call list is empty here
    /// and only [`started`] can fill it.
    fn quiet(state: State) -> Self {
        Self {
            state,
            candidates: Vec::new(),
            grounds: Vec::new(),
            confirmed: Vec::new(),
            call_list: Vec::new(),
            reasons: Vec::new(),
            row: None,
            received: Vec::new(),
        }
    }
}

// ------------------------------------------------------------ the decision

/// Why a request is refused. Each maps to one provisional refusal string.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    BelowMinimum,
    NotConfirmed,
    ParticipantsChanged,
    NotAuthenticated,
    BrowserNotImplicit,
    /// The row was already `Completed`. Told apart from `NotConfirmed` on
    /// purpose: that distinction is what single use buys.
    AlreadyStarted,
    ConfirmationExpired,
    ConfirmationInRequest,
    LifetimeAbsent,
    MemberNotNameable,
    /// The journal could not be read. Never `Absent`, never an admission.
    ConfirmationNotObserved,
}

impl Refusal {
    /// The provisional string this refusal is reported as.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::BelowMinimum => provisional::BELOW_MINIMUM,
            Self::NotConfirmed => provisional::NOT_CONFIRMED,
            Self::ParticipantsChanged => provisional::PARTICIPANTS_CHANGED,
            Self::NotAuthenticated => provisional::NOT_AUTHENTICATED,
            Self::BrowserNotImplicit => provisional::BROWSER_NOT_IMPLICIT,
            Self::AlreadyStarted => provisional::ALREADY_STARTED,
            Self::ConfirmationExpired => provisional::CONFIRMATION_EXPIRED,
            Self::ConfirmationInRequest => provisional::CONFIRMATION_IN_REQUEST,
            Self::LifetimeAbsent => provisional::LIFETIME_ABSENT,
            Self::MemberNotNameable => provisional::MEMBER_NOT_NAMEABLE,
            Self::ConfirmationNotObserved => provisional::CONFIRMATION_NOT_OBSERVED,
        }
    }
}

/// The candidates and their grounds. A browser participant is not a candidate,
/// and a candidate with no grounds is **dropped, not defaulted**: an empty
/// reason is not a reason (`E.md:137`).
fn candidate_rows(observed: &Observed) -> (Vec<String>, Vec<Grounds>) {
    let mut candidates = Vec::new();
    let mut grounds = Vec::new();
    for row in &observed.available {
        if observed.browser.contains(&row.id) {
            continue;
        }
        let Some(text) = &row.grounds else { continue };
        candidates.push(row.id.clone());
        grounds.push(Grounds {
            participant: row.id.clone(),
            grounds: text.clone(),
        });
    }
    (candidates, grounds)
}

/// Checks that apply to any selection the caller states, whatever it asks for.
fn check_selection(request: &Request) -> Result<(), Refusal> {
    // The minimum is counted on the **canonical** list, not the caller's own:
    // de-duplication is part of the canonical form, so two copies of one
    // person would otherwise count as two participants. Each other fault is
    // reported as itself rather than lumped in with the minimum.
    if let Err(fault) = crate::participant_confirmation::canonical_members(
        &request.selection.chosen,
        provisional::MINIMUM_PARTICIPANTS,
    ) {
        return Err(match fault {
            MemberFault::BelowMinimum => Refusal::BelowMinimum,
            MemberFault::SeparatorInMember
            | MemberFault::EmptyMember
            | MemberFault::NotPrintableAscii => Refusal::MemberNotNameable,
        });
    }
    // A browser participant reaches a selection through no path at all.
    if request
        .selection
        .chosen
        .iter()
        .any(|id| request.observed.browser.contains(id))
    {
        return Err(Refusal::BrowserNotImplicit);
    }
    Ok(())
}

/// The decision.
///
/// # Errors
/// One of [`Refusal`]; every refusal means no call list at all.
pub fn decide(request: &Request) -> Result<Answer, Refusal> {
    match request.action {
        // A cancel preserves what was received as partial. It re-requests
        // nothing — the received list is carried, never turned back into a
        // call list — and no consensus exists, which is why there is no field
        // for one anywhere in [`Answer`] (E08-R).
        Action::Cancel => {
            let mut answer = Answer::quiet(State::Partial);
            answer.received = request.observed.received.clone();
            answer.confirmed = request.selection.chosen.clone();
            Ok(answer)
        }
        Action::Candidates => {
            let mut answer = Answer::quiet(State::Candidates);
            let (candidates, grounds) = candidate_rows(&request.observed);
            answer.candidates = candidates;
            answer.grounds = grounds;
            // The minimum is stated up front, so a caller learns it from the
            // candidate list rather than inferring it from a refusal.
            answer.reasons.push(format!(
                "minimum_participants={}",
                provisional::MINIMUM_PARTICIPANTS
            ));
            Ok(answer)
        }
        // Confirming reserves a row. The answer names the row; it does not
        // *contain* a confirmation, because nothing a caller can hold is one.
        Action::Confirm => {
            check_selection(request)?;
            // The row's lifetime is stated by the caller of the confirm step
            // and recorded with it. An absent one is a refusal here, not a
            // row that never expires (line 59-61).
            if request.lifetime_ms.is_none() {
                return Err(Refusal::LifetimeAbsent);
            }
            let mut answer = Answer::quiet(State::Confirmed);
            answer.confirmed = request.selection.chosen.clone();
            answer.row = Some(row_key(request));
            Ok(answer)
        }
        Action::Start => start(request),
    }
}

/// The row this selection would reserve or consume.
fn row_key(request: &Request) -> RowKey {
    RowKey {
        task: request.task.clone(),
        attempt: request.attempt.clone(),
        topic: request.topic.clone(),
        members: request.selection.chosen.clone(),
    }
}

/// The only path to a non-empty call list.
///
/// Admitted **only** by a row the engine read for this same task, attempt and
/// topic, holding these same members in this order, not yet consumed and not
/// past its expiry. Nothing the caller can present substitutes for it.
fn start(request: &Request) -> Result<Answer, Refusal> {
    check_selection(request)?;
    match &request.confirmation {
        // An unreadable journal is its own refusal: never `Absent`, and never
        // an admission (`U26b-confirmation-record.md` line 53).
        Confirmation::NotObserved => return Err(Refusal::ConfirmationNotObserved),
        Confirmation::Absent => return Err(Refusal::NotConfirmed),
        // Already spent. **Not** `/not_confirmed` (line 51).
        Confirmation::Consumed => return Err(Refusal::AlreadyStarted),
        Confirmation::Expired => return Err(Refusal::ConfirmationExpired),
        // A row exists whose binding is not the digest of these members — or
        // which binds nothing, which the store's own rule says never matches.
        // The selection changed, so nobody is called (spec case 4).
        Confirmation::MembersDiffer => return Err(Refusal::ParticipantsChanged),
        Confirmation::Observed {
            task,
            attempt,
            topic,
        } => {
            // A row for another task, attempt or topic confirms nothing here.
            // The op's lookup is keyed by these, and the kernel re-checks the
            // row's own key rather than trusting the lookup (U26-3).
            if *task != request.task || *attempt != request.attempt || *topic != request.topic {
                return Err(Refusal::NotConfirmed);
            }
        }
    }
    // Who was confirmed is settled by the **binding digest** over the canonical
    // member list, which the op matched against the row before handing over
    // `Observed`. There is no member list to compare here, and no delimited
    // string anywhere: that is what let one confirmed id stand for two
    // participants (U26-2).
    let confirmed = request.selection.chosen.clone();
    // Every participant about to be contacted must be authenticated. The
    // refusal names the requirement; it names no caller (E08-X).
    if request
        .selection
        .chosen
        .iter()
        .any(|id| !request.observed.authenticated.contains(id))
    {
        return Err(Refusal::NotAuthenticated);
    }
    let mut answer = Answer::quiet(State::Started);
    answer.call_list = request.selection.chosen.clone();
    answer.confirmed = confirmed;
    // Starting consumes the row: the engine must mark exactly this one used,
    // so a second starter finds it `Consumed` rather than startable.
    answer.row = Some(row_key(request));
    Ok(answer)
}
