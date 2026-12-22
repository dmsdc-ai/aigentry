//! C06 — session connection and lifecycle: the *decision kernel*.
//!
//! P4 Session Manager, combining C01, C07 and D01–D04. **Process ownership
//! stays with the terminal service**: this module opens no link, reads no
//! clock, spawns nothing, signals nothing and contacts nothing. It is given
//! the task and attempt, an approved host label, a session id with its
//! generation, the ownership evidence the caller states, and a sequence of
//! observations; it answers with the connection state, the latest activity
//! sighting and the completion judgement, kept strictly apart, plus the next
//! actions that are possible and a typed refusal for anything that is not.
//!
//! It depends on no private item of `session_client`, `session_check`,
//! `host` or any adapter: those belong to another role, and nothing here
//! reaches into them.
//!
//! Unknown is never clean. An observation with no generation, an unstated
//! owner or an out-of-order sequence holds or refuses — it never advances a
//! state.

use std::collections::BTreeSet;

/// The closed label alphabet, as used by the sibling kernels: ASCII letters,
/// digits, hyphen and underscore, 1 to 64 bytes. A rejected label is never
/// echoed — refusals name a field, never a value.
#[must_use]
pub fn is_label(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Which harness-chosen field carried something that is not a label.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum LabelField {
    Task,
    Attempt,
    Host,
    SessionId,
    Owner,
    ResultId,
}

impl LabelField {
    /// The stable name this field crosses the wire under.
    ///
    /// The vocabulary a caller sees belongs to this kernel, not to whoever
    /// renders it: until now the entry kept its own words for these variants,
    /// so this side could not change its own answer and a reader here could not
    /// tell what the wire looks like. These are exactly the strings rendered
    /// today, so nothing changes on the wire. One arm per variant, no default
    /// arm — a variant added without a name does not compile.
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            LabelField::Task => "task",
            LabelField::Attempt => "attempt",
            LabelField::Host => "host",
            LabelField::SessionId => "session_id",
            LabelField::Owner => "owner",
            LabelField::ResultId => "result_id",
        }
    }
}

/// A session, fully addressed: the approved host, the id and the generation.
/// A matching id at another generation is a different session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    pub host: String,
    pub session_id: String,
    pub generation: u64,
}

impl Target {
    /// Same id and host, different generation: the id survived a replacement.
    #[must_use]
    pub fn same_id_other_generation(&self, other: &Self) -> bool {
        self.host == other.host
            && self.session_id == other.session_id
            && self.generation != other.generation
    }
}

/// Who is asking.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttemptRef {
    pub task: String,
    pub attempt: String,
}

/// What the caller states about ownership of the session.
///
/// `Unstated` is not "mine": it holds. A protected session — a controller, an
/// ancestor or a user's own work — is never a cleanup target however the
/// caller labels it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Ownership {
    /// Nobody said. Holds.
    Unstated,
    /// **Evidence**, not a conclusion: the store's create receipt says this
    /// attempt created exactly this identity.
    ///
    /// `identity` is the session the evidence is *about*, and the kernel
    /// refuses unless it is the session being asked about. Before link1 this
    /// variant carried only the attempt, so a completed create row for one
    /// session answered for every session that attempt asked about — the
    /// second reviewer's reachable attack (`session_wind_down_op.rs:505-509`
    /// turned a non-empty `link` array into `OwnedBy(asker)`). Ownership is
    /// never derived from what a caller says it saw; `link` observations
    /// cannot produce this variant, because they do not carry a receipt.
    OwnedBy {
        attempt: AttemptRef,
        identity: Target,
    },
    /// **Evidence**: the store has no create row for this attempt and this
    /// identity, so it is not this attempt's to release. Distinct from
    /// `Unstated`: somebody looked.
    NotOwned,
    /// Someone else's, or the controller's / an ancestor's.
    Protected,
}

/// One thing the caller says it saw, in the order it says it happened.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Observation {
    /// A link to this session was opened.
    LinkOpened { target: Target },
    /// The link was closed. The session itself is untouched.
    LinkClosed { target: Target },
    /// Something moved on the screen. Activity, never completion.
    ActivitySeen { target: Target },
    /// A result arrived, with the evidence that identifies it.
    ResultSeen { target: Target, result: ResultRef },
    /// A viewer was closed. Not the session ending.
    ViewerClosed { target: Target },
    /// This attempt asked the terminal service to stop the session.
    ///
    /// c6g: recorded when the stop was actually *sent* — the entry adds it on
    /// the request, not on the answer. Without it a caller that states only
    /// `StopConfirmed` settles a stop nobody asked for, which is a confirmation
    /// standing in for the act it is supposed to be about (Wave23Review).
    StopRequested { target: Target },
    /// The terminal service confirmed the session stopped.
    StopConfirmed { target: Target },
    /// An observation whose generation the caller could not state. Holds.
    GenerationUnknown { host: String, session_id: String },
}

