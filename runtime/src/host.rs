//! W5 · The in-process embedder entry (C05 · D02).
//!
//! What this is for: an in-process, **trusted** Rust embedder needs a reachable
//! typed way to run one attempt's provider dispatch and one attempt's session
//! creation through the real [`crate::provider::DurableProviderRun`] and
//! [`crate::session_client::DurableSessionClient`], over a real
//! [`crate::attempt_store::Journal`] and a real
//! [`crate::policy::StrictScope`] — not a caller-side re-implementation that
//! merely asserts it would have been refused.
//!
//! What it is not: it opens no wire op, adds no user-visible flag, starts no
//! process, contacts no host and touches no live session. Every outward edge is
//! a port the embedder implements, and in this tree the only implementations
//! are the offline synthetic ones in the integration test.
//!
//! The authority model, in one place:
//!
//! * [`Allowance`] is the whole authority. It is built once, by the embedding
//!   process, and consumed by value — there is no setter, no interior
//!   mutability and no field that a later call can replace.
//! * Every identifier an action is taken under — provider, host, operation,
//!   task, role, sid, attempt, and the session's target, command, args and cwd
//!   — comes from that allowance. The per-call arguments carry *content*
//!   (a prompt), never authority.
//! * Authorization happens before anything is attempted, in the durable types
//!   themselves, and a receipt is produced only on a validated completion.
//! * Anything the allowance does not name, and any operation it does not
//!   declare, is denied. There is no fallback and no widening path.
//!
//! Visibility: the mirrors below exist because `provider` and `session_client`
//! are private modules and stay private. Nothing in this file widens them, and
//! nothing re-exports their types.

use std::collections::BTreeSet;

use crate::policy::{
    Action, Capability, ConsentKey, ConsentState, Decision, EnforcementBootstrap, Grant, Lifetime,
    Platform, PolicyEngine, Scope, VerifierId,
};

/// Which single operation an allowance authorises.
///
/// One allowance names one operation. A handle built for a provider dispatch
/// cannot create a session and vice versa: the check is an equality test
/// against this field, made before any state is touched (C07: 지원되지 않는
/// 경계는 차단한다).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Operation {
    /// C05 — dispatch one request to one provider, once.
    ProviderDispatch,
    /// D02 — create one session with exactly one id, once.
    SessionCreate,
}

/// The immutable trusted allowance: everything an action may be taken under.
///
/// Built by the embedding process from its own configuration. Note what is
/// *not* here: no credential, no token, no setting read from a payload. The
/// fields are private and there are no mutators, so a later call cannot
/// substitute a provider, a host, a target or a cwd (C07: 워커가 요청한 범위를
/// 스스로 승인할 수 없다).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Allowance {
    operation: Operation,
    task: String,
    role: String,
    sid: String,
    attempt: String,
    /// C05: the one approved provider. Changing it is a new allowance, never a
    /// fallback for a refused one.
    provider: String,
    /// C05/C07: the one host anything may be sent to.
    host: String,
    /// D02: the exact session identity, including the server generation.
    machine: String,
    session_id: String,
    generation: u64,
    /// D02: the approved command line and working directory, exactly.
    command: String,
    args: Vec<String>,
    cwd: String,
    /// The approval plan and revision the allowance was issued against.
    plan: u64,
    revision: u64,
    /// Does this allowance ask to **deliver input** into the session it
    /// creates? Delivery is its own act (pol4), so it is named here rather than
    /// implied by the operation: an allowance that only starts a tool leaves
    /// this `false` and is refused every D03 verb.
    delivers: bool,
    /// Does this allowance ask to **wind down** the session it creates? Its own
    /// act again (pol6): neither starting a tool nor typing into it.
    winds_down: bool,
    /// The change consent-bearing actions belong to (C08).
    change: String,
    /// Whether a paid provider call is covered, separately from existing.
    paid_call: bool,
}

/// How an [`Allowance`] is stated. A plain struct of borrowed parts so the
/// embedder writes every field explicitly and none of them defaults: an
/// authority nobody wrote down is not an authority.
#[derive(Debug, Clone, Copy)]
pub struct AllowanceSpec<'a> {
    pub operation: Operation,
    pub task: &'a str,
    pub role: &'a str,
    pub sid: &'a str,
    pub attempt: &'a str,
    pub provider: &'a str,
    pub host: &'a str,
    pub machine: &'a str,
    pub session_id: &'a str,
    pub generation: u64,
    pub command: &'a str,
    pub args: &'a [&'a str],
    pub cwd: &'a str,
    pub plan: u64,
    pub revision: u64,
    pub change: &'a str,
    pub paid_call: bool,
    /// Ask for delivery authority as well as the create. Requires its own
    /// recorded decision, for the target `deliver:<command>`.
    pub delivers: bool,
    /// Ask for wind-down authority — detach, stop, confirm-stop (pol6).
    /// Requires its own recorded decision, for the target `stop:<command>`.
    pub winds_down: bool,
}

impl Allowance {
    /// Freeze a spec into an allowance. Identifier bytes are preserved exactly
    /// (C01: ID의 정확한 바이트를 보존한다); nothing is normalised, trimmed or
    /// re-cased, because a normalised identifier is a different identifier.
    pub fn new(spec: AllowanceSpec<'_>) -> Self {
        Self {
            operation: spec.operation,
            task: spec.task.to_string(),
            role: spec.role.to_string(),
            sid: spec.sid.to_string(),
            attempt: spec.attempt.to_string(),
            provider: spec.provider.to_string(),
            host: spec.host.to_string(),
            machine: spec.machine.to_string(),
            session_id: spec.session_id.to_string(),
            generation: spec.generation,
            command: spec.command.to_string(),
            args: spec.args.iter().map(|a| a.to_string()).collect(),
            cwd: spec.cwd.to_string(),
            plan: spec.plan,
            revision: spec.revision,
            change: spec.change.to_string(),
            paid_call: spec.paid_call,
            delivers: spec.delivers,
            winds_down: spec.winds_down,
        }
    }

    /// Which required identifier, if any, was left blank. Checked at both
    /// bootstraps, before anything is opened, probed or declared.
    fn blank_field(&self) -> Option<&'static str> {
        let required: [(&'static str, &str); 7] = [
            ("task", &self.task),
            ("role", &self.role),
            ("sid", &self.sid),
            ("attempt", &self.attempt),
            ("provider", &self.provider),
            ("host", &self.host),
            ("change", &self.change),
        ];
        let extra: [(&'static str, &str); 4] = [
            ("machine", &self.machine),
            ("session_id", &self.session_id),
            ("command", &self.command),
            ("cwd", &self.cwd),
        ];
        let fields: &[(&'static str, &str)] = match self.operation {
            Operation::ProviderDispatch => &required,
            Operation::SessionCreate => &extra,
        };
        required
            .iter()
            .chain(fields)
            .find(|(_, value)| value.is_empty())
            .map(|(name, _)| *name)
    }

    /// The operation this allowance authorises, and only this one.
    pub fn operation(&self) -> Operation {
        self.operation
    }

    /// The policy scope: task, role, sid and attempt together. Every later
    /// check compares against this, never against a caller-supplied scope.
    fn scope(&self) -> Scope {
        Scope::new(&self.task, &self.role, &self.sid, &self.attempt)
    }
}

impl Allowance {
    /// The grant this allowance implies — derived here, from the allowance, so
    /// a caller never hands one in. Exactly one host for a provider dispatch,
    /// exactly one tool for a session create, and nothing else in either case:
    /// no read root, no write root, no outbox.
    fn grant(&self) -> Grant {
        let mut hosts = BTreeSet::new();
        let mut tools = BTreeSet::new();
        match self.operation {
            Operation::ProviderDispatch => {
                hosts.insert(self.host.clone());
            }
            Operation::SessionCreate => {
                tools.insert(self.command.clone());
            }
        }
        Grant {
            read_roots: BTreeSet::new(),
            write_roots: BTreeSet::new(),
            tools,
            hosts,
            outbox: None,
        }
    }

    /// The one action this allowance can ever ask for.
    fn action(&self) -> Action {
        match self.operation {
            Operation::ProviderDispatch => Action::Egress {
                host: self.host.clone(),
            },
            Operation::SessionCreate => Action::Spawn {
                tool: self.command.clone(),
            },
        }
    }

    /// The policy request: this scope, this action, this change, this
    /// revision. Built here on every call rather than stored, so there is no
    /// cached ask to go stale (C08: 실제 적용 직전 동일 범위를 재확인한다).
    fn ask(&self, board: PlanBoard) -> crate::policy::Request {
        crate::policy::Request {
            scope: self.scope(),
            action: self.action(),
            change: Some(self.change.clone()),
            // The *current* revision, not the approved one. A decision taken
            // against an older board is stale rather than applicable, and the
            // engine is the one that says so (C08: 승인은 범위와 판이 유효한
            // 동안만 적용한다).
            revision: board.revision,
        }
    }

    /// The act of typing into a session that already runs (pol4).
    ///
    /// `Spawn` is "start this tool"; this is "type into it". The engine treats
    /// them as different acts with different capabilities, and so does the
    /// entry: a D03 verb asks for this one and nothing else.
    fn delivery_action(&self) -> Action {
        Action::Deliver {
            tool: self.command.clone(),
        }
    }

    /// The consent target a delivery decision binds to — `deliver:<tool>`.
    fn delivery_target(&self) -> String {
        self.delivery_action().consent_target()
    }

    /// The policy request for a delivery. Same scope, change and *current*
    /// revision as [`Allowance::ask`]; only the action differs.
    fn delivery_ask(&self, board: PlanBoard) -> crate::policy::Request {
        crate::policy::Request {
            scope: self.scope(),
            action: self.delivery_action(),
            change: Some(self.change.clone()),
            revision: board.revision,
        }
    }

    /// The act of winding down a session this attempt owns (pol6).
    ///
    /// The facts travel with the act because the engine can see nothing about
    /// a session it never saw. They are observed at the moment of the call and
    /// never defaulted: `Fact::NotObserved` is what an unobserved thing is
    /// passed as, and the engine refuses it as `WindDownUnobserved`.
    fn session_ref(&self) -> crate::policy::SessionRef {
        crate::policy::SessionRef::new(self.session_id.to_string(), self.generation)
    }

    fn wind_down_action(
        &self,
        verb: crate::policy::WindDownVerb,
        facts: crate::policy::WindDown,
    ) -> Action {
        Action::WindDown {
            tool: self.command.clone(),
            session: self.session_ref(),
            verb,
            facts,
        }
    }

    /// The consent target one wind-down verb binds to — `release:<tool>` or
    /// `stop:<tool>` (pol8). The two are separate decisions and neither answers
    /// for the other.
    fn wind_down_target(&self, verb: crate::policy::WindDownVerb) -> String {
        self.wind_down_action(verb, crate::policy::WindDown::default())
            .consent_target()
    }

    /// The policy request for a wind-down, carrying the observed facts.
    fn wind_down_ask(
        &self,
        board: PlanBoard,
        verb: crate::policy::WindDownVerb,
        facts: crate::policy::WindDown,
    ) -> crate::policy::Request {
        crate::policy::Request {
            scope: self.scope(),
            action: self.wind_down_action(verb, facts),
            change: Some(self.change.clone()),
            revision: board.revision,
        }
    }

    /// Whether this operation sends anything outside the machine.
    ///
    /// Derived from the operation rather than asserted next to it (note 3): a
    /// session creation is local by construction, so it cannot carry external
    /// send coverage no matter where the value is read.
    fn sends_externally(&self) -> bool {
        matches!(self.operation, Operation::ProviderDispatch)
    }
}

/// Why a handle could not be built, or why a call was refused before acting.
///
/// Each variant is a distinct handling decision, and every one of them means
/// **nothing was attempted**: no dispatch, no create, no journal reservation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostDenial {
    /// The allowance does not declare the operation that was called.
    UnsupportedOperation {
        allowed: Operation,
        attempted: Operation,
    },
    /// The platform cannot be enforced on, or the enforcement probe found
    /// nothing confined. Authority is never issued without it (C07-X).
    EnforcementUnavailable { reason: &'static str },
    /// The durable journal could not be opened. An unreadable journal is never
    /// read as "nothing has happened" (W4).
    JournalUnavailable { reason: &'static str },
    /// The policy engine refused outright, with its own stable reason.
    PolicyDenied { reason: &'static str },
    /// The policy engine is waiting for a human decision for this change. Not
    /// an approval, and never treated as one (C08: 무응답은 승인이 아니다).
    AwaitingApproval { change: String },
    /// The decision the embedder supplied cannot be used for this run: it is
    /// about another change, target or plan revision, it is not an approval, or
    /// the requester issued it itself. Never downgraded to "awaiting": somebody
    /// did answer, just not this question (note 2).
    ApprovalUnusable { reason: &'static str },
    /// A declaration was rejected by the engine, so **nothing** was declared
    /// (pol7). The scope is not part-armed: it does not exist.
    ///
    /// `names` are the entry's own words handed back by the engine — the grant
    /// it offered — never anything from a request, so this names no secret.
    /// Raised at declaration time instead of letting the scope fail closed
    /// later as `UnknownScope`, which says nothing about why.
    DeclarationRejected {
        what: &'static str,
        names: Vec<String>,
    },
    /// An identifier the allowance must name was empty (HostReview note 1).
    ///
    /// `Allowance::new` still normalises nothing — the bytes are preserved as
    /// given — but a blank task, attempt, provider, host, session id, command
    /// or approver names nothing at all, and the right place to say so is here,
    /// with the field, rather than three layers down as a journal refusal that
    /// reads "already sent". Nothing is defaulted or filled in.
    BlankIdentity { field: &'static str },
}

/// One frame from a synthetic provider, as the embedder reports it.
///
/// The public mirror of the internal provider event vocabulary. A stream
/// fragment and a final result are separate variants because C05 requires them
/// to stay separate, and a process exit is a third thing that proves nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProviderFrame {
    Acknowledged {
        receipt: String,
    },
    Chunk {
        receipt: String,
        index: u64,
        text: String,
    },
    Terminal {
        receipt: String,
        task: String,
        attempt: String,
        text: String,
        /// `None` is *unconfirmed* usage and is never rendered as zero (C05-B).
        usage: Option<(u64, u64)>,
    },
    Rejected {
        /// One of the stable rejection codes; an unknown word is treated as an
        /// unparseable provider answer rather than invented into a new reason.
        code: String,
    },
    Disconnected,
    ProcessExit {
        code: i32,
    },
}

/// The provider port the embedder implements.
///
/// One call, one run's frames. There is deliberately no retry argument and no
/// resend method: after a dispatch a repeat is indistinguishable from the first
/// one having worked (C05-R). The port receives the prompt only — it is told
/// nothing it could use to widen anything.
pub trait ProviderBackend {
    fn run(&mut self, prompt: &str) -> Vec<ProviderFrame>;
}

/// What a session create was answered with, as the embedder reports it.
///
/// `Unknown` is the lost-acknowledgement case and is a reason to *read*, never
/// to create again (D02-R).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CreateAnswer {
    Created,
    Conflict,
    Unknown,
}

/// One session as a listing reports it. The public mirror of the internal
/// record: identity, the attempt the server recorded, whether it is protected,
/// and whether it is ready.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionView {
    pub machine: String,
    pub session_id: String,
    pub generation: u64,
    /// `(task, attempt)` the creator declared, when the server records one.
    pub created_for: Option<(String, String)>,
    pub protected: bool,
    /// `None` is "not established" and never becomes yes (D03-X).
    pub ready: Option<bool>,
}

/// One bounded look at a screen, as the embedder's backend reports it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScreenRead {
    /// Which session answered. Compared against the addressed target: a screen
    /// that came back for another session answers nothing about this one.
    pub machine: String,
    pub session_id: String,
    pub generation: u64,
    /// At most the number of lines that was asked for.
    pub lines: Vec<String>,
}

/// What a bounded screen read answered, and nothing more.
///
/// Deliberately not the screen: the only text that crosses this boundary is the
/// single line that matched — the smallest fragment that answers the question —
/// plus a digest of everything that was read. Nothing from a screen is written
/// to the journal or to any diagnostic beyond that digest.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScreenEvidence {
    /// Whether the marker was **seen**. An echo is an echo: whether the work
    /// finished is C09's judgement, not a screen string's (D03-CH).
    pub seen: bool,
    /// The one line that matched, when one did.
    pub matched_line: Option<String>,
    /// A digest over the lines that were read. Stable for the same content,
    /// carries no screen text, and is the only form in which a read is ever
    /// recorded anywhere.
    pub digest: String,
    /// How many lines were actually read, after the ceiling was applied.
    pub lines_read: u32,
}

/// The hard ceiling on a screen read, whatever the caller asks for.
///
/// The caller's line count is a cap, not a request for more: `lines` is
/// clamped to this, and no cursor is invented to continue past it. Reading the
/// minimum needed to answer one question is the D03 boundary — "출력은 최소
/// 범위로 읽고".
pub const MAX_SCREEN_LINES: u32 = 200;

/// The session port the embedder implements.
///
/// Only the three verbs D02 needs: create one exact id, list what a host shows,
/// and read one record. There is no deliver, no submit, no stop and no screen
/// read in this contract, so no live session action is reachable from here at
/// all — not merely unused, but absent.
pub trait SessionBackend {
    /// Create a session with exactly the allowance's id, or report a conflict.
    /// The allowance's command, args and cwd are passed for the embedder's own
    /// record; they are not the embedder's to choose.
    fn create_only(&mut self, plan: &PlannedSession) -> CreateAnswer;

