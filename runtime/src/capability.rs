//! What a named target can actually do, per action: **supported**,
//! **unsupported**, or **unconfirmed** — three answers, never two.
//!
//! This kernel contacts nothing. Every fact reaches it as [`Observed`], put
//! there by whoever did the probing, so "no daemon is started while asking"
//! and "nothing outside the named target is contacted" are properties of the
//! shape rather than promises in a comment: there is no host here, no port, no
//! socket and no filesystem.
//!
//! Two rules decide the whole of it.
//!
//! - A **CLI version is not evidence about the peer.** It says what this side
//!   has. It is [`Why::CliVersionOnly`], an *unconfirmed*, and no branch can
//!   turn it into support — which is why it is a variant and not a remark.
//! - An **interrupted response is unconfirmed, never unsupported.** Declaring
//!   a peer incapable because a connection broke is a claim about the peer
//!   drawn from a fact about the wire.
//!
//! Every decided answer carries the observation that produced it, so a
//! [`Support::Supported`] without a ground cannot be constructed.

#![forbid(unsafe_code)]

use crate::resume_plan::Observed;

/// An action a peer may or may not be able to perform. Names the kernel knows;
/// anything else stays [`Action::Unknown`] and is never mapped onto one of
/// these.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    Inject,
    List,
    Attach,
    Send,
    /// A name this kernel does not know, carried verbatim. It is reported as
    /// unknown; guessing which known action a caller "meant" would be the
    /// kernel inventing a fact nobody observed.
    Unknown(String),
}

impl Action {
    /// The name as it crosses the boundary. An unknown action keeps the exact
    /// string it arrived as.
    #[must_use]
    pub fn name(&self) -> &str {
        match self {
            Action::Inject => "inject",
            Action::List => "list",
            Action::Attach => "attach",
            Action::Send => "send",
            Action::Unknown(word) => word,
        }
    }

    /// Read a name. Unrecognised is not an error and not a near-match.
    #[must_use]
    pub fn parse(word: &str) -> Action {
        match word {
            "inject" => Action::Inject,
            "list" => Action::List,
            "attach" => Action::Attach,
            "send" => Action::Send,
            other => Action::Unknown(other.to_string()),
        }
    }

    /// Whether this kernel knows the name at all.
    #[must_use]
    pub fn is_known(&self) -> bool {
        !matches!(self, Action::Unknown(_))
    }
}

/// Why an action could not be decided. Each one is a different absence, and
/// none of them is a statement about what the peer can do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Why {
    /// Nobody looked at all.
    NotProbed,
    /// The answer started and stopped. A broken wire is not a verdict.
    ResponseInterrupted,
    /// The server generation moved, so what was read describes a server that
    /// is no longer the one being asked about. The judgement must be made
    /// again.
    GenerationChanged,
    /// The connection was had, but its meta was never observed.
    MetaNotObserved,
    /// All that was observed is this side's own CLI version, which says
    /// nothing about the peer.
    CliVersionOnly,
}

impl Why {
    #[must_use]
    pub fn name(&self) -> &'static str {
        match self {
            Why::NotProbed => "not_probed",
            Why::ResponseInterrupted => "response_interrupted",
            Why::GenerationChanged => "generation_changed",
            Why::MetaNotObserved => "meta_not_observed",
            Why::CliVersionOnly => "cli_version_only",
        }
    }
}

/// Which observation produced an answer. A decided answer always has one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ground {
    /// The meta of an approved connection — the only thing that can decide.
    Meta,
    /// No observation decided it; the answer says why instead.
    None,
}

impl Ground {
    #[must_use]
    pub fn name(&self) -> &'static str {
        match self {
            Ground::Meta => "meta",
            Ground::None => "none",
        }
    }
}

/// The three answers. `Unsupported` is reachable only from a meta that was
/// observed and did not list the action.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Support {
    Supported,
    Unsupported,
    Unconfirmed(Why),
}

/// What a peer's meta said. The action list is the peer's own claim, carried
/// as the peer's claim: this kernel adds no endorsement to it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MetaCapabilities {
    /// The generation the meta itself reported, so a move can be detected.
    pub generation: Observed<u64>,
    /// The actions the peer listed, verbatim.
    pub actions: Vec<String>,
}