impl Observation {
    /// The session this observation claims to be about, when it states one.
    #[must_use]
    pub fn target(&self) -> Option<&Target> {
        match self {
            Self::LinkOpened { target }
            | Self::LinkClosed { target }
            | Self::ActivitySeen { target }
            | Self::ResultSeen { target, .. }
            | Self::ViewerClosed { target }
            | Self::StopRequested { target }
            | Self::StopConfirmed { target } => Some(target),
            Self::GenerationUnknown { .. } => None,
        }
    }
}

/// The evidence that identifies one execution result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResultRef {
    /// The result's own label, as the caller states it.
    pub id: String,
    /// The attempt the result is reported for.
    pub attempt: AttemptRef,
}

/// Which half of typing an intent is about. Explicit names, because "send" is
/// two acts and a caller that means one of them never means both.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Typing {
    /// Put text in front of the session's input, committing nothing.
    Deliver,
    /// Commit what was delivered. Nothing is delivered by this.
    Submit,
}

impl Typing {
    /// The stable name this part crosses the wire under.
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Typing::Deliver => "deliver",
            Typing::Submit => "submit",
        }
    }
}

/// What the caller wants to do next.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Intent {
    /// Re-attach to the existing session. Never a new execution.
    Reconnect { target: Target },
    /// Type into the session's input. Two parts, named separately because they
    /// are two different acts: putting text in front of the session, and
    /// committing it. Neither carries the text — this kernel judges whether
    /// typing is possible, never what is typed.
    Type { target: Target, part: Typing },
    /// Confirm a stop the terminal service already confirmed. Sends nothing:
    /// it asks whether the observations settle the stop (see [`Settlement`]).
    ConfirmStop { target: Target },
    /// Stop the work in the session.
    Cancel { target: Target },
    /// Close this attempt's link and release only what it owns.
    Close { target: Target },
}

impl Intent {
    #[must_use]
    pub fn target(&self) -> &Target {
        match self {
            Self::Reconnect { target }
            | Self::Cancel { target }
            | Self::Close { target }
            | Self::Type { target, .. }
            | Self::ConfirmStop { target } => target,
        }
    }
}

/// The connection state, and nothing else. Whether a link is up says nothing
/// about whether work finished.
///
/// `#[non_exhaustive]`: a state removed for want of a producer is meant to come
/// back together with the observation that produces it (see `Linking` below),
/// and that must not be a breaking change for anyone matching on this. Callers
/// outside this crate therefore need a wildcard arm. Inside the crate nothing
/// changes — the lib owner's route, which renders this field, still matches
/// exhaustively and still fails to compile if a variant is added without an
/// arm, which is what that route wants. What the attribute does *not* protect
/// is the route's output: the state is rendered by `Debug`, so a new variant
/// is a new string on the wire whatever this attribute says.
#[non_exhaustive]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Connection {
    #[default]
    Unlinked,
    // `Linking` was here: a state no observation could reach, with an empty
    // action set. A state nothing can produce is not a safeguard, it is a
    // fourth way to be wrong, so it is gone rather than given a producer this
    // surface has no event for. If the service ever reports "link requested",
    // that observation and this state come back together.
    Linked,
    /// The link was closed; the session is still there.
    Detached,
    /// The session itself stopped, as the service confirmed.
    Ended,
}

impl Connection {
    /// The stable name this state crosses the wire under. Same contract as
    /// [`LabelField::name`]: the kernel's own word, exactly the string rendered
    /// today, one arm per variant and no default arm.
    ///
    /// `#[non_exhaustive]` on this enum binds callers outside the crate, not
    /// this match: a state restored later still has to be named here.
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Connection::Unlinked => "unlinked",
            Connection::Linked => "linked",
            Connection::Detached => "detached",
            Connection::Ended => "ended",
        }
    }
}

/// The latest activity sighting, and nothing else. Activity is not progress
/// towards completion and is never evidence of a result.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Activity {
    /// Nobody saw anything. Not "idle": nobody looked.
    #[default]
    Unobserved,
    /// Something moved, at this position in the observed sequence.
    Seen { at_index: usize },
    /// A link was up and nothing moved. Idleness, which proves nothing.
    Idle,
}

impl Activity {
    /// The stable name this sighting crosses the wire under. The index a
    /// `Seen` carries is a value, not a name, and travels separately as it
    /// does today.
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Activity::Unobserved => "unobserved",
            Activity::Seen { .. } => "seen",
            Activity::Idle => "idle",
        }
    }
}

/// The completion judgement, and nothing else.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum Completion {
    /// No result evidence. An idle session stays here forever, whatever its
    /// screen shows and however long it has been idle.
    #[default]
    NoResult,
    /// A result arrived, with the evidence that identifies it.
    Completed { evidence: ResultRef },
}

impl Completion {
    /// The stable name this judgement crosses the wire under. The evidence a
    /// `Completed` carries is a value and travels separately.
    #[must_use]
    pub fn name(&self) -> &'static str {
        match self {
            Completion::NoResult => "no_result",
            Completion::Completed { .. } => "completed",
        }
    }
}

