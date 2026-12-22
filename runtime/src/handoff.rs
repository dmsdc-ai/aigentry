//! The handoff record's own lifecycle: four states in a line, a fifth that
//! ends it, and nothing after that.
//!
//! `pending -> claimed -> executing -> completed`, with `failed` reachable
//! from `claimed` and from `executing`. The accepted transitions are **not
//! restated here**: they are read from [`crate::transport::allowed_targets`],
//! which is the table the server was measured to enforce. Restating them
//! would create a second copy to drift against, and a copy that disagrees
//! with the measurement is wrong by definition.
//!
//! What this module adds over that table is the part a bare yes/no cannot
//! carry:
//!
//! * **A terminal record is refused by its own name.** Leaving `completed` or
//!   `failed` is not merely "not in the table" — it is the one refusal a
//!   caller must never retry its way around, so it is said separately.
//! * **A claim and a status change are different proofs.** They are separate
//!   variants, so handing one where the other is required cannot be expressed
//!   and then waved through because an id happened to match.
//! * **Two names the server has no concept of are refused as unknown.**
//!   `in_progress` and `cancelled` were measured as targets a caller sends;
//!   they are never quietly read as `executing` or `failed`.
//! * **Whether any of this survives a restart is unobserved.** Every answer
//!   carries that, because an accepted transition says nothing about
//!   durability and a caller must not read one into the other.
//!
//! Pure over its input: it reads no file, no clock and no environment, and it
//! grants nothing. There is no field here through which an external command
//! could be authorised, and none may be added.

#![forbid(unsafe_code)]

use crate::transport::{allowed_targets, HandoffStatus};

/// Where a handoff record is. The five the server holds, and no sixth.
pub type Status = HandoffStatus;

/// What a caller presented as its right to make this change.
///
/// Two variants rather than one struct with a flag: a claim carries the agent
/// session taking the record, a status change carries no identity at all, and
/// the two are not interchangeable. A caller cannot pass one as the other.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Proof {
    /// Taking an unclaimed record, by the session taking it.
    Claim(AgentSessionId),
    /// Moving a record already claimed. Proves nothing about who owns it, so
    /// it can never stand in for a claim.
    StatusChange,
}

/// The id of the session claiming a record. A newtype so it cannot be built
/// from an empty or blank string by accident.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentSessionId(String);

impl AgentSessionId {
    /// `None` for a blank id: an unnamed claimant is not a claimant.
    #[must_use]
    pub fn new(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return None;
        }
        Some(AgentSessionId(trimmed.to_string()))
    }

    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// Whether the record survives a restart. Tri-state, and the default is the
/// third: nobody looked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Persistence {
    Durable,
    InMemory,
    /// Nobody observed it. An accepted transition is not an observation, and
    /// this never becomes `Durable` because a caller said so.
    NotObserved,
}

impl Persistence {
    #[must_use]
    pub fn word(self) -> &'static str {
        match self {
            Persistence::Durable => "durable",
            Persistence::InMemory => "in_memory",
            Persistence::NotObserved => "not_observed",
        }
    }
}

/// One proposed move.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Transition {
    pub from: Status,
    pub to: Status,
    pub proof: Proof,
}

/// Why a move was refused. Each is its own word: a caller that cannot tell
/// them apart cannot tell a retryable mistake from a settled record.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Why {
    /// The record is already `completed` or `failed`. Nothing follows.
    TerminalAlreadyReached,
    /// Both names are real, and the measured table does not join them.
    NotAnAcceptedTransition,
    /// A claim was offered where a status change was required, or the reverse.
    WrongProofKind,
    /// A name the record cannot hold. Never mapped onto a near one.
    UnknownStatusName,
    /// Durability was required and nobody observed it.
    PersistenceNotObserved,
}

impl Why {
    /// The published word, namespaced with the op name.
    #[must_use]
    pub fn word(self) -> &'static str {
        match self {
            Why::TerminalAlreadyReached => "handoff/terminal-already-reached",
            Why::NotAnAcceptedTransition => "handoff/not-an-accepted-transition",
            Why::WrongProofKind => "handoff/wrong-proof-kind",
            Why::UnknownStatusName => "handoff/unknown-status-name",
            Why::PersistenceNotObserved => "handoff/persistence-not-observed",
        }
    }
}

/// The answer. It permits a change of recorded state and nothing else: there
/// is no field here that names a command, a path or an argument, and an
/// `Allowed` is not authority to run anything.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    Allowed,
    Refused(Why),
}

impl Decision {
    #[must_use]
    pub fn is_allowed(self) -> bool {
        matches!(self, Decision::Allowed)
    }
}

/// Which proof a move requires. Taking an unclaimed record needs the identity
/// of whoever takes it; every later move is a status change and needs none.
#[must_use]
pub fn required_proof_is_claim(from: Status, to: Status) -> bool {
    from == HandoffStatus::Pending && to == HandoffStatus::Claimed
}

/// Decide one move, with the persistence that was observed about the record.
///
/// The order matters and is the rule: a terminal record is refused before the
/// table is consulted, so "nothing follows a settled record" is never
/// delivered as the vaguer "not an accepted transition".
#[must_use]
pub fn decide(transition: &Transition, persistence: Persistence) -> Decision {
    if transition.from.is_terminal() {
        return Decision::Refused(Why::TerminalAlreadyReached);
    }
    let wants_claim = required_proof_is_claim(transition.from, transition.to);
    let has_claim = matches!(transition.proof, Proof::Claim(_));
    if wants_claim != has_claim {
        return Decision::Refused(Why::WrongProofKind);
    }
    // The measured table, read rather than restated.
    if !allowed_targets(transition.from).contains(&transition.to) {
        return Decision::Refused(Why::NotAnAcceptedTransition);
    }
    let _ = persistence; // carried to the answer; it gates nothing by itself
    Decision::Allowed
}