/// Everything observed about one named target, by somebody else.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Evidence {
    /// This side's own CLI version. Never evidence about the peer.
    pub cli_version: Observed<String>,
    pub daemon_id: Observed<String>,
    pub meta: Observed<MetaCapabilities>,
    /// The generation read alongside the meta.
    pub generation: Observed<u64>,
    /// The read stopped part-way. Observed by the prober, not inferred here.
    pub interrupted: bool,
    /// A second meta observation that disagrees with the first. Two readings
    /// that differ are not resolved by preferring the newer one.
    pub meta_conflict: bool,
}

/// One action and what can be said about it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Row {
    pub action: Action,
    pub support: Support,
    pub ground: Ground,
}

/// The answer: one row per action asked about, in the order they were asked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Answer {
    pub per_action: Vec<Row>,
    /// Whether the judgement has to be made again — true exactly when the
    /// generation moved under the observation.
    pub judge_again: bool,
}

/// The one reason that withholds every action's answer, if there is one. The
/// order is the order in which a doubt destroys the value of what follows: a
/// generation that moved makes the meta describe another server, an
/// interrupted read makes it incomplete, and only then does its absence
/// matter.
fn withheld(evidence: &Evidence) -> Option<Why> {
    if generation_moved(evidence) {
        return Some(Why::GenerationChanged);
    }
    if evidence.interrupted {
        return Some(Why::ResponseInterrupted);
    }
    if evidence.meta_conflict {
        // Two readings that disagree are two readings, not a later one.
        return Some(Why::MetaNotObserved);
    }
    if matches!(evidence.meta, Observed::Present(_)) {
        return None;
    }
    // No meta. What is left decides which absence this is, and none of the
    // three is a reason to say anything about the peer.
    if matches!(evidence.cli_version, Observed::Present(_)) {
        return Some(Why::CliVersionOnly);
    }
    if matches!(evidence.daemon_id, Observed::Present(_))
        || matches!(evidence.meta, Observed::Absent)
    {
        return Some(Why::MetaNotObserved);
    }
    Some(Why::NotProbed)
}

/// Did the generation move between the two observations? Only two *present*
/// readings can disagree; an absent one is not a move.
fn generation_moved(evidence: &Evidence) -> bool {
    let meta_generation = match &evidence.meta {
        Observed::Present(meta) => &meta.generation,
        _ => return false,
    };
    match (meta_generation, &evidence.generation) {
        (Observed::Present(one), Observed::Present(two)) => one != two,
        _ => false,
    }
}

/// Decide each action. Same evidence, same answer; nothing is read, nothing is
/// contacted, nothing is started.
#[must_use]
pub fn decide(evidence: &Evidence, asked: &[Action]) -> Answer {
    let held = withheld(evidence);
    let per_action = asked
        .iter()
        .map(|action| match &held {
            // Every action is withheld for the same reason, and the reason is
            // named rather than flattened into "unknown".
            Some(why) => Row {
                action: action.clone(),
                support: Support::Unconfirmed(*why),
                ground: Ground::None,
            },
            None => decided(evidence, action),
        })
        .collect();
    Answer {
        per_action,
        judge_again: held == Some(Why::GenerationChanged),
    }
}

/// One action against an observed meta — the only path to a decided answer,
/// and the only path to `Unsupported`.
fn decided(evidence: &Evidence, action: &Action) -> Row {
    let Observed::Present(meta) = &evidence.meta else {
        // Unreachable while `withheld` returns None only for a present meta;
        // written as an unconfirmed rather than a panic, because a kernel that
        // cannot decide says so.
        return Row {
            action: action.clone(),
            support: Support::Unconfirmed(Why::MetaNotObserved),
            ground: Ground::None,
        };
    };
    if !action.is_known() {
        // An action nobody here knows is reported as unknown. The meta may
        // even list the string; that still does not make it one of ours.
        return Row {
            action: action.clone(),
            support: Support::Unconfirmed(Why::MetaNotObserved),
            ground: Ground::None,
        };
    }
    let listed = meta.actions.iter().any(|name| name == action.name());
    Row {
        action: action.clone(),
        support: if listed {
            Support::Supported
        } else {
            Support::Unsupported
        },
        ground: Ground::Meta,
    }
}