/// Something the caller may do next. Possible, not permitted: C07 and the host
/// entry still gate every one of these.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum NextAction {
    OpenLink,
    Reconnect,
    ReadScreen,
    /// Type into the session: deliver, or submit what was delivered. One action
    /// for both parts, because both need the same thing — a live link.
    SendInput,
    Cancel,
    CloseLink,
    ReleaseOwnedLink,
    /// Confirm a stop the service already confirmed. Sends nothing.
    ConfirmStop,
}

impl NextAction {
    /// The stable name this action crosses the wire under.
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            NextAction::OpenLink => "open_link",
            NextAction::Reconnect => "reconnect",
            NextAction::ReadScreen => "read_screen",
            NextAction::SendInput => "send_input",
            NextAction::Cancel => "cancel",
            NextAction::CloseLink => "close_link",
            NextAction::ReleaseOwnedLink => "release_owned_link",
            NextAction::ConfirmStop => "confirm_stop",
        }
    }
}

/// Why something is not possible. A closed vocabulary that names a field or a
/// condition, never a label's value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Refusal {
    /// A harness-chosen label was not a label.
    LabelNotPermitted(LabelField),
    /// The observation or intent names another host than the approved one.
    ForeignHost,
    /// Same id, another generation: the session addressed no longer exists, so
    /// this is a remote action against somebody else's session.
    RemoteGeneration,
    /// A different session id altogether.
    ForeignSession,
    /// The intent belongs to another task or attempt.
    ForeignTask,
    /// The generation was not stated. Holds; never advances anything.
    GenerationUnstated,
    /// Ownership was not stated, so nothing may be released.
    OwnershipUnstated,
    /// The store was asked and has no create row for this attempt and this
    /// identity. Nothing may be released. Its own name, so "nobody looked" and
    /// "looked, and it is not yours" are never one answer.
    SessionNotOwned,
    /// The ownership evidence presented was observed for a *different*
    /// session. Not this session's authority, however honest the caller
    /// (link1).
    OwnershipForAnotherSession,
    /// There is no link to cancel through: nothing opened one, or none was ever
    /// observed. Ownership is not in question — it was validated first.
    NotLinked,
    /// The link was closed. The session is still there, so the way back is a
    /// reconnect; a cancel does not reach through a link this attempt let go.
    LinkDetached,
    /// A cancel was withdrawn by a hold on a live link. Only ever returned
    /// defensively: when a hold exists it is reported as itself.
    CancelHeld,
    /// The session is a controller, an ancestor or a user's own work.
    ProtectedSession,
    /// The observed sequence does not make sense in that order.
    OutOfOrder,
    /// The session already ended.
    AlreadyEnded,
    /// A result was reported for another attempt than the one asking.
    ResultForAnotherAttempt,
    /// Typing needs a link that is up. The link was released, so there is
    /// nothing to type into — a reconnect comes first.
    LinkReleasedForTyping,
    /// Nothing observed says the session stopped, so there is no stop to
    /// confirm. Distinct from [`Refusal::AlreadyEnded`], which is the opposite
    /// complaint.
    StopNotConfirmed,
    /// Nothing observed says a stop was ever **asked for**, so a confirmation
    /// has nothing to be a confirmation of (c6g, Wave23Review). Distinct from
    /// [`Refusal::StopNotConfirmed`]: that one is "the service has not
    /// answered"; this one is "nobody asked".
    StopNotRequested,
}

impl Refusal {
    /// The stable name this refusal crosses the wire under.
    ///
    /// `LabelNotPermitted` names itself and nothing more: which field was
    /// malformed is a value, and it travels beside this name through
    /// [`LabelField::name`], exactly as the entry renders it today. The label's
    /// own text is never part of either.
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Refusal::LabelNotPermitted(_) => "label_not_permitted",
            Refusal::ForeignHost => "foreign_host",
            Refusal::RemoteGeneration => "remote_generation",
            Refusal::ForeignSession => "foreign_session",
            Refusal::ForeignTask => "foreign_task",
            Refusal::GenerationUnstated => "generation_unstated",
            Refusal::OwnershipUnstated => "ownership_unstated",
            Refusal::SessionNotOwned => "session_not_owned",
            Refusal::OwnershipForAnotherSession => "ownership_for_another_session",
            Refusal::NotLinked => "not_linked",
            Refusal::LinkDetached => "link_detached",
            Refusal::CancelHeld => "cancel_held",
            Refusal::ProtectedSession => "protected_session",
            Refusal::OutOfOrder => "out_of_order",
            Refusal::AlreadyEnded => "already_ended",
            Refusal::ResultForAnotherAttempt => "result_for_another_attempt",
            Refusal::LinkReleasedForTyping => "link_released_for_typing",
            Refusal::StopNotConfirmed => "stop_not_confirmed",
            Refusal::StopNotRequested => "stop_not_requested",
        }
    }
}