    /// Every session the backend can see for a host.
    fn list(&mut self, host: &str) -> Option<Vec<SessionView>>;

    /// One session's record, addressed exactly. `None` is not observed.
    fn info(&mut self, machine: &str, session_id: &str, generation: u64) -> Option<SessionView>;

    /// The **creation identity** this backend assigns, if it has one (D04-R) —
    /// an epoch, token or cookie naming *this* creation rather than the id and
    /// generation, which the backend may re-issue.
    ///
    /// **Optional: the default is `None`**, so no existing embedder has to
    /// change. An embedder that can supply one makes the stop rule's leg 2
    /// refuse a re-issued name instead of passing all three legs; one that
    /// cannot leaves that hole open, which is stated rather than hidden (see
    /// [`crate::session_client::Transport::creation_identity`]).
    ///
    /// Asked at create and again at the stop's pre-send check; the two must
    /// agree. **Whether the real terminal service supplies one is not known
    /// here** — every backend in this crate is synthetic.
    fn creation_identity(
        &mut self,
        _machine: &str,
        _session_id: &str,
        _generation: u64,
    ) -> Option<String> {
        None
    }

    /// Write `text` into the addressed session. `submit` is always `false` from
    /// this entry — there is a separate verb for the keystroke, and no argument
    /// here can cause one (D03-B: no_enter never submits).
    ///
    /// `None` is "not observed": the delivery may or may not have landed, which
    /// is never a reason to deliver again.
    fn deliver(
        &mut self,
        machine: &str,
        session_id: &str,
        generation: u64,
        text: &str,
    ) -> Option<bool>;

    /// Press submit on text already delivered. `None` is the lost
    /// acknowledgement (D03-R).
    fn submit(&mut self, machine: &str, session_id: &str, generation: u64) -> Option<bool>;

    /// Read at most `lines` lines. `None` is "the screen was not observed",
    /// which is never a reason to submit again (D03-X).
    fn read_screen(
        &mut self,
        machine: &str,
        session_id: &str,
        generation: u64,
        lines: u32,
    ) -> Option<ScreenRead>;

    /// Stop watching the addressed session. **Must not delete it**: this is the
    /// nondeleting path, and D04 relies on that — a viewer going away is not a
    /// session ending. A backend that deletes here is not implementing detach.
    ///
    /// `None` is "not observed".
    fn detach_viewer(&mut self, machine: &str, session_id: &str, generation: u64) -> Option<bool>;

    /// End the addressed session. The only destructive verb in this port, and
    /// the only one the host reaches through a journaled stop.
    ///
    /// `None` is the lost answer: the session may or may not have ended, which
    /// is a reason to confirm and never a reason to stop again (D04-R).
    fn stop_owned(&mut self, machine: &str, session_id: &str, generation: u64) -> Option<bool>;
}

/// The session the allowance permits, as handed to the backend. Read-only
/// borrowed view of allowance fields: the backend is told what it may make,
/// and has no way to report back a different plan.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PlannedSession<'a> {
    pub host: &'a str,
    pub machine: &'a str,
    pub session_id: &'a str,
    pub generation: u64,
    pub command: &'a str,
    pub args: &'a [String],
    pub cwd: &'a str,
    pub task: &'a str,
    pub attempt: &'a str,
}

/// The result of one provider dispatch through the real durable run.
///
/// `Completed` is the only variant carrying a receipt, and it is reachable only
/// through a validated terminal. Everything uncertain is `Unresolved`, which is
/// C09's to adjudicate and never this module's to retry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DispatchReport {
    Completed {
        receipt: String,
        text: String,
        chunks: Vec<String>,
        /// `None` = the provider reported no usage: unconfirmed, not zero.
        usage: Option<(u64, u64)>,
    },
    /// Refused before anything was sent. `reason` is a stable token.
    Refused { reason: &'static str },
    /// Something arrived and the outcome is not determinable.
    Unresolved { reason: &'static str },
    /// Contact was lost after partial output; the bytes are preserved and the
    /// request is not re-sent (C05-R).
    Interrupted { partial: Vec<String> },
}

/// The result of one session creation through the real durable client.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CreateReport {
    /// A genuine receipt: this exact target, created for this attempt.
    Created {
        machine: String,
        session_id: String,
        generation: u64,
        task: String,
        attempt: String,
    },
    Refused {
        reason: &'static str,
    },
    Unresolved {
        reason: &'static str,
    },
}

// ===========================================================================
// Internal adapters — public port in, private seam out
// ===========================================================================

/// The provider-side policy port, answered from the allowance alone.
///
/// It issues a grant for exactly the allowance's provider, attempt and plan,
/// and for nothing else: a request naming anything different gets
/// `WrongSession` here, before the durable run's own binding checks run.
struct AllowancePolicy {
    /// Whether the allowance's operation sends outside the machine at all.
    /// Set from [`Allowance::sends_externally`], never written as a constant.
    external: bool,
    provider: String,
    task: String,
    attempt: String,
    plan: u64,
    paid_call: bool,
}

impl crate::provider::PolicyPort for AllowancePolicy {
    fn permit(&mut self, request: &crate::provider::Request) -> crate::provider::Permit {
        if request.provider.0 != self.provider
            || request.attempt.task != self.task
            || request.attempt.attempt != self.attempt
        {
            return crate::provider::Permit::WrongSession;
        }
        crate::provider::Permit::Granted(crate::provider::ScopedGrant {
            provider: crate::provider::ProviderId(self.provider.clone()),
            attempt: crate::provider::AttemptId {
                task: self.task.clone(),
                attempt: self.attempt.clone(),
            },
            plan: self.plan,
            covers_paid_call: self.paid_call,
            // The allowance names one host for an egress operation, so an
            // external send is covered exactly when that is the operation.
            covers_external_send: self.external,
        })
    }
}

/// Adapts the public [`ProviderBackend`] to the private provider seam.
struct ProviderAdapter<B: ProviderBackend> {
    backend: B,
}

impl<B: ProviderBackend> crate::provider::ProviderPort for ProviderAdapter<B> {
    fn dispatch(
        &mut self,
        request: &crate::provider::Request,
        _grant: &crate::provider::ScopedGrant,
    ) -> Vec<crate::provider::Event> {
        self.backend
            .run(&request.prompt)
            .into_iter()
            .map(into_event)
            .collect()
    }
}

/// Map one public frame to the internal event vocabulary. An unknown rejection
/// code becomes `Unparseable` — a word this module does not know is a provider
/// answer it could not parse, never a new reason category (C05).
fn into_event(frame: ProviderFrame) -> crate::provider::Event {
    use crate::provider::{AttemptId, Event, ReceiptId, RejectionKind, Usage};
    match frame {
        ProviderFrame::Acknowledged { receipt } => Event::Acknowledged {
            receipt: ReceiptId(receipt),
        },
        ProviderFrame::Chunk {
            receipt,
            index,
            text,
        } => Event::Chunk {
            receipt: ReceiptId(receipt),
            index,
            text,
        },
        ProviderFrame::Terminal {
            receipt,
            task,
            attempt,
            text,
            usage,
        } => Event::Terminal {
            receipt: ReceiptId(receipt),
            attempt: AttemptId { task, attempt },
            text,
            usage: match usage {
                Some((input_units, output_units)) => Usage::Reported {
                    input_units,
                    output_units,
                },
                None => Usage::NotReported,
            },
        },
        ProviderFrame::Rejected { code } => Event::ProviderRejected {
            kind: match code.as_str() {
                "not_installed" => RejectionKind::NotInstalled,
                "not_authenticated" => RejectionKind::NotAuthenticated,
                "quota_exhausted" => RejectionKind::QuotaExhausted,
                "timed_out" => RejectionKind::TimedOut,
                _ => RejectionKind::Unparseable,
            },
            // The provider's own words are not carried across this boundary.
            detail: String::new(),
        },
        ProviderFrame::Disconnected => Event::Disconnected,
        ProviderFrame::ProcessExit { code } => Event::ProcessExit { code },
    }
}

/// Adapts the public [`SessionBackend`] to the private transport seam.
///
/// The seam has verbs this entry does not offer. They are not left to a
/// default: each one answers `Unknown`, the "not observed, nothing happened"
/// value, so no delivery, submission, screen read, detach or stop can occur
/// through this handle even if a future code path called one. `stop_owned` in
/// particular is destructive and is wired to do nothing.
struct SessionAdapter<B: SessionBackend> {
    backend: B,
    /// The allowance's own command line, for the planned-session view.
    args: Vec<String>,
    host: String,
    cwd: String,
}

impl<B: SessionBackend> SessionAdapter<B> {
    fn view(&self, record: SessionView) -> crate::session_client::SessionRecord {
        use crate::session_client::{AttemptRef, Machine, Readiness, SessionRecord, SessionTarget};
        SessionRecord {
            target: SessionTarget {
                host: self.host.clone(),
                machine: Machine(record.machine),
                session_id: record.session_id,
                generation: record.generation,
            },
            created_for: record
                .created_for
                .map(|(task, attempt)| AttemptRef { task, attempt }),
            protected: record.protected,
            ready: match record.ready {
                Some(true) => Readiness::Ready,
                Some(false) => Readiness::NotReady,
                None => Readiness::Unknown,
            },
        }
    }
}

impl<B: SessionBackend> crate::session_client::Transport for SessionAdapter<B> {
    fn create_only(
        &mut self,
        plan: &crate::session_client::CreatePlan,
    ) -> crate::session_client::Outcome<crate::session_client::CreateReceipt> {
        use crate::session_client::{CreateReceipt, Outcome, Unknown};
        let planned = PlannedSession {
            host: &plan.target.host,
            machine: &plan.target.machine.0,
            session_id: &plan.target.session_id,
            generation: plan.target.generation,
            command: &plan.command,
            args: &self.args,
            cwd: &self.cwd,
            task: &plan.attempt.task,
            attempt: &plan.attempt.attempt,
        };
        match self.backend.create_only(&planned) {
            // D04-R: the identity is taken at create, from the same backend
            // that just made the session, and kept on the receipt.
            CreateAnswer::Created => Outcome::Done(CreateReceipt {
                target: plan.target.clone(),
                attempt: plan.attempt.clone(),
                creation_identity: self.backend.creation_identity(
                    &plan.target.machine.0,
                    &plan.target.session_id,
                    plan.target.generation,
                ),
            }),
            CreateAnswer::Conflict => {
                Outcome::Refused(crate::session_client::Refusal::IdAlreadyHeld)
            }
            CreateAnswer::Unknown => Outcome::Unknown(Unknown::CreateAck),
        }
    }

    fn list(
        &mut self,
        host: &str,
    ) -> crate::session_client::Outcome<Vec<crate::session_client::SessionRecord>> {
        use crate::session_client::{Outcome, Unknown};
        match self.backend.list(host) {
            Some(rows) => Outcome::Done(rows.into_iter().map(|r| self.view(r)).collect()),
            None => Outcome::Unknown(Unknown::ScreenRead),
        }
    }

    fn info(
        &mut self,
        target: &crate::session_client::SessionTarget,
    ) -> crate::session_client::Outcome<crate::session_client::SessionRecord> {
        use crate::session_client::{Outcome, Unknown};
        match self
            .backend
            .info(&target.machine.0, &target.session_id, target.generation)
        {
            Some(row) => Outcome::Done(self.view(row)),
            None => Outcome::Unknown(Unknown::ScreenRead),
        }
    }

