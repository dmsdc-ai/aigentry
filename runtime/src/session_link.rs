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
    /// Created by this attempt, as the caller states it.
    OwnedBy(AttemptRef),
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

/// What the caller wants to do next.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Intent {
    /// Re-attach to the existing session. Never a new execution.
    Reconnect { target: Target },
    /// Stop the work in the session.
    Cancel { target: Target },
    /// Close this attempt's link and release only what it owns.
    Close { target: Target },
}

impl Intent {
    #[must_use]
    pub fn target(&self) -> &Target {
        match self {
            Self::Reconnect { target } | Self::Cancel { target } | Self::Close { target } => target,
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
    Cancel,
    CloseLink,
    ReleaseOwnedLink,
}

impl NextAction {
    /// The stable name this action crosses the wire under.
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            NextAction::OpenLink => "open_link",
            NextAction::Reconnect => "reconnect",
            NextAction::ReadScreen => "read_screen",
            NextAction::Cancel => "cancel",
            NextAction::CloseLink => "close_link",
            NextAction::ReleaseOwnedLink => "release_owned_link",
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
            Refusal::NotLinked => "not_linked",
            Refusal::LinkDetached => "link_detached",
            Refusal::CancelHeld => "cancel_held",
            Refusal::ProtectedSession => "protected_session",
            Refusal::OutOfOrder => "out_of_order",
            Refusal::AlreadyEnded => "already_ended",
            Refusal::ResultForAnotherAttempt => "result_for_another_attempt",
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
    /// Holds that stopped the state advancing.
    pub holds: Vec<Refusal>,
}

impl LinkView {
    /// Whether the session may be treated as finished. Only result evidence
    /// says so — never the connection state and never idleness.
    #[must_use]
    pub fn is_completed(&self) -> bool {
        matches!(self.completion, Completion::Completed { .. })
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
        Ownership::OwnedBy(owner) => {
            if !is_label(&owner.task) {
                return bad(LabelField::Owner);
            }
            if !is_label(&owner.attempt) {
                return bad(LabelField::Owner);
            }
        }
        Ownership::Unstated | Ownership::Protected => {}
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
            Observation::StopConfirmed { .. } => connection = Connection::Ended,
            Observation::GenerationUnknown { .. } => {
                // `belongs` already set this aside as `GenerationUnstated`.
                holds.insert(Refusal::GenerationUnstated);
            }
        }
    }

    let next = next_actions(request, connection, &holds);
    Ok(LinkView {
        connection,
        activity,
        completion,
        quarantined,
        next,
        holds: holds.into_iter().collect(),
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
    holds: &BTreeSet<Refusal>,
) -> Vec<NextAction> {
    let mut next = BTreeSet::new();
    let owned = matches!(&request.ownership, Ownership::OwnedBy(owner) if *owner == request.asker);
    match connection {
        Connection::Unlinked => {
            next.insert(NextAction::OpenLink);
        }
        Connection::Linked => {
            next.insert(NextAction::ReadScreen);
            next.insert(NextAction::CloseLink);
            if owned {
                next.insert(NextAction::Cancel);
            }
        }
        Connection::Detached => {
            // The session is still there: re-attach, never re-execute.
            next.insert(NextAction::Reconnect);
        }
        Connection::Ended => {
            // Only a link this attempt owns is released. A protected or
            // unstated session is never a cleanup target.
            if owned {
                next.insert(NextAction::ReleaseOwnedLink);
            }
        }
    }
    if !holds.is_empty() {
        // A hold never adds to what is possible, and takes the one action that
        // reaches into the session off the table.
        next.remove(&NextAction::Cancel);
    }
    next.into_iter().collect()
}

/// What a permitted intent amounts to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Planned {
    /// Re-attach to the existing session. Explicitly **not** a new execution,
    /// and it carries no command.
    ReattachExisting { target: Target },
    /// Ask the terminal service to stop the work. This kernel sends nothing.
    RequestStop { target: Target },
    /// Release this attempt's own link. Named so a caller cannot mistake it
    /// for stopping somebody's session.
    ReleaseOwnLink { target: Target },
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
        Ownership::OwnedBy(owner) => {
            // One task's intent is never carried into another task's session.
            if *owner != request.asker {
                return Err(Refusal::ForeignTask);
            }
        }
    }

    match intent {
        Intent::Reconnect { target } => {
            if view.connection == Connection::Ended {
                return Err(Refusal::AlreadyEnded);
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
            Ok(Planned::RequestStop {
                target: target.clone(),
            })
        }
        Intent::Close { target } => Ok(Planned::ReleaseOwnLink {
            target: target.clone(),
        }),
    }
}