/// What an answer stands on. Part of the answer, not advice beside it: an
/// action advertised or planned in the released state is advertised *under*
/// its condition, and a caller that ignores the condition is acting on
/// something this kernel did not say.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Condition {
    /// The link is up now, and these observations are about this session. The
    /// answer needs nothing further.
    LinkIsLive,
    /// The link was released. Nothing in this request proves the session still
    /// exists under this host and generation — only that it did when the link
    /// was up. The caller must re-identify both with the terminal service
    /// immediately before acting, and must abandon the action if either
    /// differs. (C06: input must never reach another session.)
    ConfirmHostAndGeneration,
    /// The session stopped, as the service confirmed. Nothing is reached into.
    SessionAlreadyStopped,
}

impl Condition {
    /// The stable name this condition crosses the wire under.
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Condition::LinkIsLive => "link_is_live",
            Condition::ConfirmHostAndGeneration => "confirm_host_and_generation",
            Condition::SessionAlreadyStopped => "session_already_stopped",
        }
    }
}

/// Whether an answer still needs something to happen elsewhere before the
/// session's state is settled. Modelled because one verb — confirming a stop —
/// sends nothing at all, and "it sent nothing" and "it is not settled" were
/// previously the same silence.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Settlement {
    /// The caller must ask the terminal service, and nothing is settled until
    /// the service answers.
    AwaitsService,
    /// Nothing is sent and nothing is awaited: the observations in hand settle
    /// it. Confirming a stop the service confirmed is exactly this.
    NothingToSend,
}

impl Settlement {
    /// The stable name this settlement crosses the wire under.
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Settlement::AwaitsService => "awaits_service",
            Settlement::NothingToSend => "nothing_to_send",
        }
    }
}

/// What the caller is asking about.
#[derive(Debug, Clone)]
pub struct LinkRequest {
    pub asker: AttemptRef,
    /// The host A04/C07 already approved, as a label.
    pub approved_host: String,
    /// The session as the caller currently addresses it.
    pub current: Target,
    pub ownership: Ownership,
    /// Everything the caller says it saw, oldest first.
    pub observations: Vec<Observation>,
}

/// The three answers, kept strictly apart, plus what may follow.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkView {
    pub connection: Connection,
    pub activity: Activity,
    pub completion: Completion,
    /// Observations that are **not** this session's: an earlier generation, a
    /// foreign host or id, or a generation nobody stated. Quarantined, never
    /// merged, and reported with the reason they were set aside.
    pub quarantined: Vec<(usize, Refusal)>,
    /// What is possible next, in a stable order.
    pub next: Vec<NextAction>,
    /// The condition each advertised action stands on, in the same order as
    /// `next` and with exactly one entry per action. An action is advertised
    /// *under* a condition, never bare.
    pub conditions: Vec<(NextAction, Condition)>,
    /// Holds that stopped the state advancing.
    pub holds: Vec<Refusal>,
    /// This attempt asked for a stop, and saw itself do it (c6g).
    ///
    /// A fact of its own rather than something read off `connection`: `Ended`
    /// says the service confirmed *a* stop, which is not the same as there
    /// having been one to confirm. `false` is "not observed" — the caller
    /// stated no such observation — and never "no stop happened".
    pub stop_requested: bool,
}

impl LinkView {
    /// Whether the session may be treated as finished. Only result evidence
    /// says so — never the connection state and never idleness.
    #[must_use]
    pub fn is_completed(&self) -> bool {
        matches!(self.completion, Completion::Completed { .. })
    }

    /// The condition one advertised action stands on. `None` means the action
    /// is not advertised at all — not that it is unconditional.
    #[must_use]
    pub fn condition_for(&self, action: NextAction) -> Option<Condition> {
        self.conditions
            .iter()
            .find(|(advertised, _)| *advertised == action)
            .map(|(_, condition)| *condition)
    }
}

fn check_labels(request: &LinkRequest) -> Option<Refusal> {
    let bad = |field| Some(Refusal::LabelNotPermitted(field));
    if !is_label(&request.asker.task) {
        return bad(LabelField::Task);
    }
    if !is_label(&request.asker.attempt) {
        return bad(LabelField::Attempt);
    }
    if !is_label(&request.approved_host) || !is_label(&request.current.host) {
        return bad(LabelField::Host);
    }
    if !is_label(&request.current.session_id) {
        return bad(LabelField::SessionId);
    }
    match &request.ownership {
        Ownership::OwnedBy { attempt, identity } => {
            if !is_label(&attempt.task) {
                return bad(LabelField::Owner);
            }
            if !is_label(&attempt.attempt) {
                return bad(LabelField::Owner);
            }
            // The identity the evidence is about is checked as a label too:
            // it is compared with the session being asked about, and an
            // unlabelled one would compare as something.
            if !is_label(&identity.host) {
                return bad(LabelField::Host);
            }
            if !is_label(&identity.session_id) {
                return bad(LabelField::SessionId);
            }
        }
        Ownership::Unstated | Ownership::NotOwned | Ownership::Protected => {}
    }
    for observation in &request.observations {
        if let Observation::ResultSeen { result, .. } = observation {
            if !is_label(&result.id) {
                return bad(LabelField::ResultId);
            }
            if !is_label(&result.attempt.task) || !is_label(&result.attempt.attempt) {
                return bad(LabelField::Owner);
            }
        }
        if let Some(target) = observation.target() {
            if !is_label(&target.host) {
                return bad(LabelField::Host);
            }
            if !is_label(&target.session_id) {
                return bad(LabelField::SessionId);
            }
        }
    }
    None
}