    // D03 is wired to the embedder's port as of Host5. `submit` is a separate
    // port method from `deliver`, and this adapter never passes a submitting
    // delivery: a no_enter write cannot become a submission by any argument.
    fn deliver(
        &mut self,
        target: &crate::session_client::SessionTarget,
        text: &str,
        submit: bool,
    ) -> crate::session_client::Outcome<()> {
        use crate::session_client::{Outcome, Refusal, Unknown};
        if submit {
            // Unreachable from this entry by construction, and refused rather
            // than translated: there is no submitting delivery here.
            return Outcome::Refused(Refusal::SubmissionInFlight);
        }
        match self.backend.deliver(
            &target.machine.0,
            &target.session_id,
            target.generation,
            text,
        ) {
            Some(true) => Outcome::Done(()),
            Some(false) => Outcome::Refused(Refusal::ReadinessUnknown),
            // A *delivery*'s lost answer, under its own name since Host16 (b).
            None => Outcome::Unknown(Unknown::DeliverAck),
        }
    }

    fn submit(
        &mut self,
        target: &crate::session_client::SessionTarget,
    ) -> crate::session_client::Outcome<()> {
        use crate::session_client::{Outcome, Refusal, Unknown};
        match self
            .backend
            .submit(&target.machine.0, &target.session_id, target.generation)
        {
            Some(true) => Outcome::Done(()),
            Some(false) => Outcome::Refused(Refusal::ReadinessUnknown),
            None => Outcome::Unknown(Unknown::SubmitAck),
        }
    }

    fn read_screen(
        &mut self,
        target: &crate::session_client::SessionTarget,
        lines: u32,
        _cursor: Option<&str>,
    ) -> crate::session_client::Outcome<crate::session_client::ScreenSlice> {
        use crate::session_client::{Machine, Outcome, ScreenSlice, SessionTarget, Unknown};
        // The ceiling is applied here, at the only place a read is issued.
        let capped = lines.min(MAX_SCREEN_LINES);
        match self.backend.read_screen(
            &target.machine.0,
            &target.session_id,
            target.generation,
            capped,
        ) {
            Some(read) => Outcome::Done(ScreenSlice {
                target: SessionTarget {
                    host: self.host.clone(),
                    machine: Machine(read.machine),
                    session_id: read.session_id,
                    generation: read.generation,
                },
                lines: read.lines.into_iter().take(capped as usize).collect(),
                // No cursor is invented: this entry never continues a read.
                next_cursor: None,
            }),
            None => Outcome::Unknown(Unknown::ScreenRead),
        }
    }

    // D04 is wired to the embedder's port as of Host6. Detach and stop are
    // separate port methods and this adapter never substitutes one for the
    // other: a detach cannot reach `stop_owned` and a stop cannot be served by
    // a detach.
    fn detach_viewer(
        &mut self,
        target: &crate::session_client::SessionTarget,
    ) -> crate::session_client::Outcome<()> {
        use crate::session_client::{Outcome, Refusal, Unknown};
        match self
            .backend
            .detach_viewer(&target.machine.0, &target.session_id, target.generation)
        {
            Some(true) => Outcome::Done(()),
            Some(false) => Outcome::Refused(Refusal::NotOwned),
            None => Outcome::Unknown(Unknown::StopAck),
        }
    }

    fn stop_owned(
        &mut self,
        target: &crate::session_client::SessionTarget,
    ) -> crate::session_client::Outcome<()> {
        use crate::session_client::{Outcome, Refusal, Unknown};
        match self
            .backend
            .stop_owned(&target.machine.0, &target.session_id, target.generation)
        {
            Some(true) => Outcome::Done(()),
            Some(false) => Outcome::Refused(Refusal::NotOwned),
            // The answer was lost. Never a second stop: only confirmation.
            None => Outcome::Unknown(Unknown::StopAck),
        }
    }

    /// D04-R: pass the embedder's answer straight through. Both ends of the
    /// comparison are the backend's own, taken at two different moments; this
    /// layer neither invents nor caches one.
    fn creation_identity(
        &mut self,
        target: &crate::session_client::SessionTarget,
    ) -> Option<String> {
        self.backend
            .creation_identity(&target.machine.0, &target.session_id, target.generation)
    }
}

/// Are these the same actor? **`policy::same_actor` itself** — the mirror this
/// file carried in Host7 is gone (pol5 made the policy function `pub(crate)`).
///
/// One rule, one place: trim Unicode whitespace, fold **ASCII case only**, and
/// a blank name is nobody rather than everybody. Keeping a copy here was a
/// drift risk by construction, and two rules for one property can only
/// disagree; the engine re-checks self-approval at `evaluate`, so the two
/// layers must answer the same question the same way.
fn same_identity(left: &str, right: &str) -> bool {
    crate::policy::same_actor(left, right)
}

/// Check the embedder's decision against the allowance and the current board.
///
/// The host consumes a decision; it cannot mint one. What it still has to do is
/// refuse a decision that is about something else, or about itself:
///
/// * the change, the target and the **current** revision must all match — a
///   decision for another target or an older board is not this run's (C08-B);
/// * the state must be an approval — a refusal or a revocation binds to the
///   change and is not laundered by another provider (C08-X);
/// * the approver must be named, and must not be this worker — the requester
///   approving its own scope is `SelfApproval`, which C07/C08 both forbid.
fn usable_decision(
    allowance: &Allowance,
    board: PlanBoard,
    decision: Option<&ApprovalRecord>,
) -> Result<String, HostDenial> {
    // pol7: **every** act, not only delivery. The record must have been read
    // for this operation's own capability, so an approval for a write at `/x`
    // can no longer answer a spawn of a tool named `/x` one layer up from the
    // engine, which is where that crossing would otherwise have survived.
    usable_decision_for(
        allowance,
        board,
        decision,
        allowance.action().target(),
        Some(allowance.action().capability()),
    )
}

/// The same check against an explicitly named consent target.
///
/// Delivery is its own act with its own target (`deliver:<tool>`, pol4), so the
/// target can no longer be derived from the operation alone. Everything else —
/// the change, the current revision, approval rather than refusal, a named
/// approver who is not this worker — is identical, because it is the same
/// question about a different act.
fn usable_decision_for(
    allowance: &Allowance,
    board: PlanBoard,
    decision: Option<&ApprovalRecord>,
    expected_target: &str,
    expected_act: Option<Capability>,
) -> Result<String, HostDenial> {
    let Some(record) = decision else {
        return Err(HostDenial::AwaitingApproval {
            change: allowance.change.clone(),
        });
    };
    if record.change != allowance.change {
        return Err(HostDenial::ApprovalUnusable {
            reason: "approval_for_another_change",
        });
    }
    // Which act the decision was read for, before anything about its target
    // (pol5). A decision read act-blind is a decision about the pre-existing
    // capabilities; it is not a delivery decision however its target is spelt.
    if record.act != expected_act {
        return Err(HostDenial::ApprovalUnusable {
            reason: "approval_for_another_act",
        });
    }
    if record.target != expected_target {
        return Err(HostDenial::ApprovalUnusable {
            reason: "approval_for_another_target",
        });
    }
    if record.revision != board.revision {
        return Err(HostDenial::ApprovalUnusable {
            reason: "approval_for_another_revision",
        });
    }
    let Some(approver) = record.approver() else {
        return Err(HostDenial::ApprovalUnusable {
            reason: "approval_not_granted",
        });
    };
    // Compared after trimming Unicode whitespace and case-folding both sides
    // (Host4Review (a) fix 1). A byte-exact comparison was defeated by a
    // trailing space or a different case, which is not a different person.
    //
    // This only ever refuses *more*: the comparison is widened, no identity is
    // normalised in the ledger, and the string returned below — the one the
    // engine records — is the approver exactly as it was recorded.
    let folded = approver.trim();
    if folded.is_empty() {
        // Blank after trimming is still the blank-identity refusal, not a
        // self-approval: nobody is named by spaces.
        return Err(HostDenial::BlankIdentity { field: "approver" });
    }
    if same_identity(folded, &allowance.sid) || same_identity(folded, &allowance.role) {
        return Err(HostDenial::ApprovalUnusable {
            reason: "approval_self_issued",
        });
    }
    Ok(approver.to_string())
}

/// Derive the birth witness from the creation identity the transport observed
/// at creation (D04-R).
///
/// **pol11 owns the derivation now.** This was an FNV-1a chain written here,
/// with `CreationWitness::new(hash)`; pol11 makes `new` private and publishes
/// `CreationWitness::observed(&str)` as the only constructor, for the reason
/// its request gives — a witness the caller derives is still a witness the
/// caller chose. The hole this closes is real, so the derivation moved rather
/// than being duplicated, and the rules that were written here (the same
/// identity always yields the same witness; zero is not a witness; nothing
/// about the string can be read back out) are now pol11's own and documented
/// at `policy.rs:286`.
///
/// What stays here is only **which string** is derived from: the identity the
/// create receipt recorded, which is what pol11's request asks of the entry.
fn creation_witness_from(identity: &str) -> Option<crate::policy::CreationWitness> {
    crate::policy::CreationWitness::observed(identity)
}

/// A stable token for a policy denial. No scope body, no target, no secret —
/// only the gate's own reason (C07: 로그에는 승인 범위 식별과 원인만 기록한다).
fn denial_code(denial: crate::policy::Denial) -> &'static str {
    use crate::policy::Denial as D;
    match denial {
        // pol6's wind-down denials. A mapping only: each name is the engine's.
        D::WindDownUndeclared => "wind_down_undeclared",
        D::WindDownUnobserved => "wind_down_unobserved",
        D::WindDownNotOwned => "wind_down_not_owned",
        D::WindDownUnenforceable => "wind_down_unenforceable",
        // pol9: two different causes, never folded together. Unenforceable is
        // the engine's own leg 1 — this scope never held enforceable evidence
        // when it declared the session. Unreachable is leg 3, the entry's
        // observation that the session does not answer now. Collapsing them
        // would lose exactly the distinction the review asked for.
        D::WindDownUnreachable => "wind_down_unreachable",
        // pol10's two witness denials, each its own code. They are **not**
        // folded into `wind_down_undeclared`, which is the whole reason the
        // witness is not a field of `SessionRef`: an unwitnessed request must
        // say that it is unwitnessed, not that nothing was declared.
        D::WindDownUnwitnessed => "wind_down_unwitnessed",
        D::WindDownNotTheSameSession => "wind_down_not_the_same_session",
        D::PlatformUnsupported => "platform_unsupported",
        // A platform nobody has decided about and a platform decided
        // against are different facts, and a log that folds them says the
        // wrong one: this token means "this OS is supported and nothing can
        // be enforced on it", never "nobody has looked".
        D::EnforcementNotModelledOnPlatform => "enforcement_not_modelled_on_platform",
        D::UnknownScope => "unknown_scope",
        D::EnforcementScopeMismatch => "enforcement_scope_mismatch",
        D::EnforcementUnverified => "enforcement_unverified",
        D::EnforcementPlatformMismatch => "enforcement_platform_mismatch",
        D::OutsideGrant => "outside_grant",
        D::SelfApproval => "self_approval",
        D::ConsentRefused => "consent_refused",
        D::ConsentRevoked => "consent_revoked",
        D::ConsentStale => "consent_stale",
        D::EnforcementNotBootstrapped => "enforcement_not_bootstrapped",
        D::InvalidLifetime => "invalid_lifetime",
        D::EnforcementExpired => "enforcement_expired",
        D::EnforcementDowngrade => "enforcement_downgrade",
        D::EnforcementNotEnforceable => "enforcement_not_enforceable",
        D::EnforcementAlreadyInstalled => "enforcement_already_installed",
        D::PermitAlreadyUsed => "permit_already_used",
        D::AuthoritySuperseded => "authority_superseded",
    }
}

/// The plan board that is current **now**, as the orchestrator knows it.
///
/// Distinct from the allowance's own `plan`/`revision`, which are the board the
/// approval was given *against* (C08: 승인은 범위와 판이 유효한 동안만
/// 적용한다). Keeping the two apart is the whole point: while they are the same
/// value the staleness gate can never fire, and an approval for an old board
/// silently authorises work on a new one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PlanBoard {
    /// The current approval plan id.
    pub plan: u64,
    /// The current plan revision.
    pub revision: u64,
}

/// A user decision, read out of the embedder's consent ledger.
///
/// The host cannot mint one: the fields are private and [`ApprovalRecord::read`]
/// is the only constructor, so there is no `&str` that becomes an approval by
/// being passed in. What the embedder hands over is a decision that already
/// exists in a ledger, named by change, revision and target — the three things
/// C08 binds a decision to — together with who took it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovalRecord {
    change: String,
    revision: u64,
    target: String,
    state: ConsentState,
    /// Which act this decision was read for, when it was read act-aware
    /// (pol5). `None` is the act-blind read, which answers only for the
    /// pre-existing capabilities.
    ///
    /// Carried here because a target string cannot say it: `deliver:<tool>` is
    /// a perfectly legal *spawn* target, so without this the entry would
    /// promote a `ProcessTool` decision to delivery authority — the laundering
    /// pol5 closed inside the engine, reopened one layer up.
    act: Option<Capability>,
}

impl ApprovalRecord {
    /// Read what is **recorded** at this exact key — a record, **not** an
    /// authorisation (pol7).
    ///
    /// This is the act-blind display accessor. Since pol7 the ledger has no
    /// act-blind fallback for any capability, so what this shows may be a
    /// decision that authorises nothing: it answers "what did someone write
    /// down at this target", not "may this act proceed". Every record that is
    /// meant to authorise is read with [`ApprovalRecord::read_for`], and the
    /// entry's own check refuses an act-blind record for every act
    /// (`approval_for_another_act`).
    ///
    /// `None` when no one has decided — which is not an approval and never
    /// becomes one (C08: 무응답은 승인이 아니다).
    ///
    /// A change blocked anywhere in the ledger (refused or revoked, at any
    /// target or revision) is reported with that blocking state rather than a
    /// stale approval, so choosing another provider or target cannot launder a
    /// refusal (C08-X).
    pub fn read(
        ledger: &crate::policy::ConsentLedger,
        change: &str,
        revision: u64,
        target: &str,
    ) -> Option<Self> {
        let key = ConsentKey {
            change: change.to_string(),
            revision,
            target: target.to_string(),
        };
        let state = match ledger.blocking_state(change) {
            Some(blocked) => blocked.clone(),
            None => ledger.state(&key)?.clone(),
        };
        Some(Self {
            change: key.change,
            revision: key.revision,
            target: key.target,
            state,
            act: None,
        })
    }

