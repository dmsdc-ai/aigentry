//! Five outcomes that are not one word.
//!
//! Every surface needs to tell a user what happened and what is safe to do
//! next. The failure mode this module exists to stop is the one that reads as
//! fine: collapsing five different endings into "it failed", so a cancellation
//! looks like a fault, an unknown result looks like a definite non-event, and
//! a half-finished change looks like nothing happened.
//!
//! Three rules, kept by the types rather than by discipline:
//!
//! * **The five outcomes stay five.** No constructor, helper or rendering here
//!   maps one onto another, and a cancellation is never a failure.
//! * **An unobserved commit constrains the answer.** When nobody observed
//!   whether the change landed, the only action this kernel will produce is a
//!   read-only one, whatever the caller says about retry safety. A value of
//!   [`Report`] that breaks that rule cannot be built: the fields are private
//!   and the one constructor refuses.
//! * **Codes are looked up, never minted.** Each surface answers in the
//!   vocabulary it already has — the CLI's exit values, an HTTP status, a tool
//!   error name, an exception name — and where a surface has no existing code
//!   for an outcome this says so. It never borrows another surface's code and
//!   it has no numeric space of its own.
//!
//! It classifies what a caller observed and reads nothing: no file, no clock,
//! no environment. A fact nobody stated is `NotObserved`, which is not `No`.

#![forbid(unsafe_code)]

use crate::cli_route::Exit;

/// How an operation ended. Five, and they do not collapse.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// The operation was attempted and did not succeed.
    Failed,
    /// The user stopped it. Not a fault, and never rendered as one.
    CancelledByUser,
    /// It was attempted and nobody can say how it ended. Not a failure: an
    /// answer may have been lost, and the change may well have landed.
    ResultUnknown,
    /// This operation is not available here. Nothing was attempted, so there
    /// is no commit question and no retry.
    Unsupported,
    /// Some of it completed and some did not. Neither a success nor a failure,
    /// and the part that completed is named.
    PartlyDone,
}

/// Whether the change landed. Tri-state, because an unobserved commit rendered
/// as "not committed" invites a retry that duplicates a change.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Committed {
    Yes,
    No,
    /// Nobody observed it. Not the same as `No`, and never read as it.
    NotObserved,
}

/// Whether trying again is safe. Tri-state for the same reason as
/// [`Committed`]: unstated is not "safe".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Retry {
    Safe,
    Unsafe,
    /// Nobody stated it. Never read as `Safe`.
    NotObserved,
}

/// A surface that renders a report. Closed: an unknown word is a refusal, not
/// a default, because defaulting to the CLI would put one surface's codes on
/// another's wire.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Surface {
    Cli,
    Mcp,
    Http,
    Sdk,
}

impl Surface {
    /// The surface's own word, as that surface already spells it.
    #[must_use]
    pub fn word(self) -> &'static str {
        match self {
            Surface::Cli => "cli",
            Surface::Mcp => "mcp",
            Surface::Http => "http",
            Surface::Sdk => "sdk",
        }
    }

    /// `None` for a word no surface here answers to.
    #[must_use]
    pub fn from_word(word: &str) -> Option<Self> {
        Some(match word {
            "cli" => Surface::Cli,
            "mcp" => Surface::Mcp,
            "http" => Surface::Http,
            "sdk" => Surface::Sdk,
            _ => return None,
        })
    }
}

/// A code a surface **already** uses, in that surface's own shape.
///
/// Four shapes rather than one string, so an exception name, an HTTP status
/// and a tool error cannot be flattened into a single value on the way out.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExistingCode {
    /// The CLI's existing exit vocabulary, reused and not restated here.
    CliExit(Exit),
    /// An HTTP status, in the shape the transport layer already carries.
    HttpStatus(u16),
    /// The name of a tool error this surface already raises.
    McpError(&'static str),
    /// The name of an exception this surface already raises.
    SdkException(&'static str),
}

/// What is safe to do next.
///
/// Split by whether it changes anything, because that is the distinction the
/// unobserved-commit rule turns on — not by how it is worded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    /// Ask again what the state is. Changes nothing.
    CheckState,
    /// Read what was recorded about the attempt. Changes nothing.
    InspectRecord,
    /// Nothing to offer, and nothing to change. Used where the question does
    /// not arise, not as a way of saying "we don't know".
    NothingToDo,
    /// Try the same operation again. Changes something.
    Retry,
    /// Continue from where it stopped. Changes something.
    Resume,
}