/// Whether one observation belongs to the session being asked about.
fn belongs(current: &Target, approved_host: &str, observation: &Observation) -> Option<Refusal> {
    let Some(target) = observation.target() else {
        return Some(Refusal::GenerationUnstated);
    };
    if target.host != approved_host || target.host != current.host {
        return Some(Refusal::ForeignHost);
    }
    if target.session_id != current.session_id {
        return Some(Refusal::ForeignSession);
    }
    if target.generation != current.generation {
        return Some(Refusal::RemoteGeneration);
    }
    None
}

/// Read one session's connection, activity and completion from what the caller
/// says it saw.
///
/// Pure: no I/O, no clock read, no spawn, no signal.
///
/// # Errors
/// Refuses the whole request when a label is not a label — nothing is judged
/// from a malformed request, and the offending value is never echoed.
pub fn observe(request: &LinkRequest) -> Result<LinkView, Refusal> {
    if let Some(refusal) = check_labels(request) {
        return Err(refusal);
    }

    let mut connection = Connection::Unlinked;
    // Not observed until the caller states it: no stop is assumed either way.
    let mut stop_requested = false;
    let mut activity = Activity::Unobserved;
    let mut completion = Completion::NoResult;
    let mut quarantined = Vec::new();
    let mut holds: BTreeSet<Refusal> = BTreeSet::new();

    for (index, observation) in request.observations.iter().enumerate() {
        // Anything that is not this exact session is set aside, with its reason.
        if let Some(reason) = belongs(&request.current, &request.approved_host, observation) {
            quarantined.push((index, reason));
            holds.insert(reason);
            continue;
        }
        if connection == Connection::Ended {
            // Nothing follows an ending: a later sighting is out of order and
            // reopens nothing.
            holds.insert(Refusal::AlreadyEnded);
            quarantined.push((index, Refusal::AlreadyEnded));
            continue;
        }
        match observation {
            Observation::LinkOpened { .. } => {
                connection = Connection::Linked;
                if activity == Activity::Unobserved {
                    // A link is up and nothing has moved: idle, which is not a
                    // judgement about the work.
                    activity = Activity::Idle;
                }
            }
            Observation::LinkClosed { .. } => {
                if connection == Connection::Unlinked {
                    holds.insert(Refusal::OutOfOrder);
                    quarantined.push((index, Refusal::OutOfOrder));
                    continue;
                }
                // The link closed; the session itself is untouched.
                connection = Connection::Detached;
            }
            Observation::ViewerClosed { .. } => {
                // A viewer closing is not the session ending, and not the link
                // closing either: nothing about the connection changes.
            }
            Observation::ActivitySeen { .. } => {
                if connection == Connection::Unlinked {
                    holds.insert(Refusal::OutOfOrder);
                    quarantined.push((index, Refusal::OutOfOrder));
                    continue;
                }
                activity = Activity::Seen { at_index: index };
            }
            Observation::ResultSeen { result, .. } => {
                // The same ordering rule as every other event: a result for a
                // session this attempt was never linked to is out of order. A
                // result is evidence about work seen over a link; with no link
                // ever opened there is nothing it can be evidence about, and
                // completing on it would let one unordered event finish a
                // session that was never started here.
                if connection == Connection::Unlinked {
                    holds.insert(Refusal::OutOfOrder);
                    quarantined.push((index, Refusal::OutOfOrder));
                    continue;
                }
                if result.attempt != request.asker {
                    // Another attempt's result is not this attempt's
                    // completion, however it reached this caller.
                    holds.insert(Refusal::ResultForAnotherAttempt);
                    quarantined.push((index, Refusal::ResultForAnotherAttempt));
                    continue;
                }
                completion = Completion::Completed {
                    evidence: result.clone(),
                };
            }
            Observation::StopRequested { .. } => stop_requested = true,
            Observation::StopConfirmed { .. } => connection = Connection::Ended,
            Observation::GenerationUnknown { .. } => {
                // `belongs` already set this aside as `GenerationUnstated`.
                holds.insert(Refusal::GenerationUnstated);
            }
        }
    }

    let next = next_actions(request, connection, stop_requested, &holds);
    let conditions = next
        .iter()
        .map(|action| (*action, condition_of(connection)))
        .collect();
    Ok(LinkView {
        connection,
        activity,
        completion,
        quarantined,
        next,
        conditions,
        holds: holds.into_iter().collect(),
        stop_requested,
    })
}