    /// Read the decision for one **named act** — the act-aware lookup for every
    /// capability (pol7).
    ///
    /// `action` is the very act about to be asked for, so the capability is
    /// part of the key. After pol7 the ledger has no act-blind fallback for any
    /// capability, so this is the only read whose answer can authorise
    /// anything; [`ApprovalRecord::read`] is a record, not an authorisation.
    ///
    /// A change blocked anywhere in the ledger still outranks an approval.
    pub fn read_for(
        ledger: &crate::policy::ConsentLedger,
        change: &str,
        revision: u64,
        action: &crate::policy::Action,
    ) -> Option<Self> {
        let act = crate::policy::ActKey::for_action(action, change, revision);
        let state = match ledger.blocking_state(change) {
            Some(blocked) => blocked.clone(),
            None => ledger.state_for(&act)?.clone(),
        };
        Some(Self {
            change: change.to_string(),
            revision,
            // **J5QA F3 / J6QA F3.** The *consent* target, not `target()`.
            // `consent_target()` carries pol4's `deliver:` and pol6/pol8's
            // `<verb>:` prefixes, and every consumer compares against those
            // (`usable_decision_for`'s `expected_target`, and the wind-down
            // bootstrap's `record.target == target`). Storing the bare tool
            // here made this reader unusable for the two prefixed acts in both
            // directions at once: a genuine approval was refused
            // `approval_for_another_target` (`scope_lost`, nothing typed),
            // and — worse — a genuine *refusal* was dropped, which for a
            // wind-down is not a missing approval but a "no" turned into a
            // "yes", because a wind-down needs no consent to proceed.
            // For every unprefixed act `consent_target()` *is* `target()`, so
            // no decision already recorded changes meaning.
            target: action.consent_target(),
            state,
            act: Some(action.capability()),
        })
    }

    /// Read the decision for a **delivery** into `tool` — the act-aware
    /// lookup (pol5).
    ///
    /// Delivery decisions live under `ActKey`, keyed by capability as well as
    /// by change, revision and target, and `ProcessInput` has **no** act-blind
    /// fallback. So this is not a convenience: a decision recorded the old way
    /// at a target that merely spells `deliver:<tool>` is a `ProcessTool`
    /// decision and is not found here, which is exactly the laundering pol5
    /// closed.
    ///
    /// **Wave15Review (a) fix 2.** This used to say that
    /// [`ApprovalRecord::read`] "stays the reader for the pre-existing acts,
    /// where the fallback still answers". pol7 removed the fallback for every
    /// capability, so no act-blind read answers for any act: `read` is a
    /// display accessor only, [`ApprovalRecord::read_for`] is the act-named
    /// reader for every other act, and this one is its delivery special case.
    ///
    /// A change blocked anywhere in the ledger still outranks an approval, as
    /// in [`ApprovalRecord::read`].
    pub fn read_delivery(
        ledger: &crate::policy::ConsentLedger,
        change: &str,
        revision: u64,
        tool: &str,
    ) -> Option<Self> {
        let action = crate::policy::Action::Deliver {
            tool: tool.to_string(),
        };
        let act = crate::policy::ActKey::for_action(&action, change, revision);
        let state = match ledger.blocking_state(change) {
            Some(blocked) => blocked.clone(),
            None => ledger.state_for(&act)?.clone(),
        };
        Some(Self {
            change: act.key.change,
            revision: act.key.revision,
            target: act.key.target,
            state,
            act: Some(act.capability),
        })
    }

    /// Read the decision for **winding down** a session running `tool` — the
    /// act-aware lookup for pol6's wind-down act.
    ///
    /// Its own capability and its own target (`stop:<tool>`), with no act-blind
    /// fallback, so neither a spawn nor a delivery decision can answer it and
    /// it answers neither of them.
    pub fn read_wind_down(
        ledger: &crate::policy::ConsentLedger,
        change: &str,
        revision: u64,
        tool: &str,
        verb: crate::policy::WindDownVerb,
    ) -> Option<Self> {
        // The session is not part of the consent key — `consent_target()` is
        // `<verb>:<tool>` — so a placeholder here names nothing and decides
        // nothing. The verb **is** part of it, and is the caller's.
        let action = crate::policy::Action::WindDown {
            tool: tool.to_string(),
            session: crate::policy::SessionRef::new(String::new(), 0),
            verb,
            facts: crate::policy::WindDown::default(),
        };
        let act = crate::policy::ActKey::for_action(&action, change, revision);
        // A wind-down answer never blocks the whole change and is never blocked
        // by one (pol6): the two directions are independent, so this reader
        // consults the act's own entry and nothing else.
        let state = ledger.state_for(&act)?.clone();
        Some(Self {
            change: act.key.change,
            revision: act.key.revision,
            target: act.key.target,
            state,
            act: Some(act.capability),
        })
    }

    /// Who decided, when the decision was an approval.
    pub fn approver(&self) -> Option<&str> {
        match &self.state {
            ConsentState::Approved { approver } => Some(approver),
            _ => None,
        }
    }
}

/// The trusted bootstrap for one handle.
///
/// Everything here is chosen by the embedding process: the platform it believes
/// it is on, the verifier identities it trusts, the prober object itself, the
/// ceiling on how long a probe may be relied on, and the directory the durable
/// journal lives in. None of it is reachable from a per-call argument.
///
/// `approver` is the recorded human decision for the allowance's change. It is
/// taken rather than assumed: this entry never records its own consent, and a
/// `None` leaves the request awaiting approval rather than approving it
/// (C08: 무응답은 승인이 아니다).
pub struct TrustedBootstrap<'a> {
    pub platform: Platform,
    /// The monotonic clock the engine expires its own evidence against.
    ///
    /// `None` is the production default and keeps the previous behaviour
    /// exactly: the engine is built with [`crate::policy::SystemClock`]. It is
    /// here so a trusted embedder — and a test — can supply the same
    /// `MonotonicClock` the engine already accepts, instead of this entry
    /// hardcoding one and leaving expiry provable only by waiting.
    ///
    /// Stated plainly, because the previous wording overstated it: a frozen or
    /// slow clock **does** keep evidence valid past wall-clock expiry. There is
    /// no `cfg(test)` gate, so production code can pass any clock. What the
    /// clock cannot do is widen a decision — `declare`, `probe_enforcement`,
    /// `evaluate` and `consume` all stay the engine's, and the clock only
    /// answers "what time is it". It sits here beside `bootstrap`, `trusted`
    /// and `journal_root`, which are equally trusted; an embedder that hands
    /// over a dishonest clock is inside the trust boundary already.
    pub clock: Option<Box<dyn crate::policy::MonotonicClock>>,
    pub trusted: &'a [VerifierId],
    pub bootstrap: EnforcementBootstrap,
    pub lifetime: Lifetime,
    pub journal_root: &'a std::path::Path,
    /// The plan board current at bootstrap. See [`PlanBoard`].
    ///
    /// Two things this field cannot enforce, stated exactly (Host4Review (a)
    /// fixes 2 and 3):
    ///
    /// * **A careless embedder restores the inert gate.** Passing
    ///   `PlanBoard { plan: allowance.plan, revision: allowance.revision }`
    ///   makes the staleness comparisons compare a value with itself, so
    ///   `record.revision != board.revision` and `grant.plan != current_plan`
    ///   can never fire — exactly the state before this field existed. The type
    ///   cannot prevent that; the board has to come from whatever actually
    ///   tracks the plan, not from the allowance.
    /// * **The board is captured here and never re-read.** Both handles copy it
    ///   at bootstrap and compare against that copy for their whole life, so a
    ///   board that advances mid-handle is not noticed until the embedder
    ///   bootstraps again. That is correct for a one-shot handle — one
    ///   allowance, one operation — and it means a long-lived handle is not a
    ///   way to track a moving board.
    pub current_plan: PlanBoard,
    /// The decision the embedder read from its consent ledger, if there is
    /// one. `None` means nobody has answered.
    pub decision: Option<&'a ApprovalRecord>,
    /// The decision for **delivering input**, read from the same ledger at the
    /// target `deliver:<command>` (pol4's `DELIVER_TARGET_PREFIX`).
    ///
    /// Separate from `decision` because it answers a separate question. A
    /// handle gets delivery authority only when the allowance asks for it
    /// (`AllowanceSpec::delivers`) **and** this names it: either half alone
    /// leaves every D03 verb refused, and `None` here never widens into the
    /// create's approval.
    pub delivery_decision: Option<&'a ApprovalRecord>,
    /// The decision for **winding down**, read from the same ledger at the
    /// target `stop:<command>` (pol6's `WIND_DOWN_TARGET_PREFIX`).
    ///
    /// Independent of `decision` and of `delivery_decision` in both directions:
    /// refusing a cleanup must not stop the rest of the change, and revoking
    /// the rest of the change must not strand a live session.
    pub wind_down_decision: Option<&'a ApprovalRecord>,
}

/// The C06 kernel's refusal as a stable token. A transcription: every name is
/// the kernel's own, one arm per variant and no default arm, so a variant added
/// there has to be given a name here rather than inheriting one.
///
/// `LabelNotPermitted` keeps only *which field* was not a label — never the
/// value, which is the caller's own word and is not echoed.
fn link_refusal_code(refusal: crate::session_link::Refusal) -> &'static str {
    use crate::session_link::Refusal as R;
    match refusal {
        R::LabelNotPermitted(_) => "label_not_permitted",
        R::ForeignHost => "foreign_host",
        R::RemoteGeneration => "remote_generation",
        R::ForeignSession => "foreign_session",
        R::ForeignTask => "foreign_task",
        R::GenerationUnstated => "generation_unstated",
        R::OwnershipUnstated => "ownership_unstated",
        R::ProtectedSession => "protected_session",
        R::OutOfOrder => "out_of_order",
        R::AlreadyEnded => "already_ended",
        R::ResultForAnotherAttempt => "result_for_another_attempt",
        R::NotLinked => "not_linked",
        R::LinkDetached => "link_detached",
        R::CancelHeld => "cancel_held",
        // c6e2. One arm per variant and no default arm, so a new kernel
        // refusal still fails to compile here rather than being folded into a
        // neighbour's name.
        R::LinkReleasedForTyping => "link_released_for_typing",
        R::StopNotConfirmed => "stop_not_confirmed",
        // c6g: nothing observed says a stop was ever **asked for**, so a
        // confirmation has nothing to confirm. Distinct from
        // `StopNotConfirmed` — that is "the service has not answered", this is
        // "nobody asked".
        R::StopNotRequested => "stop_not_requested",
        // link1: the kernel now refuses ownership it was not shown. Three
        // distinct names for three distinct facts — "looked, no row",
        // "a receipt about another session", and `ownership_unstated` above
        // for "could not look".
        R::SessionNotOwned => "session_not_owned",
        R::OwnershipForAnotherSession => "ownership_for_another_session",
    }
}

/// Build the engine for one allowance: declare the derived grant, record the
/// embedder's consent decision if it has one, probe enforcement once.
///
/// Order is the point. The grant comes from the allowance, the probe is the
/// engine's own, and the handle is returned only once enforceable authority
/// actually exists — so there is no handle whose authority was never
/// established (C07: 실제 강제 사전 확인 → 시작).
fn engine_for(
    allowance: &Allowance,
    trusted_bootstrap: TrustedBootstrap<'_>,
) -> Result<PolicyEngine, HostDenial> {
    let scope = allowance.scope();
    let mut engine = PolicyEngine::with_enforcement(
        trusted_bootstrap.platform,
        trusted_bootstrap.trusted.iter().cloned(),
        trusted_bootstrap
            .clock
            .unwrap_or_else(|| Box::new(crate::policy::SystemClock::new())),
        trusted_bootstrap.bootstrap,
    );
    // pol7 returns the declaration, and a declaration that rejects any name
    // declares **nothing**. Read here so a rejected grant is the entry's own
    // typed refusal at declaration time, rather than a scope that looks armed
    // and fails closed later at `UnknownScope`.
    let declared = engine.declare(scope.clone(), allowance.grant());
    if !declared.accepted() {
        return Err(HostDenial::DeclarationRejected {
            what: "grant",
            names: declared.rejected,
        });
    }
    // Delivery is declared here, **before** the enforcement proof is installed:
    // `declare_delivery` bumps the scope generation exactly like `declare`, and
    // evidence installed at an older generation would be invalidated by it
    // (pol4's generation rule). Declared only when the allowance asks for
    // delivery *and* a usable decision names that target — a `Grant.tools`
    // entry never authorises delivery, and neither does the create's approval.
    //
    // An unusable delivery decision — absent, refused, revoked, for another
    // target or another revision — denies **delivery only**. It never denies
    // the handle: an approval that covers starting the tool still creates the
    // session, so withdrawing or refusing delivery alone leaves creation
    // exactly as it was. Delivery then has no declaration, and every D03 verb
    // is refused by the engine rather than by omission.
    let delivery_approver = if allowance.delivers {
        usable_decision_for(
            allowance,
            trusted_bootstrap.current_plan,
            trusted_bootstrap.delivery_decision,
            &allowance.delivery_target(),
            Some(Capability::ProcessInput),
        )
        .ok()
    } else {
        None
    };
    if let Some(approver) = &delivery_approver {
        let delivery_declared = engine.declare_delivery(
            scope.clone(),
            [allowance.command.clone()].into_iter().collect(),
        );
        if !delivery_declared.accepted() {
            return Err(HostDenial::DeclarationRejected {
                what: "delivery",
                names: delivery_declared.rejected,
            });
        }
        // **Act-aware** (pol5): a delivery decision is recorded under
        // `ActKey::for_action`, derived from the very action about to run, so
        // the capability is part of the key. `ProcessInput` has no act-blind
        // fallback, which is what stops a `ProcessTool` decision at a target
        // that merely *spells* `deliver:<tool>` from answering a delivery.
        engine.consent_mut().record_for(
            crate::policy::ActKey::for_action(
                &allowance.delivery_action(),
                &allowance.change,
                trusted_bootstrap.current_plan.revision,
            ),
            ConsentState::Approved {
                approver: approver.clone(),
            },
        );
    }
    // The decision is checked against this allowance and the current board
    // first; only a usable one is copied into the engine's ledger, keyed at the
    // *current* revision. There is no path by which a string becomes an
    // approval here.
    let board = trusted_bootstrap.current_plan;
    let approver = usable_decision(allowance, board, trusted_bootstrap.decision)?;
    // **Act-named** (pol7): the key is built from the very `Action` the ask then
    // carries, so the approval answers that act and no other. Before pol7 this
    // was recorded act-blind, and the engine's fallback made an approval for a
    // write at `/x` answer a spawn of a tool named `/x`. There is no fallback
    // for any capability now, so an act-blind record here would authorise
    // nothing at all.
    engine.consent_mut().record_for(
        crate::policy::ActKey::for_action(&allowance.action(), &allowance.change, board.revision),
        ConsentState::Approved { approver },
    );
    // The wind-down **decision** is recorded here; its **declaration** is not.
    // pol6 wants the declaration made when the entry creates the session, for
    // that session, so `SessionHost::create` makes it and nothing else does.
    //
    // An unusable decision denies the wind-down only, exactly as for delivery:
    // the two directions are independent, and a refused cleanup must not stop
    // the rest of the change.
    if allowance.winds_down {
        // pol8: release and stop are **two** acts with two consent targets, so
        // the embedder's decision is matched to the verb whose target it names
        // and binds to that verb alone. A decision about a release never
        // answers for a stop, in either direction.
        for verb in [
            crate::policy::WindDownVerb::Release,
            crate::policy::WindDownVerb::Stop,
        ] {
            let target = allowance.wind_down_target(verb);
            let key = crate::policy::ActKey::for_action(
                &allowance.wind_down_action(verb, crate::policy::WindDown::default()),
                &allowance.change,
                trusted_bootstrap.current_plan.revision,
            );
            if let Ok(approver) = usable_decision_for(
                allowance,
                trusted_bootstrap.current_plan,
                trusted_bootstrap.wind_down_decision,
                &target,
                Some(Capability::ProcessStop),
            ) {
                engine
                    .consent_mut()
                    .record_for(key, ConsentState::Approved { approver });
            } else if let Some(record) = trusted_bootstrap.wind_down_decision {
                // A decision that is not usable as an approval is still a
                // decision. A refusal or revocation recorded against *this
                // verb's* act is carried into the engine's ledger so the engine
                // refuses that act — dropping it would silently permit the very
                // act that was refused, because a wind-down needs no consent to
                // proceed.
                // Wave14Review: the act was required here, so a refusal recorded
                // at the wind-down's own target but **without** naming an act
                // was dropped — and because a wind-down needs no consent to
                // proceed, dropping it turned somebody's "no" into a "yes". A
                // refusal is not an authorisation: an act-blind one still
                // cannot approve anything (pol7), but it must still refuse.
                if matches!(record.state, ConsentState::Refused | ConsentState::Revoked)
                    && matches!(record.act, None | Some(Capability::ProcessStop))
                    && record.target == target
                {
                    engine.consent_mut().record_for(key, record.state.clone());
                }
            }
        }
    }
    engine
        .probe_enforcement(&scope, trusted_bootstrap.lifetime)
        .map_err(|denial| HostDenial::EnforcementUnavailable {
            reason: denial_code(denial),
        })?;
    // The capability the operation needs must be one the probe actually
    // confirmed; a probe that confirmed something else is not authority here.
    let decision = engine.evaluate(&allowance.ask(board));
    match decision {
        Decision::Allow(_) => {}
        Decision::AwaitingApproval(key) => {
            return Err(HostDenial::AwaitingApproval { change: key.change })
        }
        Decision::Deny(denial) => {
            return Err(HostDenial::PolicyDenied {
                reason: denial_code(denial),
            })
        }
    }
    Ok(engine)
}