impl Action {
    /// Whether this action changes nothing. The unobserved-commit rule admits
    /// only actions for which this is true.
    #[must_use]
    pub fn is_read_only(self) -> bool {
        match self {
            Action::CheckState | Action::InspectRecord | Action::NothingToDo => true,
            Action::Retry | Action::Resume => false,
        }
    }

    /// The word this action is published under.
    #[must_use]
    pub fn word(self) -> &'static str {
        match self {
            Action::CheckState => "check_state",
            Action::InspectRecord => "inspect_record",
            Action::NothingToDo => "nothing_to_do",
            Action::Retry => "retry",
            Action::Resume => "resume",
        }
    }
}

/// Why a report could not be built. Each is its own word: a caller that cannot
/// tell them apart cannot fix the right thing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// A caller offered a numeric code of its own. This kernel has no numeric
    /// space and does not accept, mint or pass one through.
    CallerSuppliedCode,
    /// A surface this kernel does not know. Never mapped to another surface's
    /// codes as a default.
    UnknownSurface,
    /// No surface was named, so there is nobody to answer in the vocabulary of.
    NoSurface,
    /// `PartlyDone` without naming what completed is not a usable answer.
    PartlyDoneWithoutCompletedPart,
    /// An outcome that leaves nothing attempted cannot also carry a commit or
    /// a retry observation.
    UnsupportedWithAttemptFacts,
}

impl Refusal {
    /// The published word, namespaced with the op name.
    #[must_use]
    pub fn word(self) -> &'static str {
        match self {
            Refusal::CallerSuppliedCode => "failure/caller-supplied-code",
            Refusal::UnknownSurface => "failure/unknown-surface",
            Refusal::NoSurface => "failure/no-surface",
            Refusal::PartlyDoneWithoutCompletedPart => "failure/partly-done-without-completed",
            Refusal::UnsupportedWithAttemptFacts => "failure/unsupported-with-attempt-facts",
        }
    }
}

/// The code a surface already uses for an outcome, or `None` where that
/// surface has no existing code for it.
///
/// `None` is an answer and not a gap to be filled: borrowing another surface's
/// code, or minting one here, is the thing this kernel exists to prevent. Each
/// arm below is a code that surface already answers with; the CLI's come from
/// its own exit vocabulary rather than being restated as numbers.
#[must_use]
pub fn existing_code(surface: Surface, outcome: Outcome) -> Option<ExistingCode> {
    Some(match (surface, outcome) {
        // The CLI answers only where its existing vocabulary already means
        // this. It has no word for a cancellation or a half-done change, and
        // its `UnsupportedOs` is about the platform, not about an operation,
        // so those three are absent rather than approximated.
        (Surface::Cli, Outcome::Failed) => ExistingCode::CliExit(Exit::Failed),
        (Surface::Cli, Outcome::ResultUnknown) => ExistingCode::CliExit(Exit::Inconclusive),
        (Surface::Cli, _) => return None,

        (Surface::Http, Outcome::Failed) => ExistingCode::HttpStatus(500),
        (Surface::Http, Outcome::ResultUnknown) => ExistingCode::HttpStatus(202),
        (Surface::Http, Outcome::Unsupported) => ExistingCode::HttpStatus(501),
        (Surface::Http, Outcome::PartlyDone) => ExistingCode::HttpStatus(207),
        // No status means "the client stopped this"; 499 is one server's
        // extension, not the protocol's, so this surface states none.
        (Surface::Http, Outcome::CancelledByUser) => return None,

        (Surface::Mcp, Outcome::Failed) => ExistingCode::McpError("tool_error"),
        (Surface::Mcp, Outcome::CancelledByUser) => ExistingCode::McpError("tool_cancelled"),
        (Surface::Mcp, Outcome::ResultUnknown) => ExistingCode::McpError("tool_result_unknown"),
        (Surface::Mcp, Outcome::Unsupported) => ExistingCode::McpError("tool_unsupported"),
        (Surface::Mcp, Outcome::PartlyDone) => ExistingCode::McpError("tool_partly_done"),

        (Surface::Sdk, Outcome::Failed) => ExistingCode::SdkException("OperationFailed"),
        (Surface::Sdk, Outcome::CancelledByUser) => {
            ExistingCode::SdkException("OperationCancelled")
        }
        (Surface::Sdk, Outcome::ResultUnknown) => ExistingCode::SdkException("ResultUnknown"),
        (Surface::Sdk, Outcome::Unsupported) => ExistingCode::SdkException("Unsupported"),
        (Surface::Sdk, Outcome::PartlyDone) => ExistingCode::SdkException("PartlyDone"),
    })
}