/// The first hold a view carries, in the stable order holds are collected in.
/// Used to answer *why* an action the view withdrew is not plannable, so the
/// gate and the advertisement never give different reasons.
fn first_hold(view: &LinkView) -> Option<Refusal> {
    view.holds.first().copied()
}

/// Why a cancel that was not advertised is refused.
///
/// Ownership is validated before this is ever reached, so "ownership unstated"
/// is never the answer here. A hold, when there is one, is the specific cause
/// and outranks the state. Otherwise the state is the cause, and each state
/// says so in its own words — no wildcard arm, so a state added later has to
/// be given a reason rather than inheriting someone else's.
fn cancel_refusal(view: &LinkView) -> Refusal {
    if let Some(hold) = first_hold(view) {
        return hold;
    }
    match view.connection {
        Connection::Unlinked => Refusal::NotLinked,
        Connection::Detached => Refusal::LinkDetached,
        // Reached earlier, in the gate above; kept true rather than merged.
        Connection::Ended => Refusal::AlreadyEnded,
        // Owned, linked and unheld advertises Cancel, so this gate did not
        // fire. A hold is the only thing that withdraws it on a live link.
        Connection::Linked => Refusal::CancelHeld,
    }
}

/// What may follow, given the connection state and the stated ownership.
///
/// Possible, not permitted: C07 and the host entry still gate every one.
fn next_actions(
    request: &LinkRequest,
    connection: Connection,
    stop_requested: bool,
    holds: &BTreeSet<Refusal>,
) -> Vec<NextAction> {
    let mut next = BTreeSet::new();
    let owned = matches!(
        &request.ownership,
        Ownership::OwnedBy { attempt, identity }
            if *attempt == request.asker && *identity == request.current
    );
    match connection {
        Connection::Unlinked => {
            next.insert(NextAction::OpenLink);
        }
        Connection::Linked => {
            next.insert(NextAction::ReadScreen);
            next.insert(NextAction::CloseLink);
            // Typing needs a link that is up, and nothing else does it.
            next.insert(NextAction::SendInput);
            if owned {
                next.insert(NextAction::Cancel);
            }
        }
        Connection::Detached => {
            // The session is still there: re-attach, never re-execute.
            next.insert(NextAction::Reconnect);
            // Closing a viewer or the link is not ending the session (C06), and
            // detaching does not delete it (D04): its screen is still readable
            // and the owner still ends what it made. Both stand on a fresh
            // identity check — see `condition_of`.
            next.insert(NextAction::ReadScreen);
            if owned {
                next.insert(NextAction::Cancel);
            }
            // `CloseLink` is deliberately absent: close is not offered twice.
        }
        Connection::Ended => {
            // Only a link this attempt owns is released. A protected or
            // unstated session is never a cleanup target.
            if owned {
                next.insert(NextAction::ReleaseOwnedLink);
                // The stop is already confirmed, so confirming it reaches into
                // nothing and sends nothing — but only a stop this attempt
                // actually asked for is a stop there is anything to confirm
                // (c6g). Withdrawn here as well as refused in `decide_intent`,
                // because what the view advertises is what is plannable and the
                // two may not disagree (c6f).
                if stop_requested {
                    next.insert(NextAction::ConfirmStop);
                }
            }
        }
    }
    if !holds.is_empty() {
        // A hold never adds to what is possible, and takes the actions that
        // reach into the session off the table.
        next.remove(&NextAction::Cancel);
        next.remove(&NextAction::SendInput);
    }
    next.into_iter().collect()
}

/// The condition the answers in one connection state stand on. One arm per
/// state, no wildcard: a state added later must say what its answers rest on.
/// It is a property of the state, not of the action — every way back into a
/// released session needs the same proof that it is still that session.
fn condition_of(connection: Connection) -> Condition {
    match connection {
        // Nothing is linked yet, so nothing is being reached into: opening a
        // link identifies the session as it goes.
        Connection::Unlinked | Connection::Linked => Condition::LinkIsLive,
        // The link was let go. These observations say the session existed under
        // this host and generation while the link was up, and nothing more, so
        // anything that reaches it again must prove that first.
        Connection::Detached => Condition::ConfirmHostAndGeneration,
        Connection::Ended => Condition::SessionAlreadyStopped,
    }
}

/// What a permitted intent amounts to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Planned {
    /// Re-attach to the existing session. Explicitly **not** a new execution,
    /// and it carries no command.
    ReattachExisting { target: Target },
    /// Ask the terminal service to stop the work. This kernel sends nothing.
    /// The condition is part of the answer: after a release the stop stands on
    /// re-identifying host and generation first.
    RequestStop {
        target: Target,
        condition: Condition,
    },
    /// Release this attempt's own link. Named so a caller cannot mistake it
    /// for stopping somebody's session.
    ReleaseOwnLink { target: Target },
    /// Type into the session: deliver text, or submit what was delivered. The
    /// text itself is the caller's and never passes through here.
    SendInput { target: Target, part: Typing },
    /// The stop is settled by the observations in hand. Nothing is sent, and
    /// this is not a second stop: it is the answer to "is it stopped".
    StopSettled { target: Target },
}