/// The approver's own blankness, checked **before** anything is opened or
/// probed (QA w5b9).
///
/// A decision whose approver is whitespace is nobody's decision, and that is
/// knowable from the arguments alone. Host2 refused it here; Host4 moved the
/// only approver check into `usable_decision`, which runs after the journal is
/// open, so the answer became `JournalUnavailable` whenever the journal was
/// unopenable. The order is restored: the field is named first, and the
/// identity rule is the same one `usable_decision` applies (`same_actor`:
/// trim, blank is nobody).
fn blank_approver(decision: Option<&ApprovalRecord>) -> Option<HostDenial> {
    let record = decision?;
    // Only an approval carries an approver. A refusal or a revocation names no
    // one by design, and is judged on its state in `usable_decision`.
    let approver = record.approver()?;
    approver
        .trim()
        .is_empty()
        .then_some(HostDenial::BlankIdentity { field: "approver" })
}

/// The C05 entry: one allowance, one provider, one attempt, one dispatch.
pub struct ProviderHost<B: ProviderBackend> {
    allowance: Allowance,
    /// The board that was current when this handle was built. Compared against
    /// the allowance's approved plan on every dispatch.
    board: PlanBoard,
    engine: PolicyEngine,
    run: crate::provider::DurableProviderRun<
        AllowancePolicy,
        ProviderAdapter<B>,
        crate::attempt_store::Journal,
    >,
}

impl<B: ProviderBackend> ProviderHost<B> {
    /// Build the handle, or deny. Nothing is dispatched here.
    ///
    /// The journal is opened for real and a failure to open it is
    /// [`HostDenial::JournalUnavailable`] — never read as "no prior attempt"
    /// (W4: errors are not absence).
    pub fn bootstrap(
        allowance: Allowance,
        trusted_bootstrap: TrustedBootstrap<'_>,
        backend: B,
    ) -> Result<Self, HostDenial> {
        if allowance.operation != Operation::ProviderDispatch {
            return Err(HostDenial::UnsupportedOperation {
                allowed: allowance.operation,
                attempted: Operation::ProviderDispatch,
            });
        }
        if let Some(field) = allowance.blank_field() {
            return Err(HostDenial::BlankIdentity { field });
        }
        if let Some(denial) = blank_approver(trusted_bootstrap.decision) {
            return Err(denial);
        }
        let journal =
            crate::attempt_store::Journal::open(trusted_bootstrap.journal_root).map_err(|_| {
                HostDenial::JournalUnavailable {
                    reason: "journal_open_failed",
                }
            })?;
        let board = trusted_bootstrap.current_plan;
        let engine = engine_for(&allowance, trusted_bootstrap)?;
        let policy = AllowancePolicy {
            external: allowance.sends_externally(),
            provider: allowance.provider.clone(),
            task: allowance.task.clone(),
            attempt: allowance.attempt.clone(),
            plan: allowance.plan,
            paid_call: allowance.paid_call,
        };
        let run = crate::provider::DurableProviderRun::new(
            // The run's *current* plan is the live board; `AllowancePolicy`
            // issues the grant against the plan the approval was given for. A
            // mismatch is `Permit::Stale` — the gate that could never fire
            // while both came from one field (note 4).
            crate::provider::ProviderRun::new(policy, ProviderAdapter { backend }, board.plan),
            journal,
            crate::provider::ProviderHostBinding::new(
                crate::provider::ProviderId(allowance.provider.clone()),
                &allowance.host,
            ),
        );
        Ok(Self {
            allowance,
            board,
            engine,
            run,
        })
    }

    /// Withdraw the authority behind this handle (C08-R).
    ///
    /// The engine's own `withdraw` for this scope: new work stops at once, and
    /// nothing is retried anywhere wider. It is not a cancel for work already
    /// in flight — this entry never has any — and it cannot be undone from
    /// here: re-arming means a new decision, a new probe and a new handle.
    pub fn withdraw(&mut self) {
        self.engine.withdraw(&self.allowance.scope());
    }

    /// How many times anything was handed to the backend. The assertion
    /// surface for every "zero sends" requirement, read from the real run.
    pub fn sends(&self) -> u32 {
        self.run.sends()
    }
}

impl<B: ProviderBackend> ProviderHost<B> {
    /// Dispatch one request. `prompt` is content; it carries no authority, and
    /// every identifier the request is made under comes from the allowance.
    ///
    /// `needs_paid_call` can only ever narrow: a request that needs one under
    /// an allowance that does not cover one is refused, and the flag cannot
    /// grant anything by being set (C05-X, C08).
    pub fn dispatch(&mut self, prompt: &str, needs_paid_call: bool) -> DispatchReport {
        let request = crate::provider::Request {
            provider: crate::provider::ProviderId(self.allowance.provider.clone()),
            attempt: crate::provider::AttemptId {
                task: self.allowance.task.clone(),
                attempt: self.allowance.attempt.clone(),
            },
            prompt: prompt.to_string(),
            needs_paid_call,
        };
        let ask = self.allowance.ask(self.board);
        let scope = self.allowance.scope();
        let Some(mut strict) = self.engine.strict(&scope) else {
            return DispatchReport::Refused {
                reason: "not_enforceable",
            };
        };
        report_dispatch(self.run.execute_durable(&request, &mut strict, &ask))
    }
}

/// Map the internal outcome to the public report. A receipt crosses this
/// boundary **only** from `Completed`, which the run reaches only through one
/// validated terminal; every other variant carries a reason token and no
/// receipt, so an unresolved call cannot be mistaken for a completed one.
fn report_dispatch(outcome: crate::provider::Outcome) -> DispatchReport {
    use crate::provider::{Outcome, Permit, Usage};
    match outcome {
        Outcome::Completed {
            receipt,
            text,
            chunks,
            usage,
            ..
        } => DispatchReport::Completed {
            receipt: receipt.0,
            text,
            chunks,
            usage: match usage {
                Usage::Reported {
                    input_units,
                    output_units,
                } => Some((input_units, output_units)),
                Usage::NotReported => None,
            },
        },
        Outcome::MissingAuth { .. } => DispatchReport::Refused {
            reason: "missing_auth",
        },
        Outcome::Rejected { kind } => DispatchReport::Refused {
            reason: kind.code(),
        },
        Outcome::NotPermitted { permit } => DispatchReport::Refused {
            reason: match permit {
                Permit::Granted(_) => "granted",
                Permit::Absent => "permit_absent",
                Permit::Stale { .. } => "permit_stale",
                Permit::Revoked => "permit_revoked",
                Permit::WrongSession => "wrong_session",
                Permit::OutOfScope => "out_of_scope",
            },
        },
        Outcome::Interrupted { partial } => DispatchReport::Interrupted { partial },
        Outcome::Cancelled { .. } => DispatchReport::Refused {
            reason: "cancelled",
        },
        Outcome::Unknown { reason } => DispatchReport::Unresolved {
            reason: reason.code(),
        },
    }
}

/// The D02 entry: one allowance, one session id, one creation.
pub struct SessionHost<B: SessionBackend> {
    allowance: Allowance,
    /// As for the provider handle: the current board, kept apart from the
    /// approved one.
    board: PlanBoard,
    engine: PolicyEngine,
    client: crate::session_client::DurableSessionClient<
        SessionAdapter<B>,
        crate::attempt_store::Journal,
    >,
    /// What this entry has **observed** about its own link, oldest first, in
    /// the C06 kernel's vocabulary.
    ///
    /// Only things this entry actually did and saw go in here: the link it
    /// opened when its own create succeeded, the link it closed when its own
    /// detach succeeded, the stop the service confirmed. Nothing is inferred
    /// and nothing the entry did not witness is added — the kernel's answers
    /// are only worth as much as the observations handed to it.
    link_seen: Vec<crate::session_link::Observation>,
}

impl<B: SessionBackend> SessionHost<B> {
    /// Build the handle, or deny. Nothing is created here.
    ///
    /// `report` is the D01 capability judgement; it is the embedder's
    /// observation, and a report that does not enable this consumer's path
    /// disables creation entirely (D02-X).
    pub fn bootstrap(
        allowance: Allowance,
        trusted_bootstrap: TrustedBootstrap<'_>,
        report: &crate::transport::CapabilityReport,
        consumer: crate::transport::Consumer,
        backend: B,
    ) -> Result<Self, HostDenial> {
        if allowance.operation != Operation::SessionCreate {
            return Err(HostDenial::UnsupportedOperation {
                allowed: allowance.operation,
                attempted: Operation::SessionCreate,
            });
        }
        if let Some(field) = allowance.blank_field() {
            return Err(HostDenial::BlankIdentity { field });
        }
        if let Some(denial) = blank_approver(trusted_bootstrap.decision) {
            return Err(denial);
        }
        let journal =
            crate::attempt_store::Journal::open(trusted_bootstrap.journal_root).map_err(|_| {
                HostDenial::JournalUnavailable {
                    reason: "journal_open_failed",
                }
            })?;
        let board = trusted_bootstrap.current_plan;
        let engine = engine_for(&allowance, trusted_bootstrap)?;
        let adapter = SessionAdapter {
            backend,
            args: allowance.args.clone(),
            host: allowance.host.clone(),
            cwd: allowance.cwd.clone(),
        };
        let client = crate::session_client::SessionClient::new(
            adapter,
            crate::session_client::AttemptRef {
                task: allowance.task.clone(),
                attempt: allowance.attempt.clone(),
            },
            crate::session_client::Scope {
                consumer,
                allowed_cwd: allowance.cwd.clone(),
                withdrawn: false,
            },
            report,
        );
        let client = crate::session_client::DurableSessionClient::new(
            client,
            journal,
            crate::session_client::ToolBinding::new(&allowance.command),
        );
        Ok(Self {
            allowance,
            board,
            engine,
            client,
            link_seen: Vec::new(),
        })
    }
}

impl<B: SessionBackend> SessionHost<B> {
    /// Withdraw the **starting** authority behind this handle (C08-R).
    ///
    /// New work stops at once: the grant and the delivery declaration are
    /// emptied, so a create and every D03 verb are refused from here on, and
    /// nothing is retried anywhere wider. It is not a cancel for work already
    /// in flight — this entry never has any — and it cannot be undone from
    /// here: re-arming means a new decision, a new probe and a new handle.
    ///
    /// **The wind-down survives it, and the engine is what says so** (pol8).
    /// `withdraw` is the engine's own again: it empties the grant and the
    /// delivery declaration and drops the enforcement proof, while
    /// `PolicyEngine::strict` keeps a caller for a scope that still has a live
    /// wind-down declaration, and `evaluate`/`consume` exempt `ProcessStop` —
    /// and nothing else — from the enforceability gate. So an attempt whose
    /// starting authority is gone can still put down what it owns, without the
    /// entry avoiding `withdraw` to arrange it.
    ///
    /// Host11 arranged that avoidance here, recording revocations *instead of*
    /// withdrawing. Wave14Review asked for both, and both is what this is: the
    /// engine's `withdraw`, **and** a revocation recorded against each starting
    /// act, so the ledger says which decisions were taken back rather than
    /// leaving that to be inferred from an emptied scope.
    pub fn withdraw(&mut self) {
        let revision = self.board.revision;
        let change = self.allowance.change.clone();
        for action in [self.allowance.action(), self.allowance.delivery_action()] {
            self.engine.consent_mut().record_for(
                crate::policy::ActKey::for_action(&action, &change, revision),
                ConsentState::Revoked,
            );
        }
        // Last, so the revocations above are recorded against the scope as it
        // was. The wind-down declaration is not touched by it.
        self.engine.withdraw(&self.allowance.scope());
    }