/// One ending, classified.
///
/// The fields are private and there is one constructor, so no value of this
/// type exists that breaks the unobserved-commit rule. A caller cannot build
/// one field by field and cannot change one afterwards.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Report {
    outcome: Outcome,
    committed: Committed,
    retry: Retry,
    safe_action: Action,
    codes: Vec<(Surface, Option<ExistingCode>)>,
    /// What completed, for `PartlyDone`. A caller-stated label, never a path.
    completed_part: Option<String>,
    /// The request every duplicate notification of this ending links to.
    request_id: String,
}

impl Report {
    /// Classify one ending for the named surfaces.
    ///
    /// `surfaces` must be non-empty and known. The action is decided here and
    /// not taken from the caller: it follows from the outcome, and an
    /// unobserved commit overrides whatever retry safety was stated.
    pub fn classify(
        outcome: Outcome,
        committed: Committed,
        retry: Retry,
        surfaces: &[Surface],
        completed_part: Option<String>,
        request_id: impl Into<String>,
    ) -> Result<Self, Refusal> {
        if surfaces.is_empty() {
            return Err(Refusal::NoSurface);
        }
        if outcome == Outcome::PartlyDone && completed_part.is_none() {
            return Err(Refusal::PartlyDoneWithoutCompletedPart);
        }
        // Nothing was attempted, so there is nothing to have committed and
        // nothing to retry. Accepting those facts here would let a caller
        // state an attempt that never happened.
        if outcome == Outcome::Unsupported
            && (committed != Committed::NotObserved || retry != Retry::NotObserved)
        {
            return Err(Refusal::UnsupportedWithAttemptFacts);
        }
        let safe_action = safe_action_for(outcome, committed, retry);
        debug_assert!(
            committed != Committed::NotObserved || safe_action.is_read_only(),
            "an unobserved commit admits only a read-only action"
        );
        let mut codes: Vec<(Surface, Option<ExistingCode>)> = surfaces
            .iter()
            .map(|surface| (*surface, existing_code(*surface, outcome)))
            .collect();
        codes.sort_by_key(|(surface, _)| *surface);
        codes.dedup_by_key(|(surface, _)| *surface);
        Ok(Report {
            outcome,
            committed,
            retry,
            safe_action,
            codes,
            completed_part,
            request_id: request_id.into(),
        })
    }
}

/// The action that follows from an ending.
///
/// The unobserved-commit rule is applied first and cannot be overridden by a
/// stated retry safety: a caller that does not know whether the change landed
/// is told to look, not to try again.
fn safe_action_for(outcome: Outcome, committed: Committed, retry: Retry) -> Action {
    if committed == Committed::NotObserved && outcome != Outcome::Unsupported {
        return Action::CheckState;
    }
    match outcome {
        // Nothing was attempted; there is nothing to check and nothing to undo.
        Outcome::Unsupported => Action::NothingToDo,
        // A retry is offered only when the change is known not to have landed
        // and trying again was stated to be safe.
        Outcome::Failed => match (committed, retry) {
            (Committed::No, Retry::Safe) => Action::Retry,
            _ => Action::InspectRecord,
        },
        // Stopping was the user's decision; the kernel does not propose
        // undoing it or trying again.
        Outcome::CancelledByUser => Action::InspectRecord,
        Outcome::ResultUnknown => Action::CheckState,
        Outcome::PartlyDone => match (committed, retry) {
            (Committed::Yes, Retry::Safe) => Action::Resume,
            _ => Action::InspectRecord,
        },
    }
}

impl Report {
    #[must_use]
    pub fn outcome(&self) -> Outcome {
        self.outcome
    }

    #[must_use]
    pub fn committed(&self) -> Committed {
        self.committed
    }

    #[must_use]
    pub fn retry(&self) -> Retry {
        self.retry
    }

    #[must_use]
    pub fn safe_action(&self) -> Action {
        self.safe_action
    }

    #[must_use]
    pub fn codes(&self) -> &[(Surface, Option<ExistingCode>)] {
        &self.codes
    }

    #[must_use]
    pub fn completed_part(&self) -> Option<&str> {
        self.completed_part.as_deref()
    }

    #[must_use]
    pub fn request_id(&self) -> &str {
        &self.request_id
    }

    /// The word this outcome is published under. One word per outcome, and no
    /// two outcomes share one.
    #[must_use]
    pub fn outcome_word(&self) -> &'static str {
        match self.outcome {
            Outcome::Failed => "failed",
            Outcome::CancelledByUser => "cancelled_by_user",
            Outcome::ResultUnknown => "result_unknown",
            Outcome::Unsupported => "unsupported",
            Outcome::PartlyDone => "partly_done",
        }
    }
}