impl Planned {
    /// Whether this answer still awaits the terminal service. One arm per
    /// variant, no wildcard.
    #[must_use]
    pub fn settlement(&self) -> Settlement {
        match self {
            // Each of these is a request the service has yet to answer.
            Planned::ReattachExisting { .. }
            | Planned::RequestStop { .. }
            | Planned::SendInput { .. } => Settlement::AwaitsService,
            // Releasing this attempt's own link asks the service for nothing,
            // and a confirmed stop is already confirmed.
            Planned::ReleaseOwnLink { .. } | Planned::StopSettled { .. } => {
                Settlement::NothingToSend
            }
        }
    }
}

/// Decide one intent against the session as observed.
///
/// Pure. Nothing here contacts the terminal service: the answer is what the
/// caller may ask it for, and a refusal is final for this request.
///
/// # Errors
/// Refuses anything addressed to another host, another id, another generation,
/// another task or attempt, a protected session, or a session whose ownership
/// nobody stated. One task's input is never planned for another task's session.
pub fn decide_intent(request: &LinkRequest, intent: &Intent) -> Result<Planned, Refusal> {
    // The view is recomputed from this request's own observations. It is not a
    // parameter, because a parameter is an unauthenticated statement: a view
    // carrying `Linked` — stale, or computed for another link — used to pass
    // the ending guard and plan a stop against a session these observations say
    // has ended. There is now no way to supply one, so an intent can never be
    // allowed on a view computed for another link. `observe` is pure and cheap,
    // and recomputing is the only order in which the guard means anything.
    let view = observe(request)?;
    let target = intent.target();
    if !is_label(&target.host) {
        return Err(Refusal::LabelNotPermitted(LabelField::Host));
    }
    if !is_label(&target.session_id) {
        return Err(Refusal::LabelNotPermitted(LabelField::SessionId));
    }
    if target.host != request.approved_host || target.host != request.current.host {
        return Err(Refusal::ForeignHost);
    }
    if target.session_id != request.current.session_id {
        return Err(Refusal::ForeignSession);
    }
    // Same id, another generation: the session addressed no longer exists, so
    // this is a remote action against whatever took its place. Nothing is
    // planned for that session, or for this one.
    if target.generation != request.current.generation {
        return Err(Refusal::RemoteGeneration);
    }

    match &request.ownership {
        Ownership::Protected => return Err(Refusal::ProtectedSession),
        Ownership::Unstated => return Err(Refusal::OwnershipUnstated),
        Ownership::NotOwned => {
            return Err(unowned_refusal(&view, intent, Refusal::SessionNotOwned))
        }
        Ownership::OwnedBy { attempt, identity } => {
            // One task's intent is never carried into another task's session.
            if *attempt != request.asker {
                return Err(Refusal::ForeignTask);
            }
            // And one session's evidence is never carried into another
            // session. Checked here rather than trusted: the whole point of
            // link1 is that the kernel does not conclude ownership.
            if *identity != request.current {
                return Err(Refusal::OwnershipForAnotherSession);
            }
        }
    }

    match intent {
        Intent::Reconnect { target } => {
            if view.connection == Connection::Ended {
                return Err(Refusal::AlreadyEnded);
            }
            // Same rule as `Close` and `Cancel`: what `next_actions` withdrew
            // is not plannable. An `Unlinked` view advertises `OpenLink` and
            // not `Reconnect`, and re-attaching to a link nobody opened is a
            // plan for a link that does not exist — the kernel's own answer to
            // "what now" said to open one.
            if !view.next.contains(&NextAction::Reconnect) {
                return Err(Refusal::NotLinked);
            }
            Ok(Planned::ReattachExisting {
                target: target.clone(),
            })
        }
        Intent::Cancel { target } => {
            if view.connection == Connection::Ended {
                return Err(Refusal::AlreadyEnded);
            }
            // The gate and the advertisement are the same answer, by
            // construction: what `next_actions` withdrew is not plannable. A
            // hold of any kind withdraws Cancel, so the reason a caller is
            // given is the hold itself rather than a guess at which one mattered.
            if !view.next.contains(&NextAction::Cancel) {
                return Err(cancel_refusal(&view));
            }
            // The owner still ends what it made, released link or not — but the
            // answer says what it stands on, and after a release that is a
            // fresh identity check rather than this request's own history.
            Ok(Planned::RequestStop {
                target: target.clone(),
                condition: condition_of(view.connection),
            })
        }
        Intent::Close { target } => {
            // Close is not offered twice. What `next_actions` advertises is
            // what is plannable: a link already let go cannot be let go again,
            // and a link nobody opened cannot be closed.
            if !view.next.contains(&NextAction::CloseLink)
                && !view.next.contains(&NextAction::ReleaseOwnedLink)
            {
                return Err(close_refusal(&view));
            }
            Ok(Planned::ReleaseOwnLink {
                target: target.clone(),
            })
        }
        Intent::Type { target, part } => {
            // Typing needs a link that is up: there is no way to put input in
            // front of a session this attempt let go, and guessing would be
            // exactly the input-reaching-another-session C06 forbids.
            if !view.next.contains(&NextAction::SendInput) {
                return Err(typing_refusal(&view));
            }
            Ok(Planned::SendInput {
                target: target.clone(),
                part: *part,
            })
        }
        Intent::ConfirmStop { target } => {
            // Two facts, and both of them the caller's own observations: this
            // attempt asked the service to stop the session, and the service
            // confirmed a stop. c6g: `Ended` alone let a caller settle a stop
            // nobody ever requested, which made the confirmation stand in for
            // the act it is about. "Not observed" is not "did not happen" —
            // the answer is a refusal either way, never a settlement.
            // The service's answer is asked about first, so a state where
            // neither fact holds keeps the refusal it always had
            // (`StopNotConfirmed`); `StopNotRequested` is reserved for the case
            // that was wrong — a confirmation in hand for a stop nobody asked
            // for.
            if view.connection != Connection::Ended {
                return Err(Refusal::StopNotConfirmed);
            }
            if !view.stop_requested {
                return Err(Refusal::StopNotRequested);
            }
            Ok(Planned::StopSettled {
                target: target.clone(),
            })
        }
    }
}