    /// Create the one session this allowance names. Takes no arguments at all:
    /// the target, generation, command, args and cwd are the allowance's, so
    /// there is no parameter through which a different session could be asked
    /// for (D02: 승인된 command/args와 cwd).
    pub fn create(&mut self) -> CreateReport {
        let plan = crate::session_client::CreatePlan {
            target: crate::session_client::SessionTarget {
                host: self.allowance.host.clone(),
                machine: crate::session_client::Machine(self.allowance.machine.clone()),
                session_id: self.allowance.session_id.clone(),
                generation: self.allowance.generation,
            },
            command: self.allowance.command.clone(),
            args: self.allowance.args.clone(),
            cwd: self.allowance.cwd.clone(),
            attempt: crate::session_client::AttemptRef {
                task: self.allowance.task.clone(),
                attempt: self.allowance.attempt.clone(),
            },
        };
        let ask = self.allowance.ask(self.board);
        let scope = self.allowance.scope();
        let Some(mut strict) = self.engine.strict(&scope) else {
            return CreateReport::Refused {
                reason: "not_enforceable",
            };
        };
        let report = report_create(self.client.create_session_durable(&plan, &mut strict, &ask));
        // **The one declaration, made when the session is created, for that
        // session, and nowhere else** (pol6). A handle that created nothing has
        // nothing to wind down, so an allowance that asks for the authority
        // still gets it only once a creation is confirmed or reconciled.
        if matches!(report, CreateReport::Created { .. }) {
            self.declare_wind_down();
            // The entry opened a link to this session and saw it succeed. The
            // only observation it may state about opening one.
            self.link_seen
                .push(crate::session_link::Observation::LinkOpened {
                    target: self.link_target(),
                });
        }
        report
    }

    /// Declare this session's wind-down with the engine.
    ///
    /// Separate from the decision, which `engine_for` recorded: a declaration
    /// says *which session* this scope may wind down — by id and generation
    /// (pol8), not by tool name. Those are the same two fields `own_target()`
    /// builds the target from, so nothing new is observed to make it, and the
    /// same id at another generation is a different session that this does not
    /// cover.
    ///
    /// Made **only** here, inside the `Created` arm, which is also the moment
    /// the engine can record whether the scope was armed: declaring later is not
    /// an error but cannot authorise a stop
    /// (`armed_at_declaration: false` → `WindDownUnenforceable`). Nothing else
    /// is ever declared.
    ///
    /// It stands across `withdraw`, which is the point: pulling the starting
    /// authority must not be what strands a live session.
    /// **pol10 / Wave23Review group 2.** The witness is *derived from the
    /// creation identity the transport observed*, never chosen here. If the
    /// backend supplied one, the witnessed form is called; if it supplied none,
    /// the unwitnessed form is, and the hole that leaves is the one
    /// `Transport::creation_identity` already states — not a number invented to
    /// fill it.
    fn declare_wind_down(&mut self) {
        if !self.allowance.winds_down {
            return;
        }
        let session = self.allowance.session_ref();
        match self
            .client
            .observed_creation_identity(&self.own_target())
            .and_then(|identity| creation_witness_from(&identity))
        {
            Some(witness) => {
                self.engine.declare_wind_down_witnessed(
                    self.allowance.scope(),
                    [(session, witness)].into_iter().collect(),
                );
            }
            None => {
                self.engine
                    .declare_wind_down(self.allowance.scope(), [session].into_iter().collect());
            }
        }
    }

    /// The session this allowance names — the only target any D03 verb can
    /// address. There is no target argument on any of them, so an id that is
    /// merely a prefix of this one, or the same id at another generation, is
    /// not addressable from here at all (D03-B).
    fn own_target(&self) -> crate::session_client::SessionTarget {
        crate::session_client::SessionTarget {
            host: self.allowance.host.clone(),
            machine: crate::session_client::Machine(self.allowance.machine.clone()),
            session_id: self.allowance.session_id.clone(),
            generation: self.allowance.generation,
        }
    }

    /// How many deliveries to this allowance's session were **re-sends** —
    /// permitted only because a screen read found the previous delivery absent
    /// (Host16 (b)). A report, not a control: nothing reads it to decide
    /// anything, and it exists so that a re-send is recorded as one.
    pub fn delivery_resends(&self) -> u64 {
        self.client.delivery_resends(&self.own_target())
    }

    /// Deliver text with **no** submit keystroke (D03, `no_enter`).
    ///
    /// Admitted under the same decision, board and attempt authority as a
    /// create, and addressed to this allowance's exact session. Nothing runs by
    /// itself: there is no argument here that submits, and `submit` is a
    /// separate verb.
    pub fn deliver(&mut self, text: &str) -> IoReport {
        // **The C06 typing gate** (Host16 (c)). Asked before the policy and
        // before anything is sent, for the same reason the close asks it:
        // typing into a link this entry has let go is not a thing that can
        // happen, and the kernel's own reason is reported unchanged. The two
        // parts are named separately because they are two different acts.
        if let Some(refusal) = self.typing_allowed(crate::session_link::Typing::Deliver) {
            return refusal;
        }
        // Delivery authority, not the create's (pol4): every D03 verb asks
        // for `Action::Deliver` and is refused without its own decision.
        let ask = self.allowance.delivery_ask(self.board);
        let scope = self.allowance.scope();
        let target = self.own_target();
        let command = self.allowance.command.clone();
        let Some(mut strict) = self.engine.strict(&scope) else {
            return IoReport::Refused {
                reason: "not_enforceable",
            };
        };
        report_io(
            self.client
                .deliver_no_enter_durable(&target, text, &mut strict, &ask, &command),
        )
    }

    /// Press submit on what was delivered (D03).
    ///
    /// Journaled intent first, effect second, outcome last, and serialised per
    /// target: while a submission's outcome is open, a second is refused rather
    /// than queued, because a repeat cannot be told from the first having
    /// worked (D03-R).
    ///
    /// **What a submit row is evidence of.** A `submit` row in the journal says
    /// this entry sent one submission for this attempt. It is **not** evidence
    /// that a session exists, that it received the submission, or that anything
    /// ran: the row is written around the act, by the sender, from this side of
    /// the boundary. Whether the session saw it is answered only by reading the
    /// screen ([`SessionHost::settle_submission`]), and even a sighting says a
    /// marker appeared — not that the work finished.
    pub fn submit(&mut self) -> IoReport {
        // The C06 typing gate under the **commit** part, not the delivery's
        // (Host16 (c)): the kernel distinguishes them, so the entry asks under
        // the part it is actually performing.
        if let Some(refusal) = self.typing_allowed(crate::session_link::Typing::Submit) {
            return refusal;
        }
        // Delivery authority, not the create's (pol4): every D03 verb asks
        // for `Action::Deliver` and is refused without its own decision.
        let ask = self.allowance.delivery_ask(self.board);
        let scope = self.allowance.scope();
        let target = self.own_target();
        let command = self.allowance.command.clone();
        let Some(mut strict) = self.engine.strict(&scope) else {
            return IoReport::Refused {
                reason: "not_enforceable",
            };
        };
        report_io(
            self.client
                .submit_durable(&target, &mut strict, &ask, &command),
        )
    }

    /// Read at most `lines` lines and answer one question: was `marker` seen?
    ///
    /// `lines` is a cap and is clamped to [`MAX_SCREEN_LINES`]; no cursor is
    /// invented, so a read never continues past what was asked for. What comes
    /// back is the answer, the single matching line and a digest — never the
    /// screen (D03: 출력은 최소 범위로 읽고).
    ///
    /// **An echo is not completion.** A sighting says the marker appeared on a
    /// screen. Whether the work finished is C09's judgement, and this method
    /// never makes it.
    pub fn read_screen(&mut self, lines: u32, marker: &str) -> Result<ScreenEvidence, IoReport> {
        // Delivery authority, not the create's (pol4): every D03 verb asks
        // for `Action::Deliver` and is refused without its own decision.
        let ask = self.allowance.delivery_ask(self.board);
        let scope = self.allowance.scope();
        let target = self.own_target();
        let command = self.allowance.command.clone();
        // **The C06 gate** (Part 4), narrow for the same reason as the stop's:
        // the kernel's terminal answer only. Reading the screen of a session the
        // service confirmed stopped is reading a session that is gone, and
        // `already_ended` is the kernel's word for it.
        //
        // The kernel would also withdraw `ReadScreen` on a link this entry let
        // go (`LinkDetached`). That is **not** honoured: D04-CH pins that
        // ownership survives a detach and the session stays readable, and
        // honouring it here would overturn that contract. Reported as a
        // non-adoption needing the owner's decision, not decided here.
        if self.link_ended() {
            return Err(IoReport::Refused {
                reason: link_refusal_code(crate::session_link::Refusal::AlreadyEnded),
            });
        }
        let capped = lines.min(MAX_SCREEN_LINES);
        let Some(mut strict) = self.engine.strict(&scope) else {
            return Err(IoReport::Refused {
                reason: "not_enforceable",
            });
        };
        let read = self.client.confirm_on_screen_durable(
            &target,
            capped,
            marker,
            &mut strict,
            &ask,
            &command,
        );
        let (seen, observed) = match read {
            crate::session_client::Outcome::Done(pair) => pair,
            crate::session_client::Outcome::Refused(refusal) => {
                return Err(IoReport::Refused {
                    reason: refusal.code(),
                })
            }
            crate::session_client::Outcome::Unknown(_) => {
                // The screen was not observed. That is not a reason to submit
                // again, and it is not an answer about the work (D03-X).
                return Err(IoReport::Unresolved {
                    reason: "screen_read",
                });
            }
        };
        Ok(ScreenEvidence {
            seen,
            // The smallest fragment that answers the question, and the only
            // screen text that ever crosses this boundary.
            matched_line: observed.iter().find(|l| l.contains(marker)).cloned(),
            digest: screen_digest(&observed),
            lines_read: observed.len() as u32,
        })
    }

    /// Settle an unresolved submission against evidence the **submission**
    /// produced — never the delivery's own echo (M5 B1) — and only then close
    /// the durable gate.
    ///
    /// A positive sighting settles it. Absence settles nothing, elapsed time
    /// settles nothing, and nothing here re-sends.
    pub fn settle_submission(&mut self, marker: &str, lines: u32) -> Result<bool, IoReport> {
        // Delivery authority, not the create's (pol4): every D03 verb asks
        // for `Action::Deliver` and is refused without its own decision.
        let ask = self.allowance.delivery_ask(self.board);
        let scope = self.allowance.scope();
        let target = self.own_target();
        let command = self.allowance.command.clone();
        // **The C06 gate** (Part 4), narrow for the same reason as the stop's:
        // the kernel's terminal answer only. Reading the screen of a session the
        // service confirmed stopped is reading a session that is gone, and
        // `already_ended` is the kernel's word for it.
        //
        // The kernel would also withdraw `ReadScreen` on a link this entry let
        // go (`LinkDetached`). That is **not** honoured: D04-CH pins that
        // ownership survives a detach and the session stays readable, and
        // honouring it here would overturn that contract. Reported as a
        // non-adoption needing the owner's decision, not decided here.
        if self.link_ended() {
            return Err(IoReport::Refused {
                reason: link_refusal_code(crate::session_link::Refusal::AlreadyEnded),
            });
        }
        let capped = lines.min(MAX_SCREEN_LINES);
        let Some(mut strict) = self.engine.strict(&scope) else {
            return Err(IoReport::Refused {
                reason: "not_enforceable",
            });
        };
        match self.client.settle_submission_durable(
            &target,
            marker,
            capped,
            &mut strict,
            &ask,
            &command,
        ) {
            crate::session_client::Outcome::Done(settled) => Ok(settled),
            crate::session_client::Outcome::Refused(refusal) => Err(IoReport::Refused {
                reason: refusal.code(),
            }),
            crate::session_client::Outcome::Unknown(_) => Err(IoReport::Unresolved {
                reason: "screen_read",
            }),
        }
    }

    /// This session as the C06 kernel addresses it.
    fn link_target(&self) -> crate::session_link::Target {
        crate::session_link::Target {
            // The **machine** the session lives on, not `allowance.host`, which
            // names the provider endpoint and is not where a session runs. The
            // kernel's `host` is the box; `own_target()` carries both and this
            // is the one that answers "where is this session".
            host: self.allowance.machine.clone(),
            session_id: self.allowance.session_id.clone(),
            generation: self.allowance.generation,
        }
    }

    /// The ownership evidence this entry can prove: its own create receipt
    /// (store12), compared field by field against the session as addressed.
    ///
    /// **link1.** The evidence is `SessionClient::observed_ownership` — "does
    /// this client hold **its own creation receipt** for this exact target,
    /// id and generation, with the wind-down gate otherwise open" — which is
    /// already the three-way answer the kernel wants and is the same
    /// observation pol6 is handed. `None` is "nothing was looked at", which
    /// stays `Unstated`; `Some(false)` is a look that found no receipt, which
    /// is `NotOwned`. Neither is the caller's `link` array, and that is the
    /// whole of the fix: this site used to say `OwnedBy` for any entry that
    /// had merely *observed* a link.
    fn link_ownership(
        &self,
        asker: &crate::session_link::AttemptRef,
    ) -> crate::session_link::Ownership {
        use crate::session_link::Ownership;
        match self.client.observed_ownership(&self.own_target()) {
            Some(true) => Ownership::OwnedBy {
                attempt: asker.clone(),
                identity: self.link_target(),
            },
            Some(false) => Ownership::NotOwned,
            None => Ownership::Unstated,
        }
    }

    /// The request the kernel judges: who is asking, the approved host, the
    /// session as addressed, ownership as *this entry* states it, and every
    /// observation it actually made.
    fn link_request(&self) -> crate::session_link::LinkRequest {
        let asker = crate::session_link::AttemptRef {
            task: self.allowance.task.clone(),
            attempt: self.allowance.attempt.clone(),
        };
        crate::session_link::LinkRequest {
            asker: asker.clone(),
            approved_host: self.allowance.machine.clone(),
            current: self.link_target(),
            // **link1: stated from the creation receipt, and now really so.**
            // The comment said receipt and the code read `link_seen`, which is
            // the defect the unit names: an entry that had merely *observed* a
            // link claimed to own it. Unstated when the journal cannot be
            // read — the kernel holds on that, and holding is correct.
            ownership: self.link_ownership(&asker),
            observations: self.link_seen.clone(),
        }
    }

    /// Has the kernel seen this session **end**? Read from the same
    /// observations, through the kernel's own `observe`, so the judgement is
    /// its rule and not a flag the entry keeps.
    fn link_ended(&self) -> bool {
        matches!(
            crate::session_link::observe(&self.link_request()),
            Ok(view) if view.connection == crate::session_link::Connection::Ended
        )
    }

    /// Ask the C06 kernel whether `intent` is allowed in the connection state
    /// this entry has observed, and report **its** reason when it is not.
    ///
    /// The kernel decides and the entry transcribes: the reason below is the
    /// kernel's own name, and the entry adds no authority of its own — a
    /// kernel "yes" is not permission, it only means this verb is not
    /// nonsensical in the current state. Every other gate still runs after it.
    fn link_allows(&self, intent: &crate::session_link::Intent) -> Option<IoReport> {
        self.link_plan(intent).err()
    }

    /// The C06 typing gate for one part (Host16 (c)), asked **only of a link
    /// this entry has observed**.
    ///
    /// Why the condition. The kernel's typing decision runs ownership first,
    /// and this entry can only state ownership from its own creation receipt
    /// ([`SessionHost::link_request`]); with no observation at all the kernel
    /// correctly *holds* — `ownership_unstated` — because it has been shown
    /// nothing to judge. Reporting that hold as a typing refusal would stop
    /// every entry that delivers to a session it did not itself create, which
    /// is not what (c) asks for and is not a judgement about the link's
    /// liveness. So the gate binds where there is a link to judge, and is
    /// silent where the kernel has no view of one. It is not weakened
    /// anywhere: the release this item exists for is itself an observation,
    /// so a released link always reaches the kernel.
    fn typing_allowed(&self, part: crate::session_link::Typing) -> Option<IoReport> {
        if self.link_seen.is_empty() {
            return None;
        }
        self.link_allows(&crate::session_link::Intent::Type {
            target: self.link_target(),
            part,
        })
    }

    /// The kernel's **plan**, not merely its yes or no.
    ///
    /// **Wave22Review (ii) / Host16 (f).** `link_allows` used to be
    /// `Ok(_) => None` — it threw the plan away, and with it the `Condition`
    /// the kernel attaches to it. A stop planned after a release carries
    /// `ConfirmHostAndGeneration`, meaning the caller must re-identify both
    /// immediately before acting; nothing read it, so nothing enforced it. The
    /// plan is returned now and the condition is discharged below.
    fn link_plan(
        &self,
        intent: &crate::session_link::Intent,
    ) -> Result<crate::session_link::Planned, IoReport> {
        crate::session_link::decide_intent(&self.link_request(), intent).map_err(|refusal| {
            IoReport::Refused {
                reason: link_refusal_code(refusal),
            }
        })
    }

    /// Discharge the condition the kernel attached to a plan, against a
    /// re-identification taken **after** that plan (Host16 (f)).
    ///
    /// `cleared` is the only admissible evidence: it is minted solely by
    /// `stop_precheck`, which re-queries the backend and has
    /// `session_check::check_record` agree about host, id and generation. So
    /// the ordering the condition demands is carried by the type — the witness
    /// cannot exist before the re-query, and the re-query happens after the
    /// plan is taken.
    ///
    /// Taking `&StopCleared` rather than consuming it is deliberate: the send
    /// still consumes the same witness, so one cleared check authorises one
    /// send and this reads it on the way past.
    fn discharge_condition(
        &self,
        condition: crate::session_link::Condition,
        cleared: &crate::session_client::StopCleared,
    ) -> Option<IoReport> {
        use crate::session_link::Condition as C;
        match condition {
            // Nothing further: the link is up and the observations are about
            // this session.
            C::LinkIsLive => None,
            // The link was released. Only a fresh re-identification of this
            // exact target discharges it.
            C::ConfirmHostAndGeneration => {
                if cleared.names(&self.own_target()) {
                    None
                } else {
                    Some(IoReport::Refused {
                        reason: "reidentification_missing",
                    })
                }
            }
            // The service confirmed the stop. Nothing is reached into — and a
            // condition saying so is not something a re-query can satisfy.
            C::SessionAlreadyStopped => Some(IoReport::Refused {
                reason: link_refusal_code(crate::session_link::Refusal::AlreadyEnded),
            }),
        }
    }

    /// **The one place a wind-down is authorised** (pol6). Detach, stop and
    /// confirm-stop all pass through here and nowhere else, so if pol6's review
    /// changes the shape of the act or its declaration, this method is the
    /// whole of the adoption.
    ///
    /// # What a stop rests on — the rule, stated
    ///
    /// Ending the scope's **own declared session** does **not** require a
    /// current enforcement proof. It rests on exactly three legs, and each one
    /// refuses alone:
    ///
    /// 1. **The engine recorded this session** — `declare_wind_down` named this
    ///    id and generation while the scope was armed. The engine keeps that
    ///    record; the entry cannot forge or re-make it. A session the engine
    ///    never recorded is `WindDownUndeclared`.
    /// 2. **Ownership observed now** — this attempt's own creation receipt for
    ///    this exact id *and* generation, agreed by the re-query the caller just
    ///    made. `ObservedFalse` is `WindDownNotOwned`; `NotObserved` is
    ///    `WindDownUnobserved`, so a caller learns it never probed rather than
    ///    believing the session is someone else's.
    /// 3. **The session observed reachable now** — passed as
    ///    `session_reachable` (pol9 renamed the field from `stop_enforceable`,
    ///    which described the old meaning and no longer describes this one).
    ///    For a stop that is the pre-send check that just cleared for this
    ///    exact target. Not observed, or observed false, refuses
    ///    `WindDownUnreachable` — the entry's observation, which pol9 keeps
    ///    distinct from `WindDownUnenforceable`, the engine's own leg 1.
    ///
    /// **What it deliberately does not rest on:** a live, unexpired enforcement
    /// proof, and an unwithdrawn scope. Both are gone precisely when cleanup
    /// matters most, and a scope that lost its proof must still be able to end
    /// what it started — otherwise pulling authority is what strands a live
    /// session. This is a rule with its own cases, not a side effect of how a
    /// fact happens to be derived: `strict()` keeps a caller for a scope with a
    /// live declaration, and `evaluate`/`consume` exempt `ProcessStop` and
    /// nothing else.
    ///
    /// A **release** rests on legs 1 and 2 only; the engine does not read leg 3
    /// for it, and the entry passes `NotObserved` rather than claiming it.
    ///
    /// `Some(report)` means refused and **nothing was sent**; the refusal is
    /// the engine's own denial code, not a word invented here.
    fn wind_down_permit(
        &mut self,
        verb: crate::policy::WindDownVerb,
        owns: crate::policy::Fact,
        reachable: crate::policy::Fact,
    ) -> Option<IoReport> {
        use crate::policy::{Decision, WindDown};

        // pol8 split enforceability in two and keeps the half the entry cannot
        // see: the engine's own record of whether the scope was armed when the
        // session was declared — which survives `withdraw` and the proof's
        // expiry. What is left for the entry is the half it actually observes,
        // that the live session is still reachable *now*. Deriving this from
        // `strict(&scope).is_some()` as before would be a fact that can no
        // longer be false, since pol8 keeps a strict caller for any scope with a
        // live declaration, and a fact that cannot be false is not a fact.
        //
        // A release never consults it at all.
        // **pol10.** The witness is re-stated from the same source the
        // declaration used — the creation identity this client's receipt
        // observed — so a backend that re-issued the id *and* the generation
        // for a different session yields a different digest and the engine
        // answers `WindDownNotTheSameSession`. It is not re-asked of the
        // transport here: the question is "is this the session that was born",
        // and the receipt is the only record of that birth. (`stop_precheck`
        // separately compares the receipt against the transport's answer *now*
        // and refuses `IdentityReissued`; the two checks are different
        // questions and both stand.)
        let facts = WindDown {
            owns_session: owns,
            session_reachable: reachable,
            creation_witness: self
                .client
                .observed_creation_identity(&self.own_target())
                .and_then(|identity| creation_witness_from(&identity)),
        };
        let ask = self.allowance.wind_down_ask(self.board, verb, facts);
        let permit = match self.engine.evaluate(&ask) {
            Decision::Allow(permit) => permit,
            Decision::AwaitingApproval(_) => {
                return Some(IoReport::Refused {
                    reason: "awaiting_approval",
                })
            }
            Decision::Deny(denial) => {
                return Some(IoReport::Refused {
                    reason: denial_code(denial),
                })
            }
        };
        // Spent as the last thing before the act, like every other permit here.
        // pol6 re-judges the facts it was issued with, so a statement that has
        // since changed is the caller's problem to re-observe — which is why
        // the re-query happens before this call and not after it.
        if self.engine.consume(&permit).is_err() {
            return Some(IoReport::Refused {
                reason: "wind_down_unspendable",
            });
        }
        None
    }

    /// Stop watching this session (D04-CH). **Deletes nothing.**
    ///
    /// A viewer going away is not a session ending: this reaches the backend's
    /// nondeleting `detach_viewer` and cannot reach `stop_owned`, there is no
    /// argument that makes it destructive, and a refused or lost detach is
    /// never retried as a stop. Ownership survives, so the session stays
    /// readable afterwards.
    ///
    /// Nothing is journaled, because nothing happened to the session.
    pub fn detach(&mut self) -> IoReport {
        // **What this authority rests on now.** A wind-down is a positive act
        // of the policy (pol6): detach asks the engine for it and proceeds only
        // on its permit. The authority is the engine's declaration for this
        // session plus the facts the entry observes at this moment — ownership
        // from this attempt's own creation receipt for this exact id and
        // generation, and enforceability from the enforcement proof the entry
        // holds. Nothing is defaulted: a thing not looked at is passed as
        // `NotObserved` and the engine refuses it.
        //
        // The declaration survives `withdraw`, which is why an attempt whose
        // *starting* approval was withdrawn can still clean up what it owns.
        // A refusal or revocation recorded for the wind-down act itself refuses
        // this, and leaves delivery exactly as it was.
        //
        // A **release** (pol8): enforceability is not consulted for it at all,
        // so a lost or expired proof no longer refuses this. That was Host10's
        // stricter reading, chosen while the engine could not tell a release
        // from a stop; the engine makes the distinction itself now, and the
        // open question in `host10-detach-question.md` is answered and closed.
        let scope = self.allowance.scope();
        let target = self.own_target();
        let command = self.allowance.command.clone();
        // **The C06 gate** (Part 4): the kernel decides whether closing this
        // link makes sense in the state the entry has observed, and its reason
        // is reported unchanged. Asked before anything is sent and before the
        // policy, because a verb that is nonsense in this state should not even
        // be asked about.
        if let Some(refusal) = self.link_allows(&crate::session_link::Intent::Close {
            target: self.link_target(),
        }) {
            return refusal;
        }
        let owns = observed(self.client.observed_ownership(&target));
        // A release. Enforceability is not consulted by the engine for it, so
        // nothing about reachability is claimed here either: `NotObserved` is
        // what an unlooked-at thing is, and for a release it refuses nothing.
        if let Some(refusal) = self.wind_down_permit(
            crate::policy::WindDownVerb::Release,
            owns,
            crate::policy::Fact::NotObserved,
        ) {
            return refusal;
        }
        let report = report_io(self.client.detach_durable(&target, &scope, &command));
        if report == IoReport::Done {
            // The entry closed its own link and saw it close. The session
            // itself is untouched, and that is what `LinkClosed` says.
            self.link_seen
                .push(crate::session_link::Observation::LinkClosed {
                    target: self.link_target(),
                });
        }
        report
    }