/// Why a close that was not advertised is refused. One arm per state, no
/// wildcard. Ownership was validated before this is reached.
/// Which refusal a caller is told when its ownership evidence does not admit
/// the intent (**link2**, the join owner's question in `JoinLib20.md`).
///
/// Nothing here admits anything: every input that reached this function is
/// refused, and the ownership gate above decides *that*. What it decides is
/// *which* name, and the rule is: the most specific refusal the caller's **own
/// observations already entail**.
///
/// The join owner found two inputs where the honest name was buried. A submit
/// into a session this entry already stopped was told `session_not_owned` —
/// true of the store, because a stopped session shows no ownership any more,
/// and a false explanation: the session is over, and the caller is the one who
/// stopped it. A detach that never opened a link was told it does not own what
/// it never had.
///
/// Why this gives nothing away: both answers are read out of `view`, which is
/// built from the observations in this very request. A caller learns only what
/// it already said. Three things are deliberately *not* refined:
///
/// * [`Ownership::Protected`] — a protected session's state is not commented
///   on at all, whatever the caller claims about it.
/// * [`Ownership::Unstated`] — the boundary established nothing, so the honest
///   answer is that nothing is stated, not a claim about the link. Pinned
///   already by `a_protected_or_unstated_session_is_never_a_cleanup_target`,
///   and that expectation is untouched.
/// * [`Intent::ConfirmStop`] — the one intent an ended link does not refuse,
///   so `already_ended` would be a lie there.
/// * Any live or detached link (`Linked`, `Detached`), where the ownership is
///   the whole of the answer. That is the Wave26b attack — a caller claiming a
///   link it does not own — and it still answers `session_not_owned`.
fn unowned_refusal(view: &LinkView, intent: &Intent, unowned: Refusal) -> Refusal {
    if matches!(intent, Intent::ConfirmStop { .. }) {
        return unowned;
    }
    match view.connection {
        Connection::Ended => Refusal::AlreadyEnded,
        Connection::Unlinked => Refusal::NotLinked,
        Connection::Linked | Connection::Detached => unowned,
    }
}

fn close_refusal(view: &LinkView) -> Refusal {
    match view.connection {
        Connection::Unlinked => Refusal::NotLinked,
        // Already let go: this is the second close.
        Connection::Detached => Refusal::LinkDetached,
        // Ended advertises `ReleaseOwnedLink` for an owner, so only a
        // non-owner reaches here — and ownership was already validated, which
        // leaves an ended session nobody may release.
        Connection::Ended => Refusal::AlreadyEnded,
        // Linked advertises `CloseLink` unconditionally, so this gate did not
        // fire there.
        Connection::Linked => Refusal::NotLinked,
    }
}

/// Why typing that was not advertised is refused. A hold is reported as
/// itself; otherwise the state is the reason, one arm each.
fn typing_refusal(view: &LinkView) -> Refusal {
    if let Some(hold) = first_hold(view) {
        return hold;
    }
    match view.connection {
        Connection::Unlinked => Refusal::NotLinked,
        Connection::Detached => Refusal::LinkReleasedForTyping,
        Connection::Ended => Refusal::AlreadyEnded,
        // Linked and unheld advertises `SendInput`, so this gate did not fire.
        Connection::Linked => Refusal::NotLinked,
    }
}