    /// End **this** session — the exact id and generation this handle created
    /// (D04-N).
    ///
    /// Addressed by `own_target` like every other verb, so there is no argument
    /// naming a victim: the controller, an ancestor, a pre-existing user
    /// session, another generation and the shared service are not addressable
    /// from here at all, and a protected session is refused even with ownership
    /// evidence (D04-X). The target is re-queried immediately before anything
    /// is sent and the ownership receipt is checked; there is no general kill
    /// to fall back on when either fails.
    ///
    /// Journaled on its own record: intent first, effect once, outcome last, so
    /// settling a create or a submission never settles a stop. **One journaled
    /// stop per attempt** in this cut — the gate is keyed
    /// `(task, attempt, "stop")`, so a second stop has no gate to take and is
    /// refused rather than queued. Once the gate is taken the stop is on its
    /// way and cannot be cancelled; a lost answer leaves it open for
    /// [`SessionHost::confirm_stop`] (D04-R).
    pub fn stop(&mut self) -> IoReport {
        // **What this authority rests on now** — see `SessionHost::detach` for
        // the whole of it. The order is the one Host8 fixed, with the policy
        // decision joining the pre-send half of it:
        //
        //   1. every check that can refuse without sending — the wind-down
        //      gate, the re-query, protection, the shared record check and
        //      ownership;
        //   2. the engine's decision on the wind-down act, on the facts just
        //      observed;
        //   3. the journal reservation;
        //   4. the send.
        //
        // A refusal from 1 or 2 writes **no** stop row. Anything after 3 leaves
        // the row `Pending` and never clears it.
        let scope = self.allowance.scope();
        let target = self.own_target();
        let command = self.allowance.command.clone();
        // The journal is read first — a pure read that sends nothing — so a
        // second stop in one attempt still answers `stop_in_flight` rather than
        // reporting that the session the first stop ended cannot be identified.
        if let Some(refusal) = self.client.stop_already_journaled() {
            return IoReport::Refused {
                reason: refusal.code(),
            };
        }
        // **The C06 gate for a stop, deliberately narrow** (Part 4). Only the
        // kernel's one terminal answer is honoured here: a session it has seen
        // end cannot be stopped again, and `already_ended` is its word for that.
        //
        // The kernel would also refuse a cancel on a link this entry let go
        // (`LinkDetached`) — and that is **not** honoured, by decision. A
        // released viewer destroys nothing: the session is still running and
        // still this attempt's, and the stop rule in `wind_down_permit` says an
        // attempt must be able to end what it started. Refusing here would
        // strand exactly that session. The kernel is answering "can work be
        // cancelled *through this link*"; the entry's stop is "end the session I
        // own", which is a different question, and the mapping must not borrow
        // the answer to the first for the second.
        if self.link_ended() {
            return IoReport::Refused {
                reason: link_refusal_code(crate::session_link::Refusal::AlreadyEnded),
            };
        }
        // **Host16 (f).** The kernel's plan for this stop, and the condition it
        // attaches to it, taken *now* — before the re-query below, so that the
        // re-query is genuinely "after the plan" as the condition requires.
        // `None` when the kernel plans no stop for these observations, which
        // the narrow gate above already answered for the one terminal case.
        let condition = match self.link_plan(&crate::session_link::Intent::Close {
            target: self.link_target(),
        }) {
            // Matched here rather than through an accessor on `Planned`:
            // `session_link.rs` is c6f's file and is placed, never edited.
            // `RequestStop` is the only variant that carries a condition.
            Ok(crate::session_link::Planned::RequestStop { condition, .. }) => Some(condition),
            Ok(_) => None,
            // A kernel refusal for a *cancel through this link* is not honoured
            // here, for the reason stated above: the entry's stop is a
            // different question. Only the terminal case is, and it was
            // answered already.
            Err(_) => None,
        };
        // The witness the send needs: there is no other way to reach the one
        // destructive verb, and holding it is what makes the window below the
        // only gap between the check and the send.
        let cleared = match self.client.stop_precheck(&target) {
            Ok(cleared) => cleared,
            Err(refusal) => {
                return IoReport::Refused {
                    reason: refusal.code(),
                }
            }
        };
        // The condition the kernel attached, discharged against the re-query
        // that has just happened. Before Host16 (f) this plan was discarded and
        // the condition bound nobody.
        if let Some(condition) = condition {
            if let Some(refusal) = self.discharge_condition(condition, &cleared) {
                return refusal;
            }
        }
        // The re-query above agreed about this exact target; the receipt is the
        // other half, and both are needed before ownership can be stated.
        let owns = observed(self.client.observed_ownership(&target));
        // A stop. The pre-send check cleared for this exact target a moment ago
        // — that *is* the observation that the live session is reachable, and
        // it is the only one the entry has. The engine supplies the other half.
        //
        // Wave17Review Fix 2: the fact is read **off the witness** rather than
        // written here as `Fact::ObservedTrue`. `cleared` is the proof the
        // backend answered, so moving this call above the precheck no longer
        // leaves a literal claiming an observation nobody made — it fails to
        // compile, because `cleared` does not exist yet.
        if let Some(refusal) = self.wind_down_permit(
            crate::policy::WindDownVerb::Stop,
            owns,
            cleared.session_reachable(),
        ) {
            return refusal;
        }
        // **c6g: the stop was asked for.** Recorded here, on the request and
        // before the answer, because that is the fact — this attempt sent it.
        // Without this line a caller stating only `StopConfirmed` settles a
        // stop nobody asked for, a confirmation standing in for the act it is
        // meant to be about (Wave23Review); the kernel now refuses that with
        // `StopNotRequested`. It is recorded even when the answer is lost,
        // which is exactly the case `confirm_stop` exists for.
        self.link_seen
            .push(crate::session_link::Observation::StopRequested {
                target: self.link_target(),
            });
        let report = report_io(self.client.stop_durable(cleared, &scope, &command));
        if report == IoReport::Done {
            // The service confirmed the stop. Only a confirmation is recorded
            // here: a lost answer is not a stop and is left for `confirm_stop`.
            self.link_seen
                .push(crate::session_link::Observation::StopConfirmed {
                    target: self.link_target(),
                });
        }
        report
    }

    /// Confirm an **earlier** stop of this session whose answer was lost
    /// (D04-B, D04-R).
    ///
    /// `Ok(true)` means the stop this attempt sent is confirmed; `Ok(false)`
    /// means the session is still there and the stop stays open. Confirmation
    /// requires the earlier receipt: this attempt's stop gate must be open and
    /// this handle must still hold the stop receipt for this exact id *and*
    /// generation. A session that is simply gone, with no such receipt, is
    /// never reported as stopped — absence is not evidence — and an id re-used
    /// by a new session matches neither check, so the new session is untouched.
    ///
    /// No stop is sent from here, under any answer.
    pub fn confirm_stop(&mut self) -> Result<bool, IoReport> {
        // The same act, so the same permit — confirmation only reads, but it is
        // the wind-down the attempt is still carrying out, and pol6 judges the
        // act rather than the keystroke. Ownership here is the stop receipt
        // this handle holds for this exact target: without it there is nothing
        // of this attempt's to confirm.
        let scope = self.allowance.scope();
        let target = self.own_target();
        let command = self.allowance.command.clone();
        let owns = observed(
            self.client
                .observed_ownership(&target)
                .map(|held| held || self.client.stop_receipt_for(&target)),
        );
        // A stop as well: this settles one. Reachability is read from the same
        // answer ownership was read from — a confirmation sends no stop, so
        // there is no fresher observation to be had.
        let reachable = observed(self.client.observed_ownership(&target));
        if let Some(refusal) =
            self.wind_down_permit(crate::policy::WindDownVerb::Stop, owns, reachable)
        {
            return Err(refusal);
        }
        match self.client.confirm_stop_durable(&target, &scope, &command) {
            crate::session_client::Outcome::Done(stopped) => Ok(stopped),
            crate::session_client::Outcome::Refused(refusal) => Err(IoReport::Refused {
                reason: refusal.code(),
            }),
            crate::session_client::Outcome::Unknown(_) => {
                Err(IoReport::Unresolved { reason: "stop_ack" })
            }
        }
    }

    /// Reconcile a creation whose acknowledgement was lost, by **reading**:
    /// the listing and this client's own ownership evidence decide it, and no
    /// second create is issued (D02-R).
    ///
    /// Authorised on the same terms as [`SessionHost::create`]: the scope's
    /// enforceable evidence is re-checked here and the permit is spent inside
    /// the durable client, which also requires the exact prior create and a
    /// `Pending` journal gate before it reads anything at all. A confirmed
    /// reconcile closes that gate.
    pub fn reconcile(&mut self) -> CreateReport {
        let plan = crate::session_client::CreatePlan {
            target: crate::session_client::SessionTarget {
                host: self.allowance.host.clone(),
                machine: crate::session_client::Machine(self.allowance.machine.clone()),
                session_id: self.allowance.session_id.clone(),
                generation: self.allowance.generation,
            },
            command: self.allowance.command.clone(),
            args: self.allowance.args.clone(),
            cwd: self.allowance.cwd.clone(),
            attempt: crate::session_client::AttemptRef {
                task: self.allowance.task.clone(),
                attempt: self.allowance.attempt.clone(),
            },
        };
        let ask = self.allowance.ask(self.board);
        let scope = self.allowance.scope();
        // A reconcile is an outward read on the allowance's host and can mint
        // ownership, so it is authorised exactly like the create it follows:
        // without currently valid enforceable evidence for this scope, nothing
        // is read and nothing is published (HostReview B1).
        let Some(mut strict) = self.engine.strict(&scope) else {
            return CreateReport::Refused {
                reason: "not_enforceable",
            };
        };
        let report = report_create(
            self.client
                .reconcile_create_durable(&plan, &mut strict, &ask),
        );
        // A reconcile that confirms the creation is where this handle learns it
        // owns the session, so it is the other moment the declaration is made —
        // same session, same command, same one place.
        if matches!(report, CreateReport::Created { .. }) {
            self.declare_wind_down();
            // The entry opened a link to this session and saw it succeed. The
            // only observation it may state about opening one.
            self.link_seen
                .push(crate::session_link::Observation::LinkOpened {
                    target: self.link_target(),
                });
        }
        report
    }
}

/// Turn an observation into a policy fact. `None` means nothing was looked at,
/// which pol6 refuses as `WindDownUnobserved` rather than as a negative — the
/// distinction a caller needs to learn that it never probed.
fn observed(answer: Option<bool>) -> crate::policy::Fact {
    use crate::policy::Fact;
    match answer {
        None => Fact::NotObserved,
        Some(false) => Fact::ObservedFalse,
        Some(true) => Fact::ObservedTrue,
    }
}

/// A stable, content-free digest of what a read saw.
///
/// FNV-1a over the lines with a separator, rendered hex. Not a cryptographic
/// commitment and not claimed as one: it exists so a read can be *referred to*
/// — in a report, a log line, a comparison between two reads — without carrying
/// screen text anywhere. No dependency is added for it.
fn screen_digest(lines: &[String]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for line in lines {
        for byte in line.as_bytes().iter().chain(b"\n") {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x1000_0000_01b3);
        }
    }
    format!("fnv1a64:{hash:016x}")
}

/// What one D03 act answered. No screen text, no receipt, no identity: these
/// are acts on a session this handle already owns.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IoReport {
    /// The act was accepted by the session.
    Done,
    /// Refused before anything was sent. `reason` is a stable token.
    Refused { reason: &'static str },
    /// Sent, and the answer was lost. The attempt is in an unknown state: the
    /// next step is to **read** evidence, never to send again (D03-R).
    Unresolved { reason: &'static str },
}

fn report_io(outcome: crate::session_client::Outcome<()>) -> IoReport {
    use crate::session_client::{Outcome, Unknown};
    match outcome {
        Outcome::Done(()) => IoReport::Done,
        Outcome::Refused(refusal) => IoReport::Refused {
            reason: refusal.code(),
        },
        Outcome::Unknown(unknown) => IoReport::Unresolved {
            reason: match unknown {
                Unknown::CreateAck => "create_ack",
                Unknown::SubmitAck => "submit_ack",
                Unknown::DeliverAck => "deliver_ack",
                Unknown::StopAck => "stop_ack",
                Unknown::ScreenRead => "screen_read",
            },
        },
    }
}

/// Map the internal session outcome to the public report. As on the provider
/// side, identity crosses the boundary only from a genuine receipt.
fn report_create(
    outcome: crate::session_client::Outcome<crate::session_client::CreateReceipt>,
) -> CreateReport {
    use crate::session_client::{Outcome, Unknown};
    match outcome {
        Outcome::Done(receipt) => CreateReport::Created {
            machine: receipt.target.machine.0,
            session_id: receipt.target.session_id,
            generation: receipt.target.generation,
            task: receipt.attempt.task,
            attempt: receipt.attempt.attempt,
        },
        Outcome::Refused(refusal) => CreateReport::Refused {
            reason: refusal.code(),
        },
        Outcome::Unknown(unknown) => CreateReport::Unresolved {
            reason: match unknown {
                Unknown::CreateAck => "create_ack",
                Unknown::SubmitAck => "submit_ack",
                Unknown::DeliverAck => "deliver_ack",
                Unknown::StopAck => "stop_ack",
                Unknown::ScreenRead => "screen_read",
            },
        },
    }
}

// A handle prints its operation and the attempt it is bound to, and nothing
// else: not the engine, not the journal, not the backend. Enough to identify
// which authority a test or a log line is talking about, with no scope body,
// prompt or receipt in it (C07: 승인 범위 식별과 원인만).
impl<B: ProviderBackend> std::fmt::Debug for ProviderHost<B> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProviderHost")
            .field("operation", &self.allowance.operation)
            .field("task", &self.allowance.task)
            .field("attempt", &self.allowance.attempt)
            .finish_non_exhaustive()
    }
}

impl<B: SessionBackend> std::fmt::Debug for SessionHost<B> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SessionHost")
            .field("operation", &self.allowance.operation)
            .field("task", &self.allowance.task)
            .field("attempt", &self.allowance.attempt)
            .finish_non_exhaustive()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec_for(operation: Operation) -> AllowanceSpec<'static> {
        AllowanceSpec {
            operation,
            task: "1384",
            role: "coder",
            sid: "r75link-1",
            attempt: "a-1",
            provider: "synthetic-provider",
            host: "provider.invalid",
            machine: "local",
            session_id: "syn-1",
            generation: 7,
            command: "/bin/sh",
            args: &["-c", "true"],
            cwd: "/work/attempt-a-1",
            plan: 4,
            revision: 2,
            change: "ch-1",
            paid_call: true,
            delivers: false,
            winds_down: false,
        }
    }

    /// Note 3: external send follows the operation, so a local operation cannot
    /// carry it — wherever the value is read from.
    #[test]
    fn a_non_sending_operation_cannot_carry_external_send() {
        let dispatching = Allowance::new(spec_for(Operation::ProviderDispatch));
        let creating = Allowance::new(spec_for(Operation::SessionCreate));
        assert!(dispatching.sends_externally());
        assert!(!creating.sends_externally());

        // And the grant the policy issues carries exactly that, rather than a
        // constant that happens to be right where it is constructed.
        let mut policy = AllowancePolicy {
            external: creating.sends_externally(),
            provider: creating.provider.clone(),
            task: creating.task.clone(),
            attempt: creating.attempt.clone(),
            plan: creating.plan,
            paid_call: creating.paid_call,
        };
        let request = crate::provider::Request {
            provider: crate::provider::ProviderId(creating.provider.clone()),
            attempt: crate::provider::AttemptId {
                task: creating.task.clone(),
                attempt: creating.attempt.clone(),
            },
            prompt: String::new(),
            needs_paid_call: false,
        };
        let crate::provider::Permit::Granted(grant) =
            crate::provider::PolicyPort::permit(&mut policy, &request)
        else {
            panic!("the allowance's own provider and attempt are granted");
        };
        assert!(
            !grant.covers_external_send,
            "a session creation sends nothing outside the machine"
        );
    }

    /// The same grant for a dispatching allowance does carry it.
    #[test]
    fn a_dispatching_operation_carries_external_send() {
        let dispatching = Allowance::new(spec_for(Operation::ProviderDispatch));
        let mut policy = AllowancePolicy {
            external: dispatching.sends_externally(),
            provider: dispatching.provider.clone(),
            task: dispatching.task.clone(),
            attempt: dispatching.attempt.clone(),
            plan: dispatching.plan,
            paid_call: dispatching.paid_call,
        };
        let request = crate::provider::Request {
            provider: crate::provider::ProviderId(dispatching.provider.clone()),
            attempt: crate::provider::AttemptId {
                task: dispatching.task.clone(),
                attempt: dispatching.attempt.clone(),
            },
            prompt: String::new(),
            needs_paid_call: true,
        };
        let crate::provider::Permit::Granted(grant) =
            crate::provider::PolicyPort::permit(&mut policy, &request)
        else {
            panic!("granted");
        };
        assert!(grant.covers_external_send);
        assert!(grant.covers_paid_call);
    }
}
